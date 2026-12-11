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
 */
import { NextRequest, NextResponse } from 'next/server'
import { invalidInput } from '@/lib/api/invalid-input'
import { z } from 'zod'
import { requireAdmin, requireSuperAdmin } from '@/lib/admin/guard'
import { createSupabaseService } from '@/lib/supabase/server'
import { recordAudit, storeIdForEdge } from '@/lib/admin/audit'
import { dbErrorCode } from '@/lib/api/db-error'
import { resolveAdminContext } from '@/lib/tenant/acting'
import { LICENSE_MAX_LEN, parseLicenseKey } from '@/lib/admin/license-key'
import { LICENSE_KINDS, checkIssueRules, jstDate } from '@/lib/admin/license-rules'

export const dynamic = 'force-dynamic'

const opt = (max: number) => z.string().max(max).transform((s) => s.trim() || null).nullable().optional()

const Body = z.object({
  edge_id:        z.string().uuid().nullable().optional(),
  // 拠点の無い行を差し替えるとき、置き換える元の行（licenses.id）
  replace_id:     z.string().uuid().nullable().optional(),
  license_blob:   z.string().min(8).max(LICENSE_MAX_LEN + 64),
  kind:           z.enum(LICENSE_KINDS),
  reason:         opt(500),
  partner:        opt(200),
  tier:           z.enum(['bronze', 'gold', 'platinum', 'direct']).nullable().optional(),
  site_name:      opt(200),
  plan:           z.enum(['1y', '60m']).nullable().optional(),
  contract_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  billing_ref:    opt(100),
  received_at:    z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/).nullable().optional(),
  approved_by:    opt(100),
  notes:          opt(1000),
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

interface CurRow { id: string; license_version: number; issued_at: string | null; fingerprint: string | null; license_key_id: string | null }

export async function POST(req: NextRequest) {
  // 発行・差し替えは運営だけ (2026-11-16)。以前は拠点管理者まで登録できた
  const guard = await requireSuperAdmin()
  if (!guard.ok) return NextResponse.json({ error: guard.error }, { status: guard.status })

  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' }, guard.user.id)
  const b = parsed.data

  const lic = parseLicenseKey(b.license_blob, process.env.NVMS_LICENSE_PUBKEY)
  if (!lic.ok) return NextResponse.json({ error: lic.error }, { status: 400 })
  const p = lic.payload

  const svc = createSupabaseService()
  const warnings: string[] = []
  if (!lic.signatureChecked) warnings.push('signature_unchecked')
  if (p.macs.length === 0) warnings.push('unbound')

  // 対象（拠点か、拠点の無い行）とテナント・いま有効な行を決める
  let tenantId: string
  let storeId: string | null = null
  let cur: CurRow | null = null
  const edgeId = b.edge_id ?? null
  if (edgeId) {
    // 認可: 呼び出し管理者からそのエッジ（＝店舗）が見えるか（RLS セッション）→ tenant を得る。
    const { data: edge } = await guard.supa
      .from('edge_devices').select('id, store_id, reported_mac, stores(tenant_id)').eq('id', edgeId).maybeSingle()
    if (!edge) return NextResponse.json({ error: 'edge_not_found' }, { status: 404 })
    const t = (edge as { stores?: { tenant_id?: string } }).stores?.tenant_id
    if (!t) return NextResponse.json({ error: 'edge_has_no_tenant' }, { status: 400 })
    tenantId = t
    storeId = (edge.store_id as string | null) ?? null
    const mac = (edge.reported_mac as string | null)?.toLowerCase() ?? null
    // クラスタでは窓口ノードの MAC だけが申告される（付録 A.4）。合わなくても止めず、知らせるだけ
    if (mac && p.macs.length > 0 && !p.macs.includes(mac)) warnings.push('mac_not_reported')
    const { data } = await svc.from('licenses')
      .select('id, license_version, issued_at, fingerprint, license_key_id').eq('edge_id', edgeId).eq('status', 'active').maybeSingle()
    cur = (data as CurRow | null) ?? null
  } else {
    const ctx = await resolveAdminContext(guard.supa)
    if (!ctx.tenantId) return NextResponse.json({ error: 'tenant_required' }, { status: 400 })
    tenantId = ctx.tenantId
    if (b.replace_id) {
      const { data } = await svc.from('licenses')
        .select('id, license_version, issued_at, fingerprint, license_key_id')
        .eq('id', b.replace_id).eq('tenant_id', tenantId).is('edge_id', null).eq('status', 'active').maybeSingle()
      if (!data) return NextResponse.json({ error: 'replace_not_found' }, { status: 404 })
      cur = data as CurRow
    }
  }

  const rule = checkIssueRules(p, lic.fingerprint, {
    kind: b.kind, partner: b.partner ?? null, siteName: b.site_name ?? null, hasEdge: !!edgeId,
    billingRef: b.billing_ref ?? null, approvedBy: b.approved_by ?? null, reason: b.reason ?? null,
  }, cur ? { issuedAt: cur.issued_at, fingerprint: cur.fingerprint } : null)
  if (rule) return NextResponse.json({ error: rule }, { status: rule === 'older_license' || rule === 'same_license' || rule === 'replace_kind_required' ? 409 : 400 })

  const meta = {
    org_name: p.org,
    max_cameras: p.max_cameras,
    max_nodes: p.max_nodes,
    edition: p.edition,
    options: p.options,
    license_key_id: p.id,
    issued_at: p.issued_at,
    expires_at: p.expires_at ? jstDate(p.expires_at) : null,
    bound_mac: p.macs.length > 0 ? p.macs.join(',') : null,
    fingerprint: lic.fingerprint,
    site_name: b.site_name ?? null,
    notes: b.notes ?? null,
  }

  let rowId: string
  let version: number
  if (cur) {
    version = cur.license_version + 1
    const { error } = await svc.from('licenses').update({
      ...meta, license_blob: lic.key, license_version: version, updated_at: new Date().toISOString(),
    }).eq('id', cur.id)
    if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/licenses') }, { status: 500 })
    rowId = cur.id
  } else {
    version = 1
    const { data, error } = await svc.from('licenses').insert({
      edge_id: edgeId, store_id: storeId, tenant_id: tenantId, ...meta, license_blob: lic.key,
      created_by: guard.user.id,
    }).select('id').single()
    if (error) {
      const dup = error.code === '23505'
      return NextResponse.json({ error: dup ? 'active_license_exists' : dbErrorCode(error, '/api/admin/licenses') }, { status: dup ? 409 : 500 })
    }
    rowId = data.id
  }

  // 発行の履歴（書き換えない）。キーそのものは置かず指紋だけ
  const { error: histErr } = await svc.from('license_issues').insert({
    license_row_id: rowId, tenant_id: tenantId, edge_id: edgeId, store_id: storeId,
    kind: b.kind, prev_key_id: cur?.license_key_id ?? null, reason: b.reason ?? null,
    license_key_id: p.id, org_name: p.org, edition: p.edition, max_cameras: p.max_cameras, max_nodes: p.max_nodes,
    options: p.options, macs: p.macs, issued_at: p.issued_at, expires_at: p.expires_at,
    fingerprint: lic.fingerprint, license_version: version,
    site_name: b.site_name ?? null, partner: b.partner ?? null, tier: b.tier ?? null, plan: b.plan ?? null,
    contract_start: b.contract_start ?? null, billing_ref: b.billing_ref ?? null,
    received_at: b.received_at ? new Date(b.received_at.length === 10 ? `${b.received_at}T00:00:00+09:00` : `${b.received_at}:00+09:00`).toISOString() : null,
    approved_by: b.approved_by ?? null, notes: b.notes ?? null,
    signature_checked: lic.signatureChecked, created_by: guard.user.id,
  })
  if (histErr) {
    // 台帳の行は書けたが履歴が書けなかった。黙って成功にしない（運営がやり直せるように知らせる）
    return NextResponse.json({ error: dbErrorCode(histErr, '/api/admin/licenses#history'), id: rowId, ledger_written: true }, { status: 500 })
  }

  await recordAudit(guard.supa, {
    actorUserId: guard.user.id,
    action: cur ? 'license.reissue' : 'license.issue',
    targetType: edgeId ? 'edge' : 'license',
    targetId: edgeId ?? rowId,
    storeId: edgeId ? await storeIdForEdge(guard.supa, edgeId) : null,
    changes: {
      kind: b.kind, license_key_id: p.id, org_name: p.org, max_cameras: p.max_cameras, max_nodes: p.max_nodes,
      expires_at: meta.expires_at, options: p.options, signature_checked: lic.signatureChecked,
    },
  })
  return NextResponse.json({ ok: true, id: rowId, version, license_key_id: p.id, signature_checked: lic.signatureChecked, warnings })
}
