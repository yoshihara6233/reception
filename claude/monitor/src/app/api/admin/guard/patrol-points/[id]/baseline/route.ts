/**
 * 警備ポイントの基本画像（登録・取り消し）。テナントの管理者と運営（操作中テナント）だけ。
 *
 * 基本画像 = ふだんの様子の 1 枚。管制の席の確認の画面で、撮った 1 枚と並べて見る。昼と夜を 1 枚ずつ持てる。
 * 巡回で撮れた 1 枚を選んで登録する（置き場の中で写す。画像を画面から上げる口は作らない —
 * 現場のカメラで撮ったものだけを基本にするため）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { dbErrorCode } from '@/lib/api/db-error'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardAdmin } from '@/lib/guard/admin'
import { GUARD_FRAMES_BUCKET } from '@/lib/guard/alarms'
import { baselinePath } from '@/lib/guard/patrols'

export const dynamic = 'force-dynamic'
const PATH = '/api/admin/guard/patrol-points/[id]/baseline'

const Body = z.object({ run_id: z.string().uuid(), period: z.enum(['day', 'night']) })

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  if (!g.options.patrol) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const { id } = await ctx.params
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success || !z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_body' }, g.userId)
  const { run_id, period } = parsed.data

  const [{ data: point }, { data: shot }, { data: run }, { data: old }] = await Promise.all([
    g.svc.from('guard_patrol_points').select('id, store_id, name').eq('id', id).eq('tenant_id', g.tenantId).maybeSingle(),
    g.svc.from('guard_patrol_shots').select('storage_path, status').eq('run_id', run_id).eq('point_id', id).eq('tenant_id', g.tenantId).maybeSingle(),
    g.svc.from('guard_patrol_runs').select('id, frames_purged_at').eq('id', run_id).eq('tenant_id', g.tenantId).maybeSingle(),
    g.svc.from('guard_patrol_baselines').select('storage_path').eq('point_id', id).eq('period', period).eq('tenant_id', g.tenantId).maybeSingle(),
  ])
  const p = point as { id: string; store_id: string; name: string } | null
  const s = shot as { storage_path: string; status: string } | null
  const r = run as { id: string; frames_purged_at: string | null } | null
  if (!p || !s || !r) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  if (s.status !== 'completed' || r.frames_purged_at) return NextResponse.json({ error: 'no_image' }, { status: 409 })

  const now = new Date()
  const to = baselinePath(g.tenantId, id, period, now)
  const { error: cErr } = await g.svc.storage.from(GUARD_FRAMES_BUCKET).copy(s.storage_path, to)
  if (cErr) return NextResponse.json({ error: 'copy_failed' }, { status: 500 })
  const { error } = await g.svc.from('guard_patrol_baselines').upsert({
    point_id: id, period, tenant_id: g.tenantId, storage_path: to, source_run_id: run_id,
    registered_by: g.userId, registered_at: now.toISOString(),
  }, { onConflict: 'point_id,period' })
  if (error) {
    await g.svc.storage.from(GUARD_FRAMES_BUCKET).remove([to]).catch(() => null)
    return NextResponse.json({ error: dbErrorCode(error, PATH) }, { status: 500 })
  }
  // 前の基本画像の置き場を消す（行は新しいほうを指している）
  const prev = (old as { storage_path: string } | null)?.storage_path
  if (prev && prev !== to) await g.svc.storage.from(GUARD_FRAMES_BUCKET).remove([prev]).catch(() => null)
  await recordAudit(g.svc, {
    actorUserId: g.userId, action: 'guard.patrol_point.baseline_set', targetType: 'guard_patrol_point', targetId: id, storeId: p.store_id,
    changes: { name: p.name, period, run_id },
  })
  return NextResponse.json({ ok: true, registered_at: now.toISOString() })
}

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  if (!g.options.patrol) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const { id } = await ctx.params
  const period = z.enum(['day', 'night']).safeParse(req.nextUrl.searchParams.get('period'))
  if (!period.success || !z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_query' }, g.userId)
  const { data: point } = await g.svc.from('guard_patrol_points').select('id, store_id, name').eq('id', id).eq('tenant_id', g.tenantId).maybeSingle()
  const p = point as { id: string; store_id: string; name: string } | null
  if (!p) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  const { data: old } = await g.svc.from('guard_patrol_baselines').delete()
    .eq('point_id', id).eq('period', period.data).eq('tenant_id', g.tenantId).select('storage_path')
  const paths = ((old ?? []) as Array<{ storage_path: string }>).map((b) => b.storage_path)
  if (paths.length > 0) {
    await g.svc.storage.from(GUARD_FRAMES_BUCKET).remove(paths).catch(() => null)
    await recordAudit(g.svc, {
      actorUserId: g.userId, action: 'guard.patrol_point.baseline_clear', targetType: 'guard_patrol_point', targetId: id, storeId: p.store_id,
      changes: { name: p.name, period: period.data },
    })
  }
  return NextResponse.json({ ok: true })
}
