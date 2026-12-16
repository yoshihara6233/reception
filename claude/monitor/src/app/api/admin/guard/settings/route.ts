/**
 * 警備システムの設定（社員番号の効き目の時間・席を使える接続元）。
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

const DEFAULTS = { operator_idle_min: 10, station_ip_allow: [] as string[] }

export async function GET() {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  const { data, error } = await g.svc.from('guard_settings').select('operator_idle_min, station_ip_allow').eq('tenant_id', g.tenantId).maybeSingle()
  if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/guard/settings') }, { status: 500 })
  return NextResponse.json({ settings: data ?? DEFAULTS, options: g.options })
}

const Body = z.object({
  operator_idle_min: z.number().int().min(1).max(120).optional(),
  station_ip_allow: z.array(z.string().trim().max(45)).max(20).optional(),
}).refine((b) => b.operator_idle_min !== undefined || b.station_ip_allow !== undefined)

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
  const { data, error } = await g.svc.from('guard_settings').upsert(row, { onConflict: 'tenant_id' }).select('operator_idle_min, station_ip_allow').single()
  if (error || !data) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/guard/settings') }, { status: 500 })
  await recordAudit(g.svc, { actorUserId: g.userId, action: 'guard.settings.update', targetType: 'guard_settings', targetId: g.tenantId, storeId: null,
    changes: { operator_idle_min: parsed.data.operator_idle_min, station_ip_allow: allow?.length } })
  return NextResponse.json({ settings: data })
}
