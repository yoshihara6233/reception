/**
 * POST /api/guard/console/alarms/{id}/video — 発報のカメラのライブか録画を開く（管制の席から）。
 *
 *   { camera_id, kind: 'hls_live' | 'hls_vod' } → 201 { id }
 *
 * いまの遠隔視聴（接続仕様 §5・video_sessions）と同じ仕組みで、入口だけが違う:
 * 利用者のサインインの代わりに、席の鍵と社員番号で入る。開けるのは、受け持ちの施設の、
 * まだ閉じていない発報の、入力に結び付けたカメラだけ（目的の範囲: 発報の確認）。
 * 録画は、発報の 30 秒前から 10 分後までを見せる。
 *
 * 開いたことは、警備員の名前で記録する（だれが・いつ・どの発報の・どのカメラを）。
 * 現場の G・VMS の視聴記録には「警備 <氏名>」で残る。
 * 同時視聴の数は、テナントの上限にふつうの視聴と一緒に数える（上限なら 429）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { requireGuardOperator } from '@/lib/guard/request'
import { alarmViewForStation } from '@/lib/guard/console-alarms'
import { alarmPlaybackRange, alarmVideoAllowed, GUARD_VIDEO_KINDS, guardViewerName } from '@/lib/guard/video'
import { hasCapability } from '@/lib/edge/capabilities'
import { videoR2Configured } from '@/lib/storage/video-r2'
import { heavyAllows, tooManyRequests } from '@/lib/limits/heavy'
import { extendPollFast } from '@/lib/edge/poll-interval'

export const dynamic = 'force-dynamic'

const Body = z.object({ camera_id: z.string().uuid(), kind: z.enum(GUARD_VIDEO_KINDS) })

interface CameraRow {
  id: string
  recorders: { edge_id: string; stores: { store_id: string; agent_version: string | null; capabilities: string[] | null } | null } | null
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardOperator(req)
  if (!g.ok) return g.res
  const { id } = await ctx.params
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success || !z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_body' })
  const { camera_id, kind } = parsed.data
  if (!g.station.options.alarm) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })

  // 目的の範囲: 受け持ちの施設の、まだ閉じていない発報の、入力に結び付けたカメラだけ
  const view = await alarmViewForStation(g.svc, g.station, id)
  if (!view) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  if (!alarmVideoAllowed(view, camera_id)) return NextResponse.json({ error: 'out_of_scope' }, { status: 403 })

  // カメラが、その発報の施設のものであることを確かめる（発報の記録のカメラの ID を、そのまま信じない）
  const { data: cam } = await g.svc
    .from('recorder_cameras')
    .select('id, recorders ( edge_id, stores: edge_devices ( store_id, agent_version, capabilities ) )')
    .eq('id', camera_id).is('removed_at', null)
    .maybeSingle()
  const c = cam as unknown as CameraRow | null
  const edge = c?.recorders?.stores ?? null
  if (!c?.recorders || !edge || edge.store_id !== view.store_id) return NextResponse.json({ error: 'camera_not_found' }, { status: 404 })
  if (!hasCapability(edge, kind)) return NextResponse.json({ error: 'not_supported' }, { status: 409 })
  if (!videoR2Configured()) return NextResponse.json({ error: 'storage_unavailable' }, { status: 503 })

  // 回数の上限（開き直しの連打を止める）。席ではなく警備員ごとに数える
  const allowed = await heavyAllows(g.svc, 'video-session', { user: g.operator.id })
  if (!allowed.ok) return tooManyRequests(allowed.retryAfterSec)

  const range = kind === 'hls_vod' ? alarmPlaybackRange(view.occurred_at) : null
  // 前のセッションを止める・同時視聴の上限を確かめる・行を作るまでは、ふつうの視聴と同じ関数で行う
  const { data: opened, error } = await g.svc
    .rpc('open_video_session', {
      p_user: g.operator.id,
      p_store_id: view.store_id,
      p_edge_id: c.recorders.edge_id,
      p_camera_id: camera_id,
      p_viewer_name: guardViewerName(g.operator.name),
      p_kind: kind,
      p_stream: 'sub',
      p_vod_from: range?.from ?? null,
      p_vod_to: range?.to ?? null,
    })
    .single<{ session_id: string | null; active_count: number; limit_max: number; rejected: boolean }>()
  if (error || !opened) return NextResponse.json({ error: 'session_create_failed' }, { status: 500 })
  if (opened.rejected || !opened.session_id) {
    return NextResponse.json({ error: 'session_limit_reached', limit: opened.limit_max, active: opened.active_count }, { status: 429 })
  }
  // 席・警備員・発報を行に書く。書けなければ、だれのものか分からない視聴を残さない（止める）
  const { error: tagErr } = await g.svc.from('video_sessions')
    .update({ guard_station_id: g.station.id, guard_operator_id: g.operator.id, guard_view_id: view.id })
    .eq('id', opened.session_id)
  const { error: logErr } = tagErr ? { error: tagErr } : await g.svc.from('guard_access_log').insert({
    tenant_id: g.station.tenantId, store_id: view.store_id, station_id: g.station.id, operator_id: g.operator.id,
    action: kind === 'hls_live' ? 'alarm_live' : 'alarm_playback', view_id: view.id, camera_id,
  })
  if (tagErr || logErr) {
    await g.svc.from('video_sessions').update({ stop_requested_at: new Date().toISOString() }).eq('id', opened.session_id)
    return NextResponse.json({ error: 'log_failed' }, { status: 500 })
  }
  await extendPollFast(g.svc, c.recorders.edge_id)
  return NextResponse.json({ id: opened.session_id }, { status: 201 })
}
