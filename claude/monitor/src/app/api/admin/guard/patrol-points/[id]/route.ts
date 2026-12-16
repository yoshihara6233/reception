/**
 * 警備システムの警備ポイント（変更・削除）。テナントの管理者と運営（操作中テナント）だけ。
 * 消しても、これまでの巡回の記録は残る（記録はポイントの名前と項目の写しを持つ）。基本画像は一緒に消す。
 */
import { NextRequest, NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { dbErrorCode } from '@/lib/api/db-error'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardAdmin } from '@/lib/guard/admin'
import { siteCameras } from '@/lib/guard/alarm-inputs'
import { GUARD_FRAMES_BUCKET } from '@/lib/guard/alarms'
import { normalizeChecks, POINT_COLS, type PointRow } from '@/lib/guard/patrols'
import { PointFields } from '@/lib/guard/patrol-admin'

export const dynamic = 'force-dynamic'
const PATH = '/api/admin/guard/patrol-points/[id]'

async function load(g: { svc: SupabaseClient; tenantId: string }, id: string) {
  const { data } = await g.svc.from('guard_patrol_points').select(POINT_COLS).eq('id', id).eq('tenant_id', g.tenantId).maybeSingle()
  return (data as unknown as PointRow | null) ?? null
}

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  if (!g.options.patrol) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const { id } = await ctx.params
  const parsed = PointFields.safeParse(await req.json().catch(() => null))
  if (!parsed.success || !z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_body' }, g.userId)
  const f = parsed.data
  const checks = normalizeChecks(f.checks)
  if (!checks) return invalidInput(req, { error: 'invalid_body' }, g.userId)
  const cur = await load(g, id)
  if (!cur) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  const site = await siteCameras(g.svc, cur.store_id)
  if (!site.cameras.some((c) => c.id === f.camera_id)) return NextResponse.json({ error: 'unknown_camera' }, { status: 400 })

  const { data, error } = await g.svc.from('guard_patrol_points')
    .update({ ...f, ptz_preset: f.ptz_preset || null, checks, updated_at: new Date().toISOString() })
    .eq('id', id).eq('tenant_id', g.tenantId)
    .select(POINT_COLS).single()
  if (error || !data) return NextResponse.json({ error: dbErrorCode(error, PATH) }, { status: 500 })
  await recordAudit(g.svc, {
    actorUserId: g.userId, action: 'guard.patrol_point.update', targetType: 'guard_patrol_point', targetId: id, storeId: cur.store_id,
    changes: { name: f.name, ptz: !!f.ptz_preset, checks: checks.length, enabled: f.enabled },
  })
  return NextResponse.json({ point: data })
}

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  if (!g.options.patrol) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_id' }, g.userId)
  const cur = await load(g, id)
  if (!cur) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  // 基本画像の置き場を先に消す（行はポイントと一緒に消える）。消せなくても、ポイントの削除は進める
  const { data: bases } = await g.svc.from('guard_patrol_baselines').select('storage_path').eq('point_id', id).eq('tenant_id', g.tenantId)
  const paths = ((bases ?? []) as Array<{ storage_path: string }>).map((b) => b.storage_path)
  if (paths.length > 0) await g.svc.storage.from(GUARD_FRAMES_BUCKET).remove(paths).catch(() => null)
  const { error } = await g.svc.from('guard_patrol_points').delete().eq('id', id).eq('tenant_id', g.tenantId)
  if (error) return NextResponse.json({ error: dbErrorCode(error, PATH) }, { status: 500 })
  await recordAudit(g.svc, {
    actorUserId: g.userId, action: 'guard.patrol_point.delete', targetType: 'guard_patrol_point', targetId: id, storeId: cur.store_id,
    changes: { name: cur.name },
  })
  return NextResponse.json({ ok: true })
}
