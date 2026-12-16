import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { AdminShell } from '@/components/AdminShell'
import { PageHeader } from '@/components/admin/PageHeader'
import { createSupabaseServer, createSupabaseService } from '@/lib/supabase/server'
import { TenantForm } from '../tenant-form'
import { toFormStatus } from '@/lib/tenant/labels'
import { TenantDelete, type TenantDeleteCounts } from '../tenant-delete'
import { GUARD_TENANT_COLS } from '@/lib/admin/tenant-quota'
import { isMissingColumn } from '@/lib/api/db-error'

export default async function EditTenantPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supa = await createSupabaseServer()
  const { data: { user } } = await supa.auth.getUser()
  if (!user) redirect('/login')

  const { data: me } = await supa
    .from('admin_users').select('role').eq('auth_user_id', user.id).single()
  if (me?.role !== 'super_admin') notFound()

  const svc = createSupabaseService()
  interface TenantEditRow {
    id: string; name: string; status: string; slug: string | null
    opt_patrol: boolean | null; opt_alarm: boolean | null; opt_baggage: boolean | null
    max_stores: number | null; max_patrol: number | null; max_alarm: number | null; max_baggage: number | null
    report_day: number | null; feedback_enabled: boolean | null
    stores: { count: number }[] | null
    // 警備の映像の 2 つ。列が無い DB では undefined
    opt_guard_alarm?: boolean | null; opt_guard_patrol?: boolean | null
    max_guard_alarm?: number | null; max_guard_patrol?: number | null
  }
  const BASE = 'id, name, status, slug, opt_patrol, opt_alarm, opt_baggage, max_stores, max_patrol, max_alarm, max_baggage, report_day, feedback_enabled, stores(count)'
  let { data: tenant, error } = await svc
    .from('tenants')
    .select(`${BASE}, ${GUARD_TENANT_COLS}`)
    .eq('id', id)
    .single<TenantEditRow>()
  if (isMissingColumn(error)) {
    // 警備の映像の列の migration より先に配備された。古い列だけで読み直す（編集画面を 404 にしない）
    ;({ data: tenant, error } = await svc.from('tenants').select(BASE).eq('id', id).single<TenantEditRow>())
  }
  if (!tenant) notFound()

  const storeCount = tenant.stores?.[0]?.count ?? 0

  // 各オプションが ON の店舗数（クォータ表示用）。
  const countOn = async (col: 'opt_patrol' | 'opt_alarm' | 'opt_baggage' | 'opt_guard_alarm' | 'opt_guard_patrol') => {
    const { count } = await svc
      .from('stores')
      .select('id', { count: 'exact', head: true })
      .eq('tenant_id', id)
      .eq(col, true)
    return count ?? 0
  }
  const [patrolOn, alarmOn, baggageOn, guardAlarmOn, guardPatrolOn] = await Promise.all([
    countOn('opt_patrol'), countOn('opt_alarm'), countOn('opt_baggage'),
    countOn('opt_guard_alarm'), countOn('opt_guard_patrol'),
  ])

  // 削除の欄は、停止 (suspended) にして保存したテナントにだけ出す (2026-10-05 の利用者の指示)。
  // 普段の編集画面に「元に戻せない操作」を並べない。消える件数 (拠点 → エッジ → レコーダ →
  // カメラと辿る) も、出すときだけ数える
  // 件数は停止の確認の欄 (利用者・拠点・エッジ) でも使うので、いつも数える (2026-12-11)
  const suspended = tenant.status === 'suspended'
  const counts = await countForDelete(svc, id, storeCount)
  const deleteCounts = suspended ? counts : null

  return (
    <AdminShell pathname="/admin/tenants" section="admin">
      <PageHeader
        title={`テナント編集 — ${tenant.name}`}
        crumb={[
          { href: '/admin',         label: 'マスタ' },
          { href: '/admin/tenants', label: 'テナント' },
          { href: `/admin/tenants/${id}`, label: '編集' },
        ]}
      />
      <div className="max-w-2xl space-y-4 px-5 py-5">
        <div className="flex items-center gap-6 rounded-lg border border-slate-200 bg-white px-5 py-3 text-sm">
          <div>
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">拠点数</div>
            <div className="text-lg font-bold tabular-nums">{storeCount.toLocaleString()} 件</div>
          </div>
          <Link href="/admin/stores/new" className="text-blue-600 hover:underline">＋ 拠点を追加</Link>
        </div>

        <TenantForm
          mode="edit"
          id={id}
          initial={{
            name:        tenant.name,
            status:      toFormStatus(tenant.status as string),
            slug:        tenant.slug,
            opt_patrol:  !!tenant.opt_patrol,
            opt_alarm:   !!tenant.opt_alarm,
            opt_baggage: !!tenant.opt_baggage,
            opt_guard_alarm:  tenant.opt_guard_alarm === true,
            opt_guard_patrol: tenant.opt_guard_patrol === true,
            max_stores:  (tenant.max_stores  ?? null) as number | null,
            max_patrol:  (tenant.max_patrol  ?? null) as number | null,
            max_alarm:   (tenant.max_alarm   ?? null) as number | null,
            max_baggage: (tenant.max_baggage ?? null) as number | null,
            max_guard_alarm:  tenant.max_guard_alarm ?? null,
            max_guard_patrol: tenant.max_guard_patrol ?? null,
            report_day:  (tenant.report_day  ?? null) as number | null,
            feedback_enabled: tenant.feedback_enabled !== false,
          }}
          usage={{ stores: storeCount, patrol: patrolOn, alarm: alarmOn, baggage: baggageOn, guard_alarm: guardAlarmOn, guard_patrol: guardPatrolOn }}
          impact={{ users: counts.users, stores: counts.stores, edges: counts.edges }}
        />

        {deleteCounts && (
          <TenantDelete
            id={id}
            name={tenant.name}
            counts={deleteCounts}
          />
        )}
      </div>
    </AdminShell>
  )
}

async function countForDelete(
  svc: ReturnType<typeof createSupabaseService>,
  tenantId: string,
  stores: number,
): Promise<TenantDeleteCounts> {
  const { count: users } = await svc
    .from('admin_users').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId)
  const { data: storeRows } = await svc.from('stores').select('id').eq('tenant_id', tenantId)
  const storeIds = (storeRows ?? []).map((s) => (s as { id: string }).id)
  let edges = 0
  let cameras = 0
  if (storeIds.length > 0) {
    const { data: edgeRows } = await svc.from('edge_devices').select('id').in('store_id', storeIds)
    const edgeIds = (edgeRows ?? []).map((e) => (e as { id: string }).id)
    edges = edgeIds.length
    if (edgeIds.length > 0) {
      const { data: recRows } = await svc.from('recorders').select('id').in('edge_id', edgeIds)
      const recIds = (recRows ?? []).map((r) => (r as { id: string }).id)
      if (recIds.length > 0) {
        const { count } = await svc
          .from('recorder_cameras').select('id', { count: 'exact', head: true }).in('recorder_id', recIds)
        cameras = count ?? 0
      }
    }
  }
  return { stores, users: users ?? 0, edges, cameras }
}
