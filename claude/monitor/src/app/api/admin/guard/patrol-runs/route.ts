/**
 * 警備システムの巡回の記録（過去の一覧）と、「今すぐ巡回」。テナントの管理者と運営（操作中テナント）だけ。
 *
 * 一覧が返すのは記録（いつ・どの施設・だれが確認・結果）だけで、静止画は返さない。
 * 静止画は 1 件ずつの受け口（[id]）で返し、開いたことを記録する。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { dbErrorCode } from '@/lib/api/db-error'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardAdmin } from '@/lib/guard/admin'
import { guardPatrolSite, startPatrolRun } from '@/lib/guard/patrols'
import { patrolStores } from '@/lib/guard/patrol-admin'

export const dynamic = 'force-dynamic'
const PATH = '/api/admin/guard/patrol-runs'
const PAGE = 100

const Query = z.object({
  store_id: z.string().uuid().optional(),
  status: z.enum(['capturing', 'waiting', 'checking', 'closed', 'failed']).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  before: z.string().datetime({ offset: true }).optional(),
})

interface Row {
  id: string; store_id: string; trigger: string; scheduled_for: string | null; status: string; shots_expected: number
  captured_at: string | null; checking_by: string | null; closed_by: string | null; closed_at: string | null
  result: string | null; note: string | null; frames_purged_at: string | null; created_at: string
}

export async function GET(req: NextRequest) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  if (!g.options.patrol) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const parsed = Query.safeParse(Object.fromEntries([...req.nextUrl.searchParams.entries()].filter(([, v]) => v !== '')))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_query' }, g.userId)
  const f = parsed.data

  let q = g.svc
    .from('guard_patrol_runs')
    .select('id, store_id, trigger, scheduled_for, status, shots_expected, captured_at, checking_by, closed_by, closed_at, result, note, frames_purged_at, created_at')
    .eq('tenant_id', g.tenantId)
    .order('created_at', { ascending: false })
    .limit(PAGE + 1)
  if (f.store_id) q = q.eq('store_id', f.store_id)
  if (f.status) q = q.eq('status', f.status)
  if (f.from) q = q.gte('created_at', f.from)
  if (f.to) q = q.lte('created_at', f.to)
  if (f.before) q = q.lt('created_at', f.before)
  const { data, error } = await q
  if (error) return NextResponse.json({ error: dbErrorCode(error, PATH) }, { status: 500 })
  const rows = (data ?? []) as unknown as Row[]
  const page = rows.slice(0, PAGE)

  const storeIds = [...new Set(page.map((r) => r.store_id))]
  const opIds = [...new Set(page.flatMap((r) => [r.checking_by, r.closed_by]).filter((x): x is string => !!x))]
  const [stores, ops, allStores] = await Promise.all([
    storeIds.length ? g.svc.from('stores').select('id, name').in('id', storeIds) : Promise.resolve({ data: [] }),
    opIds.length ? g.svc.from('guard_operators').select('id, name').in('id', opIds).eq('tenant_id', g.tenantId) : Promise.resolve({ data: [] }),
    patrolStores(g.svc, g.tenantId),
  ])
  const sName = new Map(((stores.data ?? []) as Array<{ id: string; name: string }>).map((s) => [s.id, s.name]))
  const oName = new Map(((ops.data ?? []) as Array<{ id: string; name: string }>).map((o) => [o.id, o.name]))
  return NextResponse.json({
    stores: allStores,
    runs: page.map((r) => ({
      id: r.id, store_name: sName.get(r.store_id) ?? '', trigger: r.trigger, scheduled_for: r.scheduled_for, status: r.status,
      shots: r.shots_expected, created_at: r.created_at, captured_at: r.captured_at,
      checking_by_name: r.checking_by ? (oName.get(r.checking_by) ?? null) : null,
      closed_by_name: r.closed_by ? (oName.get(r.closed_by) ?? null) : null,
      closed_at: r.closed_at, result: r.result, note: r.note, frames_purged: r.frames_purged_at !== null,
    })),
    next_before: rows.length > PAGE ? page[page.length - 1].created_at : null,
  }, { headers: { 'cache-control': 'no-store' } })
}

const Body = z.object({ store_id: z.string().uuid() })

/** 今すぐ巡回。施設の G・VMS へ撮影の指示を出す（届くまで最長 10 秒ほど）。 */
export async function POST(req: NextRequest) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  if (!g.options.patrol) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' }, g.userId)
  const site = await guardPatrolSite(g.svc, parsed.data.store_id)
  // ほかのテナントの施設・オプションの開いていない施設は、無いものとして答える
  if (!site || site.tenantId !== g.tenantId) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  const r = await startPatrolRun(g.svc, site, { trigger: 'manual', startedBy: g.userId })
  if ('error' in r) return NextResponse.json({ error: r.error }, { status: r.error === 'db_error' ? 500 : 409 })
  await recordAudit(g.svc, {
    actorUserId: g.userId, action: 'guard.patrol_run.start', targetType: 'guard_patrol_run', targetId: r.runId, storeId: site.storeId,
    changes: { shots: r.shots },
  })
  return NextResponse.json({ run_id: r.runId, shots: r.shots }, { status: 201 })
}
