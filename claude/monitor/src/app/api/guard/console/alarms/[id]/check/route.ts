/**
 * POST /api/guard/console/alarms/{id}/check — 発報の確認を始める・終える。
 *
 * - start: 未確認 → 確認中。だれが始めたかを残す（ほかの席にも「確認中」と出る）
 * - close: 確認済みにする。結果（異常あり・誤報・試験・判断できず）は必ず選ぶ
 *
 * 社員番号が効いているときだけ。だれが確認したかの根拠になるので、利用者ではなく警備員の ID を残す。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { requireGuardOperator } from '@/lib/guard/request'
import { alarmViewForStation, logGuardAccess } from '@/lib/guard/console-alarms'
import { restorePtzHome } from '@/lib/guard/ptz'

export const dynamic = 'force-dynamic'

const Body = z.discriminatedUnion('action', [
  z.object({ action: z.literal('start') }),
  z.object({
    action: z.literal('close'),
    result: z.enum(['real', 'false_alarm', 'test', 'unknown']),
    note: z.string().trim().max(1000).optional(),
  }),
])

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardOperator(req)
  if (!g.ok) return g.res
  const { id } = await ctx.params
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success || !z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_body' })
  if (!g.station.options.alarm) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const view = await alarmViewForStation(g.svc, g.station, id)
  if (!view) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  if (view.status === 'closed') return NextResponse.json({ error: 'already_closed' }, { status: 409 })

  const now = new Date().toISOString()
  const who = { tenantId: g.station.tenantId, storeId: view.store_id, stationId: g.station.id, operatorId: g.operator.id, viewId: view.id }
  if (parsed.data.action === 'start') {
    // 未確認のままのときだけ進める（2 つの席が同時に押しても、先の 1 人が担当になる）
    const { data } = await g.svc.from('guard_alarm_views')
      .update({ status: 'checking', checking_by: g.operator.id, checking_at: now })
      .eq('id', view.id).eq('status', 'unchecked').select('id')
    if (data && data.length > 0) await logGuardAccess(g.svc, { ...who, action: 'alarm_check' })
    return NextResponse.json({ ok: true, taken: !!data && data.length > 0 })
  }
  const { data } = await g.svc.from('guard_alarm_views')
    .update({
      status: 'closed', closed_by: g.operator.id, closed_at: now, result: parsed.data.result, note: parsed.data.note || null,
      // 確認を始めずに閉じたときも、担当を残す
      checking_by: view.checking_by ?? g.operator.id, checking_at: view.checking_at ?? now,
    })
    .eq('id', view.id).neq('status', 'closed').select('id')
  if (!data || data.length === 0) return NextResponse.json({ error: 'already_closed' }, { status: 409 })
  await logGuardAccess(g.svc, { ...who, action: 'alarm_close' })
  // 席が向きを変えたカメラを、設定の「戻す先」へ戻す
  await restorePtzHome(g.svc, view)
  // 確認済みにした発報のために開いていたライブ・録画は止める（閉じた発報の映像は、もう見せない）
  await g.svc.from('video_sessions').update({ stop_requested_at: now })
    .eq('guard_view_id', view.id).in('state', ['requested', 'dispatched', 'started']).is('stop_requested_at', null)
  return NextResponse.json({ ok: true })
}
