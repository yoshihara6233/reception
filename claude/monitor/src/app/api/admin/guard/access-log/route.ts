/**
 * 警備システムの閲覧の記録（だれが・いつ・何を見たか・確認したか・書き出したか）。実装計画 5-1。
 * テナントの管理者と運営（操作中テナント）だけ。返すのは文字の記録だけで、映像は含まない。
 *
 * 席での操作は警備員の氏名と席、管理者の画面からの操作は利用者の表示名で出す。
 * 運営が見た行には、警備会社の承認のもとで見たことが分かる印を付ける。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { dbErrorCode } from '@/lib/api/db-error'
import { requireGuardAdmin } from '@/lib/guard/admin'

export const dynamic = 'force-dynamic'
const PAGE = 200

const ACCESS_ACTIONS = [
  'alarm_view', 'alarm_check', 'alarm_close', 'alarm_live', 'alarm_playback', 'alarm_ptz', 'alarm_export',
  'patrol_view', 'patrol_check', 'patrol_close', 'patrol_export',
] as const

const Query = z.object({
  store_id: z.string().uuid().optional(),
  action: z.enum(ACCESS_ACTIONS).optional(),
  operator_id: z.string().uuid().optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  before: z.string().datetime({ offset: true }).optional(),
})

interface Row {
  id: number; store_id: string | null; station_id: string | null; operator_id: string | null; actor_user_id: string | null
  action: string; view_id: string | null; run_id: string | null; camera_id: string | null; detail: string | null
  support_grant_id: string | null; accessed_at: string
}

export async function GET(req: NextRequest) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  const parsed = Query.safeParse(Object.fromEntries([...req.nextUrl.searchParams.entries()].filter(([, v]) => v !== '')))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_query' }, g.userId)
  const f = parsed.data

  let q = g.svc.from('guard_access_log')
    .select('id, store_id, station_id, operator_id, actor_user_id, action, view_id, run_id, camera_id, detail, support_grant_id, accessed_at')
    .eq('tenant_id', g.tenantId).order('accessed_at', { ascending: false }).limit(PAGE + 1)
  if (f.store_id) q = q.eq('store_id', f.store_id)
  if (f.action) q = q.eq('action', f.action)
  if (f.operator_id) q = q.eq('operator_id', f.operator_id)
  if (f.from) q = q.gte('accessed_at', f.from)
  if (f.to) q = q.lte('accessed_at', f.to)
  if (f.before) q = q.lt('accessed_at', f.before)
  const { data, error } = await q
  if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/guard/access-log') }, { status: 500 })
  const rows = (data ?? []) as unknown as Row[]
  const page = rows.slice(0, PAGE)

  const ids = <K extends keyof Row>(k: K) => [...new Set(page.map((r) => r[k]).filter((x): x is NonNullable<Row[K]> => !!x))] as string[]
  const none = Promise.resolve({ data: [] as unknown[] })
  const [stores, stations, ops, users, views, cams, allStores, allOps] = await Promise.all([
    ids('store_id').length ? g.svc.from('stores').select('id, name').in('id', ids('store_id')) : none,
    ids('station_id').length ? g.svc.from('guard_stations').select('id, name').in('id', ids('station_id')).eq('tenant_id', g.tenantId) : none,
    ids('operator_id').length ? g.svc.from('guard_operators').select('id, name, employee_no').in('id', ids('operator_id')).eq('tenant_id', g.tenantId) : none,
    ids('actor_user_id').length ? g.svc.from('admin_users').select('auth_user_id, display_name, email, role').in('auth_user_id', ids('actor_user_id')) : none,
    ids('view_id').length ? g.svc.from('guard_alarm_views').select('id, input_name, occurred_at').in('id', ids('view_id')).eq('tenant_id', g.tenantId) : none,
    ids('camera_id').length ? g.svc.from('recorder_cameras').select('id, name').in('id', ids('camera_id')) : none,
    g.svc.from('stores').select('id, name').eq('tenant_id', g.tenantId).or('opt_guard_alarm.eq.true,opt_guard_patrol.eq.true').order('name'),
    g.svc.from('guard_operators').select('id, name, employee_no').eq('tenant_id', g.tenantId).order('employee_no').limit(500),
  ])
  const map = <T extends { id: string }>(d: unknown) => new Map(((d ?? []) as T[]).map((x) => [x.id, x]))
  const sName = map<{ id: string; name: string }>(stores.data)
  const stName = map<{ id: string; name: string }>(stations.data)
  const oName = map<{ id: string; name: string; employee_no: string }>(ops.data)
  const vName = map<{ id: string; input_name: string; occurred_at: string }>(views.data)
  const cName = map<{ id: string; name: string | null }>(cams.data)
  const uName = new Map(((users.data ?? []) as Array<{ auth_user_id: string; display_name: string | null; email: string | null; role: string | null }>).map((u) => [u.auth_user_id, u]))

  return NextResponse.json({
    stores: allStores.data ?? [],
    operators: allOps.data ?? [],
    rows: page.map((r) => {
      const op = r.operator_id ? oName.get(r.operator_id) : null
      const u = r.actor_user_id ? uName.get(r.actor_user_id) : null
      const v = r.view_id ? vName.get(r.view_id) : null
      return {
        id: r.id, accessed_at: r.accessed_at, action: r.action,
        store_name: r.store_id ? (sName.get(r.store_id)?.name ?? '') : '',
        station_name: r.station_id ? (stName.get(r.station_id)?.name ?? '') : null,
        // だれが: 席では警備員、管理者の画面では利用者。運営は名前を出さず「運営」とする
        who: op ? `${op.name}（${op.employee_no}）` : u ? (u.role === 'super_admin' ? '運営（当社）' : (u.display_name || (u.email ?? '').split('@')[0] || '管理者')) : '',
        who_kind: op ? 'operator' : u?.role === 'super_admin' ? 'support' : 'admin',
        target: v ? `発報 ${v.input_name}` : r.run_id ? '巡回' : '',
        target_at: v?.occurred_at ?? null,
        camera_name: r.camera_id ? (cName.get(r.camera_id)?.name ?? '') : null,
        detail: r.detail, by_support_grant: r.support_grant_id !== null,
      }
    }),
    next_before: rows.length > PAGE ? page[page.length - 1].accessed_at : null,
  }, { headers: { 'cache-control': 'no-store' } })
}
