/**
 * 警備システムの設定（社員番号の効き目の時間・席を使える接続元・発報と巡回の静止画を持つ日数）。
 * テナントの管理者と運営（操作中テナント）だけ。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { dbErrorCode } from '@/lib/api/db-error'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardAdmin } from '@/lib/guard/admin'
import { isValidAllowEntry } from '@/lib/guard/ip-allow'

export const dynamic = 'force-dynamic'

const DEFAULTS = { operator_idle_min: 10, station_ip_allow: [] as string[], alarm_retention_days: 90 }
const COLS = 'operator_idle_min, station_ip_allow, alarm_retention_days'

export async function GET() {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  const { data, error } = await g.svc.from('guard_settings').select(COLS).eq('tenant_id', g.tenantId).maybeSingle()
  if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/guard/settings') }, { status: 500 })
  return NextResponse.json({ settings: data ?? DEFAULTS, options: g.options })
}

const Body = z.object({
  operator_idle_min: z.number().int().min(1).max(120).optional(),
  station_ip_allow: z.array(z.string().trim().max(45)).max(20).optional(),
  // 発報の前後の静止画と、巡回の静止画を持つ日数
  alarm_retention_days: z.number().int().min(30).max(400).optional(),
}).refine((b) => b.operator_idle_min !== undefined || b.station_ip_allow !== undefined || b.alarm_retention_days !== undefined)

export async function PUT(req: NextRequest) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' }, g.userId)
  const allow = parsed.data.station_ip_allow?.filter((e) => e.length > 0)
  if (allow && !allow.every(isValidAllowEntry)) return NextResponse.json({ error: 'invalid_ip_entry' }, { status: 400 })
  const row: Record<string, unknown> = { tenant_id: g.tenantId, updated_at: new Date().toISOString() }
  if (parsed.data.operator_idle_min !== undefined) row.operator_idle_min = parsed.data.operator_idle_min
  if (allow !== undefined) row.station_ip_allow = allow
  if (parsed.data.alarm_retention_days !== undefined) row.alarm_retention_days = parsed.data.alarm_retention_days
  const { data, error } = await g.svc.from('guard_settings').upsert(row, { onConflict: 'tenant_id' }).select(COLS).single()
  if (error || !data) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/guard/settings') }, { status: 500 })
  await recordAudit(g.svc, { actorUserId: g.userId, action: 'guard.settings.update', targetType: 'guard_settings', targetId: g.tenantId, storeId: null,
    changes: { operator_idle_min: parsed.data.operator_idle_min, station_ip_allow: allow?.length, alarm_retention_days: parsed.data.alarm_retention_days } })
  return NextResponse.json({ settings: data })
}
