/**
 * ライセンス台帳（LICENSE_SPEC §3・G・VMS の E-4-10）
 *
 * GET  — 一覧（テナント権限・RLS で自テナントのみ）。テナント管理者・拠点管理者も見られる。
 *        パートナー・請求番号などは返さない（それは発行の履歴 license_issues にだけあり、運営だけが読む）。
 * POST — 登録/差し替え（運営 super_admin だけ・2026-11-16 発注者の決定。ライセンスは当社が発行する）。
 *        G・VMS 署名済みのキーを**そのまま**預かる。見出し（組織・台数・期限・MAC・オプション）は
 *        人の手入力でなく**キーから読み取る**（2026-12-12・食い違いを無くす）。環境変数
 *        NVMS_LICENSE_PUBKEY があれば署名も確かめる（最終的に確かめるのは拠点）。
 *        拠点（edge）の無い行（閉域・評価）も登録できる（配送はしない・台帳の記録だけ）。
 *        登録・差し替えのたびに発行の履歴 license_issues へ 1 行足す（書き換えない）。
 *        画面で署名して登録するのは POST /api/admin/licenses/issue（同じ決まり・同じ書き方）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { invalidInput } from '@/lib/api/invalid-input'
import { z } from 'zod'
import { requireAdmin, requireSuperAdmin } from '@/lib/admin/guard'
import { dbErrorCode } from '@/lib/api/db-error'
import { LICENSE_MAX_LEN, parseLicenseKey } from '@/lib/admin/license-key'
import { RegisterFields, resolveTarget, ruleFailure, writeLicense } from '@/lib/admin/license-register'

export const dynamic = 'force-dynamic'

const Body = RegisterFields.extend({
  license_blob: z.string().min(8).max(LICENSE_MAX_LEN + 64),
})

const LIST_COLS = 'id, edge_id, store_id, org_name, max_cameras, max_nodes, edition, options, license_key_id, site_name, expires_at, bound_mac, issued_at, license_version, status, created_at, updated_at'

export async function GET() {
  const guard = await requireAdmin()
  if (!guard.ok) return NextResponse.json({ error: guard.error }, { status: guard.status })
  // RLS（licenses_select）が自テナントに絞る。super_admin は横断。
  const { data, error } = await guard.supa
    .from('licenses')
    .select(LIST_COLS)
    .order('created_at', { ascending: false })
    .limit(500)
  if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/licenses') }, { status: 500 })
  return NextResponse.json({ licenses: data ?? [] })
}

export async function POST(req: NextRequest) {
  // 発行・差し替えは運営だけ (2026-11-16)。以前は拠点管理者まで登録できた
  const guard = await requireSuperAdmin()
  if (!guard.ok) return NextResponse.json({ error: guard.error }, { status: guard.status })

  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' }, guard.user.id)
  const b = parsed.data

  const lic = parseLicenseKey(b.license_blob, process.env.NVMS_LICENSE_PUBKEY)
  if (!lic.ok) return NextResponse.json({ error: lic.error }, { status: 400 })

  const actor = { supa: guard.supa, userId: guard.user.id }
  const t = await resolveTarget(actor, b)
  if (!t.ok) return NextResponse.json(t.body, { status: t.status })
  const bad = ruleFailure(lic.payload, lic.fingerprint, b, t.target)
  if (bad) return NextResponse.json(bad.body, { status: bad.status })

  const r = await writeLicense(actor, b, t.target, lic, { signedInCloud: false })
  return NextResponse.json(r.body, { status: r.ok ? 200 : r.status })
}
