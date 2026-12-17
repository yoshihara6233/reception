/**
 * 警備システムの発報の映像の記録（過去の一覧）。テナントの管理者と運営（操作中テナント）だけ。
 *
 * 返すのは記録（いつ・どの施設のどの入力・だれが確認・結果）だけで、静止画は返さない。
 * 静止画を含むものは、確認票（PDF）として書き出し、書き出したことを記録する。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { dbErrorCode } from '@/lib/api/db-error'
import { requireGuardAdmin } from '@/lib/guard/admin'

export const dynamic = 'force-dynamic'
const PAGE = 100

const Query = z.object({
  store_id: z.string().uuid().optional(),
  status: z.enum(['unchecked', 'checking', 'closed']).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  before: z.string().datetime({ offset: true }).optional(),
})

interface Row {
  id: string; store_id: string; input_name: string; kind: string; occurred_at: string; received_at: string; late: boolean
  status: string; checking_by: string | null; closed_by: string | null; closed_at: string | null; result: string | null
  note: string | null; frames_purged_at: string | null; is_test: boolean | null
}

export async function GET(req: NextRequest) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  if (!g.options.alarm) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const sp = req.nextUrl.searchParams
  const parsed = Query.safeParse(Object.fromEntries([...sp.entries()].filter(([, v]) => v !== '')))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_query' }, g.userId)
  const f = parsed.data

  let q = g.svc
    .from('guard_alarm_views')
    .select('id, store_id, input_name, kind, occurred_at, received_at, late, status, checking_by, closed_by, closed_at, result, note, frames_purged_at, is_test')
    .eq('tenant_id', g.tenantId)
    .order('occurred_at', { ascending: false })
    .limit(PAGE + 1)
  if (f.store_id) q = q.eq('store_id', f.store_id)
  if (f.status) q = q.eq('status', f.status)
  if (f.from) q = q.gte('occurred_at', f.from)
  if (f.to) q = q.lte('occurred_at', f.to)
  if (f.before) q = q.lt('occurred_at', f.before)
  const { data, error } = await q
  if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/guard/alarm-views') }, { status: 500 })
  const rows = (data ?? []) as unknown as Row[]
  const page = rows.slice(0, PAGE)

  const storeIds = [...new Set(page.map((r) => r.store_id))]
  const opIds = [...new Set(page.flatMap((r) => [r.checking_by, r.closed_by]).filter((x): x is string => !!x))]
  const [stores, ops, allStores] = await Promise.all([
    storeIds.length ? g.svc.from('stores').select('id, name').in('id', storeIds) : Promise.resolve({ data: [] }),
    opIds.length ? g.svc.from('guard_operators').select('id, name').in('id', opIds).eq('tenant_id', g.tenantId) : Promise.resolve({ data: [] }),
    g.svc.from('stores').select('id, name').eq('tenant_id', g.tenantId).eq('opt_guard_alarm', true).order('name'),
  ])
  const sName = new Map(((stores.data ?? []) as Array<{ id: string; name: string }>).map((s) => [s.id, s.name]))
  const oName = new Map(((ops.data ?? []) as Array<{ id: string; name: string }>).map((o) => [o.id, o.name]))
  return NextResponse.json({
    stores: allStores.data ?? [],
    views: page.map((r) => ({
      id: r.id, store_name: sName.get(r.store_id) ?? '', input_name: r.input_name, kind: r.kind,
      occurred_at: r.occurred_at, received_at: r.received_at, late: r.late, status: r.status,
      checking_by_name: r.checking_by ? (oName.get(r.checking_by) ?? null) : null,
      closed_by_name: r.closed_by ? (oName.get(r.closed_by) ?? null) : null,
      closed_at: r.closed_at, result: r.result, note: r.note, frames_purged: r.frames_purged_at !== null, is_test: r.is_test === true,
    })),
    next_before: rows.length > PAGE ? page[page.length - 1].occurred_at : null,
  }, { headers: { 'cache-control': 'no-store' } })
}
