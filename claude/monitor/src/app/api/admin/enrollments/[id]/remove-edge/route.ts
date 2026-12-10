/**
 * POST /api/admin/enrollments/<id>/remove-edge — 立ち上げ状況から、つながっていない機器 (エッジ) を外す (2026-12-11)。
 *
 * 12/10 の USB の通しで、入れ直した拠点の古いエッジが「立ち上げ状況」に残り、テナント管理者
 * (パートナー) には消す手段が無かった (消せるのはスーパー管理者の /admin/edges/<id> だけ)。
 *
 * 外せる条件 (サーバで確かめる・画面だけの安全策にしない):
 *   - 全体管理者か、その拠点が見えるテナント管理者 (RLS のセッションで店舗を読めること)
 *   - **つながっていない機器だけ**: 最後の生存報告が EDGE_REMOVABLE_MS (1 時間) より前 (または一度も無い)。
 *     動いている拠点のクラウド連携を、選び間違いで切らないため (動いている機器を外すのは運営の画面だけ)
 * 外すと、エッジの行と、配下のカメラを参照する発報の記録を消す (運営の削除と同じ・lib/admin/alarm-purge.ts)。
 * 現地の G・VMS の録画には触れない。
 */
import { NextRequest, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin/guard'
import { createSupabaseService } from '@/lib/supabase/server'
import { recordAudit } from '@/lib/admin/audit'
import { alarmPurgeCounts, alarmPurgeFailureBody, purgeEdgeAlarmRecords } from '@/lib/admin/alarm-purge'
import { dbErrorCode } from '@/lib/api/db-error'
import { EDGE_REMOVABLE_MS, silentFor } from '@/lib/admin/edge-offline'

export async function POST(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireAdmin()
  if (!guard.ok) return NextResponse.json({ error: guard.error }, { status: guard.status })
  if (guard.profile.role !== 'super_admin' && guard.profile.role !== 'tenant_admin') {
    return NextResponse.json({ error: 'insufficient_role' }, { status: 403 })
  }

  const { id } = await ctx.params
  const svc = createSupabaseService()
  const { data: tok } = await svc
    .from('enrollment_tokens').select('id, store_id, edge_id').eq('id', id).maybeSingle()
  if (!tok || !tok.edge_id) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  // 認可: 店舗が見えるか (RLS のセッション)。見えなければ有無も教えない
  const { data: store } = await guard.supa.from('stores').select('id').eq('id', tok.store_id).maybeSingle()
  if (!store) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  const edgeId = tok.edge_id as string
  const { data: edge } = await svc
    .from('edge_devices').select('id, store_id, last_seen_at').eq('id', edgeId).maybeSingle()
  if (!edge || edge.store_id !== tok.store_id) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  if (!silentFor(edge.last_seen_at as string | null, EDGE_REMOVABLE_MS)) {
    return NextResponse.json({ error: 'edge_online' }, { status: 409 })
  }

  const purge = await purgeEdgeAlarmRecords(svc, edgeId)
  if (!purge.ok) return NextResponse.json(alarmPurgeFailureBody(purge), { status: 500 })
  const { error } = await svc.from('edge_devices').delete().eq('id', edgeId)
  if (error) {
    return NextResponse.json({ error: 'delete_failed', message: dbErrorCode(error, '/api/admin/enrollments/[id]/remove-edge') }, { status: 500 })
  }

  await recordAudit(guard.supa, {
    actorUserId: guard.user.id,
    action: 'edge.delete',
    targetType: 'edge',
    targetId: edgeId,
    storeId: tok.store_id as string,
    changes: { via: 'provisioning', enrollment: id, last_seen_at: edge.last_seen_at ?? null, ...alarmPurgeCounts(purge) },
  })
  return NextResponse.json({ ok: true })
}
