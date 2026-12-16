/**
 * PUT /api/admin/guard/patrol-points/{id}/region — 警備ポイントの「見る場所の枠」を決める・外す。
 *
 * 枠は、絵の左上を (0, 0)・右下を (1, 1) とした割合の四角。確認の画面と巡回レポートで、
 * 今回の 1 枚と基本画像に重ねて出す。次の巡回から、撮った 1 枚の記録にも写しが残る。
 * テナントの管理者と運営（操作中テナント）だけ。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { dbErrorCode } from '@/lib/api/db-error'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardAdmin } from '@/lib/guard/admin'
import { normalizeRegion } from '@/lib/guard/patrols'

export const dynamic = 'force-dynamic'

const Body = z.object({
  region: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).nullable(),
  // いま開いている巡回の 1 枚にも、同じ枠を写す（描いた枠を、その場で見られるようにする）
  run_id: z.string().uuid().optional(),
})

export async function PUT(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  if (!g.options.patrol) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const { id } = await ctx.params
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success || !z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_body' }, g.userId)
  const region = parsed.data.region === null ? null : normalizeRegion(parsed.data.region)
  if (parsed.data.region !== null && !region) return invalidInput(req, { error: 'invalid_region' }, g.userId)

  const { data, error } = await g.svc.from('guard_patrol_points')
    .update({ region, updated_at: new Date().toISOString() })
    .eq('id', id).eq('tenant_id', g.tenantId).select('id, store_id, name')
  if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/guard/patrol-points/[id]/region') }, { status: 500 })
  const p = ((data ?? []) as Array<{ id: string; store_id: string; name: string }>)[0]
  if (!p) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  if (parsed.data.run_id) {
    await g.svc.from('guard_patrol_shots').update({ region })
      .eq('run_id', parsed.data.run_id).eq('point_id', id).eq('tenant_id', g.tenantId)
  }
  await recordAudit(g.svc, {
    actorUserId: g.userId, action: region ? 'guard.patrol_point.region_set' : 'guard.patrol_point.region_clear',
    targetType: 'guard_patrol_point', targetId: id, storeId: p.store_id, changes: { name: p.name },
  })
  return NextResponse.json({ ok: true, region })
}
