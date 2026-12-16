/**
 * POST /api/admin/licenses/issue — 運営管理の画面でライセンスキーを発行（署名）して台帳へ登録する。
 * 運営 (super_admin) だけ（G・VMS の E-4-10・2026-12-12 発注者の決定）。
 *
 * これまで署名は当社の Mac の nvms-license だけで行い、クラウドは貼られたキーを預かるだけだった。
 * 発注者の決定で、署名の秘密鍵をクラウド（環境変数 NVMS_LICENSE_SIGNING_KEY）に置き、
 * 画面で項目を入れて発行できるようにした。クラウドが侵害されると全拠点で効くキーを作られる
 * ことを承知の上の選択。せめて次を守る:
 *   - 鍵の値は画面・記録・応答に出さない。公開鍵 NVMS_LICENSE_PUBKEY があれば対の鍵かを確かめる
 *   - 発行するたびに監査（license.sign）と発行の履歴（signed_in_cloud = true）に残す
 *   - 決まり（パートナー・本契約の請求番号と承認・理由・巻き戻しの禁止）は貼り付けの登録と同じ
 *
 * 応答にはキーの 1 行を含める（閉域の現場へメールで送るため）。ログには出さない。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { requireSuperAdmin } from '@/lib/admin/guard'
import { createSupabaseService } from '@/lib/supabase/server'
import { licenseFingerprint, parseLicenseKey } from '@/lib/admin/license-key'
import { RegisterFields, resolveTarget, ruleFailure, writeLicense } from '@/lib/admin/license-register'
import { expiresEndOfDay, loadSigningKey, newLicenseId, normalizeMac, planExpires, signLicense, type SignPayload } from '@/lib/admin/license-sign'

export const dynamic = 'force-dynamic'

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

const Body = RegisterFields.extend({
  org:         z.string().trim().min(1).max(200),
  edition:     z.enum(['standard', 'enterprise', 'evaluation']),
  max_cameras: z.number().int().min(0).max(100_000),
  max_nodes:   z.number().int().min(0).max(10_000),
  // ai = AI の解析・guard_alarm = 警備システムの発報の映像・guard_patrol = 警備システムの遠隔の巡回（接続仕様 §17.1）
  options:     z.array(z.enum(['ai', 'guard_alarm', 'guard_patrol'])).max(3).refine((a) => new Set(a).size === a.length).default([]),
  macs:        z.array(z.string().max(32)).max(64).default([]),
  // 期限: expires（日付）> 取り消しは今 > 支払い（plan と contract_start）> 評価は 30 日。no_expiry で無期限
  expires:     DATE.nullable().optional(),
  no_expiry:   z.boolean().optional(),
  key_note:    z.string().max(500).transform((s) => s.trim()).optional(),
})

/** 既定の開始日: 翌月 1 日（日本時間）。 */
function nextMonthFirst(now: Date): string {
  const n = new Date(now.getTime() + 9 * 3600 * 1000)
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1)).toISOString().slice(0, 10)
}

export async function POST(req: NextRequest) {
  const guard = await requireSuperAdmin()
  if (!guard.ok) return NextResponse.json({ error: guard.error }, { status: guard.status })

  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' }, guard.user.id)
  const b = parsed.data

  const signer = loadSigningKey(process.env.NVMS_LICENSE_SIGNING_KEY)
  if (!signer) return NextResponse.json({ error: 'signing_not_configured' }, { status: 503 })
  const pubs = (process.env.NVMS_LICENSE_PUBKEY ?? '').split(/[\s,]+/).filter(Boolean)
  // 拠点に埋め込んだ公開鍵と対でない鍵で署名すると、どの拠点でも通らないキーができる
  if (pubs.length > 0 && !pubs.includes(signer.publicKeyB64)) return NextResponse.json({ error: 'signing_key_mismatch' }, { status: 500 })

  const macs: string[] = []
  for (const m of b.macs) {
    if (!m.trim()) continue
    const n = normalizeMac(m)
    if (!n) return NextResponse.json({ error: 'bad_mac', mac: m.slice(0, 32) }, { status: 400 })
    if (!macs.includes(n)) macs.push(n)
  }

  const now = new Date(Math.floor(Date.now() / 1000) * 1000)
  let expires: Date | null
  if (b.no_expiry) expires = null
  else if (b.expires) expires = expiresEndOfDay(b.expires)
  else if (b.kind === 'revoke') expires = now // 取り消し＝期限を切ったキー（付録 A.6）
  else if (b.plan) expires = planExpires(b.contract_start ?? nextMonthFirst(now), b.plan)
  else if (b.edition === 'evaluation') expires = new Date(now.getTime() + 30 * 86400_000)
  else return NextResponse.json({ error: 'expires_required' }, { status: 400 })
  if (expires && b.kind !== 'revoke' && expires.getTime() < now.getTime()) return NextResponse.json({ error: 'expires_in_past' }, { status: 400 })

  const actor = { supa: guard.supa, userId: guard.user.id }
  const t = await resolveTarget(actor, b)
  if (!t.ok) return NextResponse.json(t.body, { status: t.status })

  const id = newLicenseId(now)
  // 同じ秒に 2 つ出すと発行番号がぶつかる（発行番号は台帳と拠点での突き合わせに使う）
  const { count } = await createSupabaseService().from('license_issues').select('id', { count: 'exact', head: true }).eq('license_key_id', id)
  if ((count ?? 0) > 0) return NextResponse.json({ error: 'id_conflict' }, { status: 409 })

  const sp: SignPayload = {
    id, org: b.org, edition: b.edition, max_cameras: b.max_cameras, max_nodes: b.max_nodes,
    issued_at: now, expires_at: expires, note: b.key_note ?? '', macs, options: b.options,
  }
  const key = signLicense(sp, signer)
  // 署名したものを貼り付けと同じ読み方で読み直す（作り方の誤りで拠点に通らないキーを出さない）
  const lic = parseLicenseKey(key, signer.publicKeyB64)
  if (!lic.ok || lic.fingerprint !== licenseFingerprint(key)) return NextResponse.json({ error: 'sign_failed' }, { status: 500 })

  const bad = ruleFailure(lic.payload, lic.fingerprint, b, t.target)
  if (bad) return NextResponse.json(bad.body, { status: bad.status })

  const r = await writeLicense(actor, b, t.target, lic, { signedInCloud: true })
  if (!r.ok) return NextResponse.json(r.body, { status: r.status })
  return NextResponse.json({ ...r.body, license_key: key }, { headers: { 'Cache-Control': 'no-store' } })
}
