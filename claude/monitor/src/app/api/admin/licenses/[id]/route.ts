/**
 * DELETE /api/admin/licenses/[id] — 台帳での失効（revoke）
 *
 * 運営 (super_admin) だけが行える (2026-11-16 発注者の決定。以前は拠点管理者まで失効できた)。
 *
 * 物理削除ではなく status='revoked'（監査のため台帳に残す）。失効後は GET /api/edge/license が
 * 204 を返すが、**拠点の nvmsd は 204 ではライセンスを外さない**（署名の無い取り下げで全拠点を
 * 一斉に外せないようにするため・LICENSE_SPEC 付録 A.6・C）。拠点に効かせるには、期限を切った
 * キーを新しい発行日で署名して差し替える（種別「取り消し」）。
 * unique index（有効1件/エッジ）が空くので、同じエッジに再発行できる。
 * 発行の履歴 license_issues に種別 ledger_revoke で 1 行足す（本文 {reason} を任意で受ける）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/guard'
import { createSupabaseService } from '@/lib/supabase/server'
import { recordAudit, storeIdForEdge } from '@/lib/admin/audit'
import { dbErrorCode } from '@/lib/api/db-error'

export const dynamic = 'force-dynamic'

export async function DELETE(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  const guard = await requireSuperAdmin()
  if (!guard.ok) return NextResponse.json({ error: guard.error }, { status: guard.status })

  const { id } = await ctx.params
  const body = await req.json().catch(() => null) as { reason?: unknown } | null
  const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 500) || null : null

  // 認可: RLS で自テナントのライセンスのみ見える。見えなければ 404 相当。
  const { data: lic } = await guard.supa
    .from('licenses')
    .select('id, edge_id, store_id, tenant_id, status, license_key_id, org_name, edition, max_cameras, max_nodes, options, bound_mac, issued_at, fingerprint, license_version, site_name')
    .eq('id', id).maybeSingle()
  if (!lic) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  if (lic.status !== 'active') return NextResponse.json({ error: 'already_revoked' }, { status: 409 })
  const edgeId = (lic.edge_id as string | null) ?? null
  if (edgeId) {
    // licenses の読み取りの決まりはテナントまでしか見ない。拠点管理者 (store_manager) は、同じ
    // テナントの担当外の拠点のライセンスも見えてしまうので、そのエッジ (= 拠点) が見えるかを
    // 重ねて確かめる (2026-11-13・見直しの続き)。発行 (POST) と同じ確かめ方。
    const { data: edge } = await guard.supa
      .from('edge_devices').select('id').eq('id', edgeId).maybeSingle()
    if (!edge) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  }

  const svc = createSupabaseService()
  const { error } = await svc
    .from('licenses').update({ status: 'revoked', updated_at: new Date().toISOString() }).eq('id', id)
  if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/licenses/[id]') }, { status: 500 })

  const { error: histErr } = await svc.from('license_issues').insert({
    license_row_id: id, tenant_id: lic.tenant_id, edge_id: edgeId, store_id: lic.store_id,
    kind: 'ledger_revoke', prev_key_id: lic.license_key_id, reason,
    license_key_id: lic.license_key_id, org_name: lic.org_name, edition: lic.edition,
    max_cameras: lic.max_cameras, max_nodes: lic.max_nodes, options: lic.options ?? [],
    macs: lic.bound_mac ? String(lic.bound_mac).split(',') : [],
    issued_at: lic.issued_at, fingerprint: lic.fingerprint, license_version: lic.license_version,
    site_name: lic.site_name, created_by: guard.user.id,
  })
  if (histErr) return NextResponse.json({ error: dbErrorCode(histErr, '/api/admin/licenses/[id]#history'), revoked: true }, { status: 500 })

  await recordAudit(guard.supa, {
    actorUserId: guard.user.id,
    action: 'license.revoke',
    targetType: edgeId ? 'edge' : 'license',
    targetId: edgeId ?? id,
    storeId: edgeId ? await storeIdForEdge(guard.supa, edgeId) : null,
    changes: { license_id: id, reason },
  })
  return NextResponse.json({ ok: true })
}
