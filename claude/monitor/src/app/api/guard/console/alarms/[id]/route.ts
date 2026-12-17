/**
 * GET /api/guard/console/alarms/{id} — 発報の映像の中身（静止画の一覧と番地）。
 *
 * 社員番号が効いているときだけ返す。開いたことは記録する（だれが・いつ・どの発報を）。
 * 静止画は後から足されるので、画面は「これで全部」（frames_done_at）になるまで取り直す。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { requireGuardOperator } from '@/lib/guard/request'
import { alarmFrames, alarmViewForStation, logGuardAccess } from '@/lib/guard/console-alarms'
import { alarmPtz } from '@/lib/guard/ptz'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  // auto=1 は、窓を開いたまま静止画を読み足す呼び出し。警備員の操作ではないので、効き目を延ばさない
  const g = await requireGuardOperator(req, { touch: req.nextUrl.searchParams.get('auto') !== '1' })
  if (!g.ok) return g.res
  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_id' })
  if (!g.station.options.alarm) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const view = await alarmViewForStation(g.svc, g.station, id)
  if (!view) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  const [{ data: store }, { data: cams }, frames, names, ptz] = await Promise.all([
    g.svc.from('stores').select('name').eq('id', view.store_id).maybeSingle(),
    g.svc.from('recorder_cameras').select('id, name').in('id', view.camera_ids),
    alarmFrames(g.svc, view),
    (async () => {
      const ids = [view.checking_by, view.closed_by].filter((x): x is string => !!x)
      if (ids.length === 0) return new Map<string, string>()
      const { data } = await g.svc.from('guard_operators').select('id, name').in('id', ids).eq('tenant_id', g.station.tenantId)
      return new Map(((data ?? []) as Array<{ id: string; name: string }>).map((o) => [o.id, o.name]))
    })(),
    // 席が回してよいプリセット（閉じた発報では出さない）
    view.status === 'closed' ? Promise.resolve({}) : alarmPtz(g.svc, view),
  ])
  await logGuardAccess(g.svc, {
    tenantId: g.station.tenantId, storeId: view.store_id, stationId: g.station.id,
    operatorId: g.operator.id, action: 'alarm_view', viewId: view.id,
  })
  const camName = new Map(((cams ?? []) as Array<{ id: string; name: string | null }>).map((c) => [c.id, c.name ?? '']))
  return NextResponse.json({
    alarm: {
      id: view.id, store_name: (store as { name?: string } | null)?.name ?? '', input_name: view.input_name, kind: view.kind,
      occurred_at: view.occurred_at, received_at: view.received_at, late: view.late, is_test: view.is_test === true,
      frames_done: view.frames_done_at !== null,
      pre_sec: view.pre_sec, post_sec: view.post_sec, interval_ms: view.interval_ms,
      status: view.status,
      checking_by_name: view.checking_by ? (names.get(view.checking_by) ?? null) : null,
      closed_by_name: view.closed_by ? (names.get(view.closed_by) ?? null) : null,
      closed_at: view.closed_at, result: view.result, note: view.note,
    },
    cameras: view.camera_ids.map((cid) => ({ id: cid, name: camName.get(cid) ?? '', ptz: (ptz as Record<string, { presets: string[] }>)[cid]?.presets ?? [] })),
    frames,
  }, { headers: { 'cache-control': 'no-store' } })
}
