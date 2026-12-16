/**
 * 警備システムの巡回の時刻（保存）。テナントの管理者と運営（操作中テナント）だけ。
 *
 * 平日の時刻と、休日（休日にする曜日・休日にする日）の時刻を分けて持つ。時刻は日本時間。
 * 読むのは /api/admin/guard/patrol-points の GET（画面が 1 回で描けるよう、まとめて返している）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { dbErrorCode } from '@/lib/api/db-error'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardAdmin } from '@/lib/guard/admin'
import { normalizeTimes } from '@/lib/guard/patrols'

export const dynamic = 'force-dynamic'

const Body = z.object({
  store_id: z.string().uuid(),
  enabled: z.boolean(),
  times: z.array(z.string()).max(24),
  holiday_weekdays: z.array(z.number().int().min(0).max(6)).max(7),
  holiday_dates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(120),
  holiday_times: z.array(z.string()).max(24),
})

export async function PUT(req: NextRequest) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  if (!g.options.patrol) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' }, g.userId)
  const b = parsed.data
  const times = normalizeTimes(b.times)
  const holidayTimes = normalizeTimes(b.holiday_times)
  // 無い日付（2 月 30 日など）を受けない
  const datesOk = b.holiday_dates.every((d) => !Number.isNaN(Date.parse(d + 'T00:00:00Z')) && new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) === d)
  if (!times || !holidayTimes || !datesOk) return invalidInput(req, { error: 'invalid_body' }, g.userId)

  const { data: store } = await g.svc.from('stores').select('id').eq('id', b.store_id).eq('tenant_id', g.tenantId).eq('opt_guard_patrol', true).maybeSingle()
  if (!store) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  const row = {
    store_id: b.store_id, tenant_id: g.tenantId, enabled: b.enabled, times,
    holiday_weekdays: [...new Set(b.holiday_weekdays)].sort(), holiday_dates: [...new Set(b.holiday_dates)].sort(),
    holiday_times: holidayTimes, updated_at: new Date().toISOString(),
  }
  const { error } = await g.svc.from('guard_patrol_schedules').upsert(row, { onConflict: 'store_id' })
  if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/guard/patrol-schedule') }, { status: 500 })
  await recordAudit(g.svc, {
    actorUserId: g.userId, action: 'guard.patrol_schedule.update', targetType: 'guard_patrol_schedule', targetId: b.store_id, storeId: b.store_id,
    changes: { enabled: b.enabled, times: times.length, holiday_times: holidayTimes.length, holiday_dates: row.holiday_dates.length },
  })
  return NextResponse.json({ schedule: { enabled: row.enabled, times, holiday_weekdays: row.holiday_weekdays, holiday_dates: row.holiday_dates, holiday_times: holidayTimes } })
}
