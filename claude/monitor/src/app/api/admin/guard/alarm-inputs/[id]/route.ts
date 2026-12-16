/**
 * 警備システムの発報の入力（変更・削除）。テナントの管理者と運営（操作中テナント）だけ。
 * 消しても、これまでの映像の記録は残る（記録は入力の名前と種類の写しを持つ）。
 */
import { NextRequest, NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { dbErrorCode } from '@/lib/api/db-error'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardAdmin } from '@/lib/guard/admin'
import { normalizePtz } from '@/lib/guard/ptz'
import { checkInput, InputFields, INPUT_COLS, notifyGuardConfigChanged, siteCameras, type AlarmInputRow } from '@/lib/guard/alarm-inputs'

export const dynamic = 'force-dynamic'
const PATH = '/api/admin/guard/alarm-inputs/[id]'

async function load(g: { svc: SupabaseClient; tenantId: string }, id: string) {
  const { data } = await g.svc.from('guard_alarm_inputs').select(INPUT_COLS).eq('id', id).eq('tenant_id', g.tenantId).maybeSingle()
  return (data as unknown as AlarmInputRow | null) ?? null
}

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  if (!g.options.alarm) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const { id } = await ctx.params
  const parsed = InputFields.safeParse(await req.json().catch(() => null))
  if (!parsed.success || !z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_body' }, g.userId)
  const cur = await load(g, id)
  if (!cur) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  const [site, { data: all }] = await Promise.all([
    siteCameras(g.svc, cur.store_id),
    g.svc.from('guard_alarm_inputs').select(INPUT_COLS).eq('store_id', cur.store_id),
  ])
  const others = ((all ?? []) as unknown as AlarmInputRow[]).filter((r) => r.id !== id)
  const why = checkInput(parsed.data, site.cameras, others)
  if (why) return NextResponse.json({ error: why }, { status: why === 'source_taken' || why.startsWith('too_many') ? 409 : 400 })

  const { data, error } = await g.svc.from('guard_alarm_inputs')
    .update({ ...parsed.data, ptz: normalizePtz(parsed.data.ptz, parsed.data.camera_ids) ?? {}, updated_at: new Date().toISOString() })
    .eq('id', id).eq('tenant_id', g.tenantId)
    .select(INPUT_COLS).single()
  if (error?.code === '23505') return NextResponse.json({ error: 'source_taken' }, { status: 409 })
  if (error || !data) return NextResponse.json({ error: dbErrorCode(error, PATH) }, { status: 500 })
  await notifyGuardConfigChanged(g.svc, site.edgeIds)
  await recordAudit(g.svc, {
    actorUserId: g.userId, action: 'guard.alarm_input.update', targetType: 'guard_alarm_input', targetId: id, storeId: cur.store_id,
    changes: { name: parsed.data.name, source: parsed.data.source, source_key: parsed.data.source_key, enabled: parsed.data.enabled, cameras: parsed.data.camera_ids.length },
  })
  return NextResponse.json({ input: data })
}

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  if (!g.options.alarm) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_id' }, g.userId)
  const cur = await load(g, id)
  if (!cur) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  const { error } = await g.svc.from('guard_alarm_inputs').delete().eq('id', id).eq('tenant_id', g.tenantId)
  if (error) return NextResponse.json({ error: dbErrorCode(error, PATH) }, { status: 500 })
  const site = await siteCameras(g.svc, cur.store_id)
  await notifyGuardConfigChanged(g.svc, site.edgeIds)
  await recordAudit(g.svc, {
    actorUserId: g.userId, action: 'guard.alarm_input.delete', targetType: 'guard_alarm_input', targetId: id, storeId: cur.store_id,
    changes: { name: cur.name, source: cur.source, source_key: cur.source_key },
  })
  return NextResponse.json({ ok: true })
}
