/**
 * 運営の閲覧の承認を取り消す。警備会社のテナントの管理者だけ。取り消すと、その場で運営は見られなくなる。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { dbErrorCode } from '@/lib/api/db-error'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardAdmin } from '@/lib/guard/admin'

export const dynamic = 'force-dynamic'

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  if (g.isSuper) return NextResponse.json({ error: 'tenant_admin_only' }, { status: 403 })
  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_id' }, g.userId)
  const { data, error } = await g.svc.from('guard_support_grants')
    .update({ revoked_at: new Date().toISOString(), revoked_by: g.userId })
    .eq('id', id).eq('tenant_id', g.tenantId).is('revoked_at', null).select('id')
  if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/guard/support-grants/[id]') }, { status: 500 })
  if (!data || data.length === 0) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  await recordAudit(g.svc, { actorUserId: g.userId, action: 'guard.support_grant.revoke', targetType: 'guard_support_grant', targetId: id, storeId: null })
  return NextResponse.json({ ok: true })
}
