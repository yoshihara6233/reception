/**
 * 警備システムの管制の席（名前と受け持ちの変更・登録コードの出し直し・止める・消す）。
 * テナントの管理者と運営（操作中テナント）だけ。ほかのテナントの席は 404。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { dbErrorCode } from '@/lib/api/db-error'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardAdmin } from '@/lib/guard/admin'
import { ENROLL_CODE_TTL_SEC, newEnrollCode } from '@/lib/guard/station'

export const dynamic = 'force-dynamic'

const Body = z.object({
  name: z.string().trim().min(1).max(40).optional(),
  store_ids: z.array(z.string().uuid()).max(2000).nullable().optional(),
  /** reissue = 登録コードを出し直す（いまの席の鍵は止まる）。revoke = 席の鍵を止める */
  action: z.enum(['reissue', 'revoke']).optional(),
})

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' }, g.userId)
  const b = parsed.data

  const patch: Record<string, unknown> = {}
  if (b.name !== undefined) patch.name = b.name
  if (b.store_ids !== undefined) {
    const ids = b.store_ids
    if (ids && ids.length > 0) {
      const { count } = await g.svc.from('stores').select('id', { count: 'exact', head: true }).eq('tenant_id', g.tenantId).in('id', ids)
      if ((count ?? 0) !== new Set(ids).size) return NextResponse.json({ error: 'store_not_in_tenant' }, { status: 400 })
    }
    patch.store_ids = ids
  }
  let code: string | null = null
  let expires: string | null = null
  // 登録コードの出し直しも、テナントの管理者だけ（止めるのは、運営にもできる = 閉じる側の操作）
  if (b.action === 'reissue' && g.isSuper) return NextResponse.json({ error: 'tenant_admin_only' }, { status: 403 })
  if (b.action === 'reissue' || b.action === 'revoke') {
    // 鍵を止める。席で効いていた社員番号も、次の問い合わせで席の鍵が通らなくなり使えなくなる
    patch.key_hash = null
    patch.armed_at = null
    patch.enrolled_at = null
    patch.enroll_code_hash = null
    patch.enroll_expires_at = null
    if (b.action === 'reissue') {
      const c = newEnrollCode()
      code = c.code
      expires = new Date(Date.now() + ENROLL_CODE_TTL_SEC * 1000).toISOString()
      patch.enroll_code_hash = c.hash
      patch.enroll_expires_at = expires
    }
  }
  if (Object.keys(patch).length === 0) return NextResponse.json({ error: 'nothing_to_change' }, { status: 400 })

  const { data, error } = await g.svc
    .from('guard_stations')
    .update(patch)
    .eq('id', id)
    .eq('tenant_id', g.tenantId)
    .select('id, name, store_ids, enroll_expires_at, enrolled_at, armed_at, last_seen_at')
  if (error?.code === '23505') return NextResponse.json({ error: 'name_taken' }, { status: 409 })
  if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/guard/stations/[id]') }, { status: 500 })
  if (!data || data.length === 0) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  if (b.action) {
    // 席を止めたら、効いていた社員番号の記録も閉じる
    await g.svc.from('guard_operator_sessions')
      .update({ ended_at: new Date().toISOString(), end_reason: 'revoked' })
      .eq('station_id', id).is('ended_at', null)
  }
  await recordAudit(g.svc, { actorUserId: g.userId, action: `guard.station.${b.action ?? 'update'}`, targetType: 'guard_station', targetId: id, storeId: null,
    changes: { name: b.name, store_ids: b.store_ids === undefined ? undefined : (b.store_ids?.length ?? null) } })
  return NextResponse.json({ station: data[0], ...(code ? { enroll_code: code, enroll_expires_at: expires } : {}) })
}

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  // 社員番号の入力の記録が残っている席は消さない（だれが確認したかの根拠が消えるため）。止めるだけにする
  const { count } = await g.svc.from('guard_operator_sessions').select('id', { count: 'exact', head: true }).eq('station_id', id).eq('tenant_id', g.tenantId)
  if ((count ?? 0) > 0) return NextResponse.json({ error: 'station_has_records' }, { status: 409 })
  const { data, error } = await g.svc.from('guard_stations').delete().eq('id', id).eq('tenant_id', g.tenantId).select('id')
  if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/guard/stations/[id]') }, { status: 500 })
  if (!data || data.length === 0) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  await recordAudit(g.svc, { actorUserId: g.userId, action: 'guard.station.delete', targetType: 'guard_station', targetId: id, storeId: null })
  return new NextResponse(null, { status: 204 })
}
