/**
 * GET /api/guard/console/patrols/{id} — 巡回 1 回の中身（ポイントごとの静止画・基本画像・所見）。
 *
 * 社員番号が効いているときだけ返す。開いたことは記録する（だれが・いつ・どの巡回を）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { requireGuardOperator } from '@/lib/guard/request'
import { logPatrolAccess, patrolRunForStation, patrolShots } from '@/lib/guard/patrol-views'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardOperator(req)
  if (!g.ok) return g.res
  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_id' })
  if (!g.station.options.patrol) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const run = await patrolRunForStation(g.svc, g.station, id)
  if (!run) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  const [shots, { data: store }, { data: cams }, names] = await Promise.all([
    patrolShots(g.svc, run),
    g.svc.from('stores').select('name').eq('id', run.store_id).maybeSingle(),
    g.svc.from('guard_patrol_shots').select('camera_id').eq('run_id', run.id),
    (async () => {
      const ids = [run.checking_by, run.closed_by].filter((x): x is string => !!x)
      if (ids.length === 0) return new Map<string, string>()
      const { data } = await g.svc.from('guard_operators').select('id, name').in('id', ids).eq('tenant_id', g.station.tenantId)
      return new Map(((data ?? []) as Array<{ id: string; name: string }>).map((o) => [o.id, o.name]))
    })(),
  ])
  const camIds = [...new Set(((cams ?? []) as Array<{ camera_id: string }>).map((c) => c.camera_id))]
  const { data: camRows } = camIds.length ? await g.svc.from('recorder_cameras').select('id, name').in('id', camIds) : { data: [] }
  const camName = new Map(((camRows ?? []) as Array<{ id: string; name: string | null }>).map((c) => [c.id, c.name ?? '']))
  await logPatrolAccess(g.svc, {
    tenantId: g.station.tenantId, storeId: run.store_id, action: 'patrol_view', runId: run.id,
    stationId: g.station.id, operatorId: g.operator.id,
  })
  return NextResponse.json({
    run: {
      id: run.id, store_name: (store as { name?: string } | null)?.name ?? '', trigger: run.trigger, status: run.status,
      created_at: run.created_at, captured_at: run.captured_at,
      checking_by_name: run.checking_by ? (names.get(run.checking_by) ?? null) : null,
      closed_by_name: run.closed_by ? (names.get(run.closed_by) ?? null) : null,
      closed_at: run.closed_at, result: run.result, note: run.note,
    },
    shots: shots.map((s) => ({ ...s, camera_name: camName.get(s.camera_id) ?? '' })),
  }, { headers: { 'cache-control': 'no-store' } })
}
