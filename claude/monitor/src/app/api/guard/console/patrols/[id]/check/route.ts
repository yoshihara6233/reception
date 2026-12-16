/**
 * POST /api/guard/console/patrols/{id}/check — 巡回の確認を始める・ポイントの所見を残す・終える。
 *
 * - start: 確認待ち → 確認中。だれが始めたかを残す（ほかの席にも「確認中」と出る）
 * - point: ポイント 1 つの所見（異常なし・異常あり・判断できず）と、項目ごとの答え・メモ
 * - close: 確認済みにする。撮れたポイントのすべてに所見が要る。まとめの結果は所見から決まる
 *   （1 つでも異常ありなら異常あり）
 *
 * 社員番号が効いているときだけ。だれが確認したかの根拠になるので、利用者ではなく警備員の ID を残す。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { requireGuardOperator } from '@/lib/guard/request'
import { MAX_POINT_CHECKS, overallResult, PATROL_FINDINGS, type PatrolFinding } from '@/lib/guard/patrols'
import { logPatrolAccess, patrolRunForStation } from '@/lib/guard/patrol-views'

export const dynamic = 'force-dynamic'

const Body = z.discriminatedUnion('action', [
  z.object({ action: z.literal('start') }),
  z.object({
    action: z.literal('point'),
    point_id: z.string().uuid(),
    finding: z.enum(PATROL_FINDINGS),
    answers: z.array(z.boolean()).max(MAX_POINT_CHECKS).optional(),
    note: z.string().trim().max(500).optional(),
  }),
  z.object({ action: z.literal('close'), note: z.string().trim().max(1000).optional() }),
])

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardOperator(req)
  if (!g.ok) return g.res
  const { id } = await ctx.params
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success || !z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_body' })
  if (!g.station.options.patrol) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const run = await patrolRunForStation(g.svc, g.station, id)
  if (!run) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  if (run.status === 'closed') return NextResponse.json({ error: 'already_closed' }, { status: 409 })
  if (run.status !== 'waiting' && run.status !== 'checking') return NextResponse.json({ error: 'not_ready' }, { status: 409 })

  const b = parsed.data
  const now = new Date().toISOString()
  const who = { tenantId: g.station.tenantId, storeId: run.store_id, stationId: g.station.id, operatorId: g.operator.id, runId: run.id }

  if (b.action === 'start') {
    // 確認待ちのままのときだけ進める（2 つの席が同時に押しても、先の 1 人が担当になる）
    const { data } = await g.svc.from('guard_patrol_runs')
      .update({ status: 'checking', checking_by: g.operator.id, checking_at: now })
      .eq('id', run.id).eq('status', 'waiting').select('id')
    if (data && data.length > 0) await logPatrolAccess(g.svc, { ...who, action: 'patrol_check' })
    return NextResponse.json({ ok: true, taken: !!data && data.length > 0 })
  }

  if (b.action === 'point') {
    // 所見を残せるのは、撮れたポイントだけ（撮れなかったポイントは、理由が記録に残っている）
    const { data } = await g.svc.from('guard_patrol_shots')
      .update({ finding: b.finding, answers: b.answers ?? null, finding_note: b.note || null, checked_by: g.operator.id, checked_at: now })
      .eq('run_id', run.id).eq('point_id', b.point_id).eq('status', 'completed').select('point_id')
    if (!data || data.length === 0) return NextResponse.json({ error: 'not_found' }, { status: 404 })
    // 確認を始めずに所見を入れたときも、担当を残す
    if (run.status === 'waiting') {
      const { data: took } = await g.svc.from('guard_patrol_runs')
        .update({ status: 'checking', checking_by: g.operator.id, checking_at: now })
        .eq('id', run.id).eq('status', 'waiting').select('id')
      if (took && took.length > 0) await logPatrolAccess(g.svc, { ...who, action: 'patrol_check' })
    }
    return NextResponse.json({ ok: true })
  }

  const { data: shots } = await g.svc.from('guard_patrol_shots').select('status, finding').eq('run_id', run.id)
  const done = ((shots ?? []) as Array<{ status: string; finding: PatrolFinding | null }>).filter((s) => s.status === 'completed')
  if (done.some((s) => s.finding === null)) return NextResponse.json({ error: 'findings_missing' }, { status: 409 })
  const { data } = await g.svc.from('guard_patrol_runs')
    .update({
      status: 'closed', closed_by: g.operator.id, closed_at: now, result: overallResult(done.map((s) => s.finding)), note: b.note || null,
      checking_by: run.checking_by ?? g.operator.id, checking_at: run.checking_at ?? now,
    })
    .eq('id', run.id).in('status', ['waiting', 'checking']).select('id')
  if (!data || data.length === 0) return NextResponse.json({ error: 'already_closed' }, { status: 409 })
  await logPatrolAccess(g.svc, { ...who, action: 'patrol_close' })
  return NextResponse.json({ ok: true })
}
