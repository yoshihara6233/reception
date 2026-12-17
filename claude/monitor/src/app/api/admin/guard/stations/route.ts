/**
 * 警備システムの管制の席（一覧・登録）。テナントの管理者と運営（操作中テナント）だけ。
 *
 * 登録すると 1 回かぎりの登録コードを返す（15 分・表に出すのはこの応答だけ）。
 * 席の端末でコードを入れると、その端末に席の鍵が置かれる（/api/guard/station/enroll）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { dbErrorCode } from '@/lib/api/db-error'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardAdmin } from '@/lib/guard/admin'
import { ENROLL_CODE_TTL_SEC, newEnrollCode } from '@/lib/guard/station'

export const dynamic = 'force-dynamic'

const STATION_COLS = 'id, name, store_ids, enroll_expires_at, enrolled_at, armed_at, last_seen_at, user_agent, created_at'
/** 1 テナントの席の上限（登録の誤りで増えすぎないように）。 */
const MAX_STATIONS = 50

export async function GET() {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  const { data, error } = await g.svc.from('guard_stations').select(STATION_COLS).eq('tenant_id', g.tenantId).order('name')
  if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/guard/stations') }, { status: 500 })
  return NextResponse.json({ stations: data ?? [] })
}

const Body = z.object({
  name: z.string().trim().min(1).max(40),
  store_ids: z.array(z.string().uuid()).max(2000).nullable().optional(),
})

export async function POST(req: NextRequest) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  // 席の登録コードは、警備会社のテナントの管理者だけが出せる。運営が自分で席を作って、
  // 管制の画面から静止画や映像を見ること（当社の例外の閲覧の抜け道）を防ぐ
  if (g.isSuper) return NextResponse.json({ error: 'tenant_admin_only' }, { status: 403 })
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' }, g.userId)

  const storeIds = parsed.data.store_ids ?? null
  if (storeIds && storeIds.length > 0) {
    // 受け持つ施設は、このテナントのものだけ
    const { count } = await g.svc.from('stores').select('id', { count: 'exact', head: true }).eq('tenant_id', g.tenantId).in('id', storeIds)
    if ((count ?? 0) !== new Set(storeIds).size) return NextResponse.json({ error: 'store_not_in_tenant' }, { status: 400 })
  }
  const { count: have } = await g.svc.from('guard_stations').select('id', { count: 'exact', head: true }).eq('tenant_id', g.tenantId)
  if ((have ?? 0) >= MAX_STATIONS) return NextResponse.json({ error: 'too_many_stations' }, { status: 409 })

  const { code, hash } = newEnrollCode()
  const expires = new Date(Date.now() + ENROLL_CODE_TTL_SEC * 1000).toISOString()
  const { data, error } = await g.svc
    .from('guard_stations')
    .insert({ tenant_id: g.tenantId, name: parsed.data.name, store_ids: storeIds, enroll_code_hash: hash, enroll_expires_at: expires })
    .select(STATION_COLS)
    .single()
  if (error?.code === '23505') return NextResponse.json({ error: 'name_taken' }, { status: 409 })
  if (error || !data) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/guard/stations') }, { status: 500 })

  await recordAudit(g.svc, { actorUserId: g.userId, action: 'guard.station.create', targetType: 'guard_station', targetId: (data as { id: string }).id, storeId: null, changes: { name: parsed.data.name, tenant_id: g.tenantId } })
  return NextResponse.json({ station: data, enroll_code: code, enroll_expires_at: expires }, { status: 201 })
}
