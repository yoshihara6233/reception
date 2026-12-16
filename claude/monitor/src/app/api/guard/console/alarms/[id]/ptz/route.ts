/**
 * POST /api/guard/console/alarms/{id}/ptz — 発報のカメラの向きを、決めたプリセットへ変える（管制の席から）。
 *
 *   { camera_id, preset } → 202 { ok: true }
 *
 * 席が回せるのは、**まだ閉じていない発報の、入力に結び付けたカメラの、設定に載せたプリセットだけ**。
 * 施設の G・VMS へ指示（guard_ptz_preset）を出すだけで、回り終わるのは待たない（ライブの映像で確かめる）。
 * 回したことは、警備員の名前で記録する（だれが・いつ・どの発報の・どのカメラを・どのプリセットへ）。
 * 記録できなければ、回さない。確認を終えると、設定の「戻す先」へ戻す指示が出る。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { requireGuardOperator } from '@/lib/guard/request'
import { alarmViewForStation } from '@/lib/guard/console-alarms'
import { alarmVideoAllowed } from '@/lib/guard/video'
import { alarmPtz, cameraEdge, enqueuePtz, MAX_PRESET_LEN, ptzAllowed } from '@/lib/guard/ptz'
import { hasCapability } from '@/lib/edge/capabilities'
import { rateLimitAllows } from '@/lib/rate-limit'
import { extendPollFast } from '@/lib/edge/poll-interval'

export const dynamic = 'force-dynamic'

const Body = z.object({ camera_id: z.string().uuid(), preset: z.string().trim().min(1).max(MAX_PRESET_LEN) })
/** 1 人の警備員が向きを変えられる回数（60 秒に 20 回）。押し続けて雲台を振り回さないため。 */
const PTZ_LIMIT = 20
const PTZ_WINDOW_SEC = 60

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardOperator(req)
  if (!g.ok) return g.res
  const { id } = await ctx.params
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success || !z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_body' })
  const { camera_id, preset } = parsed.data
  if (!g.station.options.alarm) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })

  const view = await alarmViewForStation(g.svc, g.station, id)
  if (!view) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  if (!alarmVideoAllowed(view, camera_id) || !ptzAllowed(await alarmPtz(g.svc, view), camera_id, preset)) {
    return NextResponse.json({ error: 'out_of_scope' }, { status: 403 })
  }
  const edge = await cameraEdge(g.svc, camera_id)
  if (!edge || edge.store_id !== view.store_id) return NextResponse.json({ error: 'camera_not_found' }, { status: 404 })
  if (!hasCapability(edge, 'guard_alarm') && !hasCapability(edge, 'guard_patrol')) return NextResponse.json({ error: 'not_supported' }, { status: 409 })
  if (!(await rateLimitAllows(g.svc, `guard-ptz:${g.operator.id}`, PTZ_LIMIT, PTZ_WINDOW_SEC))) {
    return NextResponse.json({ error: 'too_many_requests' }, { status: 429, headers: { 'retry-after': String(PTZ_WINDOW_SEC) } })
  }

  // 先に記録する。記録できないときは、向きを変えない
  const { error: logErr } = await g.svc.from('guard_access_log').insert({
    tenant_id: g.station.tenantId, store_id: view.store_id, station_id: g.station.id, operator_id: g.operator.id,
    action: 'alarm_ptz', view_id: view.id, camera_id, detail: preset,
  })
  if (logErr) return NextResponse.json({ error: 'log_failed' }, { status: 500 })
  const sent = await enqueuePtz(g.svc, edge.edge_id, camera_id, edge.channel, preset)
  if ('error' in sent) return NextResponse.json({ error: 'command_failed' }, { status: 500 })
  await extendPollFast(g.svc, edge.edge_id)
  return NextResponse.json({ ok: true }, { status: 202 })
}
