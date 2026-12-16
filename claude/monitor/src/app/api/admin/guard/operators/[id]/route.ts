/**
 * 警備システムの警備員（氏名の変更・止める・戻す）。テナントの管理者と運営（操作中テナント）だけ。
 * 社員番号は変えない（過去の記録の番号と食い違わせない）。消さずに止める — 過去の記録の名前を残すため。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { dbErrorCode } from '@/lib/api/db-error'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardAdmin } from '@/lib/guard/admin'

export const dynamic = 'force-dynamic'

const Body = z.object({
  name: z.string().trim().min(1).max(40).optional(),
  active: z.boolean().optional(),
}).refine((b) => b.name !== undefined || b.active !== undefined)

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' }, g.userId)
  const patch: Record<string, unknown> = {}
  if (parsed.data.name !== undefined) patch.name = parsed.data.name
  if (parsed.data.active !== undefined) {
    patch.active = parsed.data.active
    patch.disabled_at = parsed.data.active ? null : new Date().toISOString()
  }
  const { data, error } = await g.svc
    .from('guard_operators')
    .update(patch)
    .eq('id', id)
    .eq('tenant_id', g.tenantId)
    .select('id, employee_no, name, active, disabled_at, created_at')
  if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/guard/operators/[id]') }, { status: 500 })
  if (!data || data.length === 0) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  if (parsed.data.active === false) {
    // 止めた人の効き目は、その場で切る
    await g.svc.from('guard_operator_sessions')
      .update({ ended_at: new Date().toISOString(), end_reason: 'revoked' })
      .eq('operator_id', id).eq('tenant_id', g.tenantId).is('ended_at', null)
  }
  await recordAudit(g.svc, { actorUserId: g.userId, action: 'guard.operator.update', targetType: 'guard_operator', targetId: id, storeId: null, changes: { name: parsed.data.name, active: parsed.data.active } })
  return NextResponse.json({ operator: data[0] })
}
