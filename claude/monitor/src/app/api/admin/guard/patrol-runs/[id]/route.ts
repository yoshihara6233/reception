/**
 * 警備システムの巡回 1 回の中身（ポイントごとの静止画・基本画像・所見）。テナントの管理者と運営（操作中テナント）だけ。
 * 静止画を返すので、開いたことを記録する（だれが・いつ・どの巡回を）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { requireGuardImages } from '@/lib/guard/admin'
import { logPatrolAccess, PATROL_RUN_COLS, patrolShots, type PatrolRun } from '@/lib/guard/patrol-views'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardImages()
  if (!g.ok) return g.res
  if (!g.options.patrol) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_id' }, g.userId)
  const { data } = await g.svc.from('guard_patrol_runs').select(PATROL_RUN_COLS).eq('id', id).eq('tenant_id', g.tenantId).maybeSingle()
  const run = data as unknown as PatrolRun | null
  if (!run) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  const [shots, { data: store }] = await Promise.all([
    patrolShots(g.svc, run),
    g.svc.from('stores').select('name').eq('id', run.store_id).maybeSingle(),
  ])
  await logPatrolAccess(g.svc, { tenantId: g.tenantId, storeId: run.store_id, action: 'patrol_view', runId: run.id, actorUserId: g.userId, supportGrantId: g.supportGrantId })
  return NextResponse.json({
    run: {
      id: run.id, store_name: (store as { name?: string } | null)?.name ?? '', trigger: run.trigger, status: run.status,
      created_at: run.created_at, captured_at: run.captured_at, closed_at: run.closed_at, result: run.result, note: run.note,
      frames_purged: run.frames_purged_at !== null,
    },
    shots,
  }, { headers: { 'cache-control': 'no-store' } })
}
