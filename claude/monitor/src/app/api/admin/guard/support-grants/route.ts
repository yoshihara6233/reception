/**
 * 警備システムの静止画を、運営（当社）が見てよい時間の承認（一覧・発行）。実装計画 5-3。
 *
 * 警備システムの静止画は、警備会社が契約先から預かった映像。運営は、ふだんは見られない。
 * 不具合の調査などで見る必要があるときに、**警備会社のテナントの管理者が**、理由と時間（最長 24 時間）を
 * 決めて承認する。運営は、自分では承認できない（一覧は見られる）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { dbErrorCode } from '@/lib/api/db-error'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardAdmin } from '@/lib/guard/admin'

export const dynamic = 'force-dynamic'
const PATH = '/api/admin/guard/support-grants'
const COLS = 'id, reason, starts_at, ends_at, revoked_at, created_at'

export async function GET() {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  const { data, error } = await g.svc.from('guard_support_grants').select(COLS)
    .eq('tenant_id', g.tenantId).order('created_at', { ascending: false }).limit(20)
  if (error) return NextResponse.json({ error: dbErrorCode(error, PATH) }, { status: 500 })
  return NextResponse.json({ grants: data ?? [], can_grant: !g.isSuper, now: new Date().toISOString() }, { headers: { 'cache-control': 'no-store' } })
}

const Body = z.object({ reason: z.string().trim().min(1).max(200), hours: z.number().int().min(1).max(24) })

export async function POST(req: NextRequest) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  // 承認できるのは、警備会社のテナントの管理者だけ。運営が自分で自分を通すことはできない
  if (g.isSuper) return NextResponse.json({ error: 'tenant_admin_only' }, { status: 403 })
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' }, g.userId)
  const now = new Date()
  const { data, error } = await g.svc.from('guard_support_grants').insert({
    tenant_id: g.tenantId, granted_by: g.userId, reason: parsed.data.reason,
    starts_at: now.toISOString(), ends_at: new Date(now.getTime() + parsed.data.hours * 3_600_000).toISOString(),
  }).select(COLS).single()
  if (error || !data) return NextResponse.json({ error: dbErrorCode(error, PATH) }, { status: 500 })
  await recordAudit(g.svc, {
    actorUserId: g.userId, action: 'guard.support_grant.create', targetType: 'guard_support_grant',
    targetId: (data as unknown as { id: string }).id, storeId: null, changes: { hours: parsed.data.hours, reason: parsed.data.reason },
  })
  return NextResponse.json({ grant: data }, { status: 201 })
}
