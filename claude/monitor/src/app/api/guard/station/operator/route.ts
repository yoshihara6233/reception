/**
 * POST /api/guard/station/operator — 社員番号を確かめる・効かせる・交代する。
 *
 *   { action: 'lookup', employee_no } → 氏名を返す（まだ効かせない。画面で氏名を確かめてもらう）
 *   { action: 'start',  employee_no } → 効かせる（前の人が残っていれば「交代」で終わらせる）
 *   { action: 'end' }                 → 終わらせる（交代・巡回の完了）
 *
 * 席の鍵で守る（requireGuardStation）。社員番号は暗証番号ではないが、総当たりで名簿を
 * 引き出されないよう、席ごとに 20 回 / 5 分に絞る。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { rateLimitAllows } from '@/lib/rate-limit'
import { requireGuardStation } from '@/lib/guard/request'
import { EMPLOYEE_NO_RE, endOperatorSession, findOperator, startOperatorSession } from '@/lib/guard/operator'

export const dynamic = 'force-dynamic'

const Body = z.discriminatedUnion('action', [
  z.object({ action: z.literal('lookup'), employee_no: z.string().trim().regex(EMPLOYEE_NO_RE) }),
  z.object({ action: z.literal('start'), employee_no: z.string().trim().regex(EMPLOYEE_NO_RE) }),
  z.object({ action: z.literal('end'), reason: z.enum(['done', 'handover']).optional() }),
])

export async function POST(req: NextRequest) {
  const g = await requireGuardStation(req)
  if (!g.ok) return g.res
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' })
  const b = parsed.data

  if (b.action === 'end') {
    await endOperatorSession(g.svc, g.station, b.reason ?? 'handover')
    return new NextResponse(null, { status: 204 })
  }

  if (!(await rateLimitAllows(g.svc, `guard-operator:station:${g.station.id}`, 20, 300))) {
    return NextResponse.json({ error: 'rate_limited' }, { status: 429 })
  }
  const op = await findOperator(g.svc, g.station, b.employee_no)
  // 登録が無い・止めてある、を区別して返さない
  if (!op) return NextResponse.json({ error: 'operator_not_found' }, { status: 404 })
  if (b.action === 'lookup') return NextResponse.json({ operator: { name: op.name, employee_no: op.employeeNo } })

  const r = await startOperatorSession(g.svc, g.station, op)
  if (!r.ok) return NextResponse.json({ error: 'db_error' }, { status: 500 })
  return NextResponse.json({
    operator: { name: r.active.name, employee_no: r.active.employeeNo, started_at: r.active.startedAt },
    also_active_elsewhere: r.alsoActiveElsewhere,
  })
}
