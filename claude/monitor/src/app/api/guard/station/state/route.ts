/**
 * GET /api/guard/station/state — 席の画面が、自分の席と、いま効いている警備員を知る。
 * POST — 「監視を開始」を押した（armed）。
 *
 * 席の鍵で守る（requireGuardStation）。定期の問い合わせなので、警備員の最後に操作した時刻は
 * 進めない（だれも操作していないのに効き目が続かないように）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { requireGuardStation } from '@/lib/guard/request'
import { currentOperator } from '@/lib/guard/operator'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const g = await requireGuardStation(req)
  if (!g.ok) return g.res
  const operator = await currentOperator(g.svc, g.station, { touch: false })
  return NextResponse.json({
    station: { id: g.station.id, name: g.station.name },
    options: g.station.options,
    operator: operator ? { name: operator.name, employee_no: operator.employeeNo, started_at: operator.startedAt } : null,
    operator_idle_min: g.station.operatorIdleMin,
  }, { headers: { 'cache-control': 'no-store' } })
}

export async function POST(req: NextRequest) {
  const g = await requireGuardStation(req)
  if (!g.ok) return g.res
  const now = new Date().toISOString()
  await g.svc.from('guard_stations').update({ armed_at: now, last_seen_at: now }).eq('id', g.station.id)
  return new NextResponse(null, { status: 204 })
}
