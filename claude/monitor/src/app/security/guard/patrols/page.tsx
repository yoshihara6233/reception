/**
 * /security/guard/patrols — 巡回の記録（過去の一覧・ポイントごとの静止画と所見・基本画像の登録）。
 *
 * テナントの管理者と運営（操作中テナント）だけ。「遠隔の巡回」のオプションが開いているテナントだけ。
 * 静止画を開くと、だれがいつ開いたかが記録される。
 */
import { AdminShell } from '@/components/AdminShell'
import { PageHeader } from '@/components/admin/PageHeader'
import { TenantGate } from '@/components/TenantGate'
import { createSupabaseService } from '@/lib/supabase/server'
import { resolveAdminContext } from '@/lib/tenant/acting'
import { isTenantAdminOrSuper } from '@/lib/auth/role-menu'
import { getGuardOptions } from '@/lib/guard/options'
import { PatrolRecordsClient } from './PatrolRecordsClient'

export const dynamic = 'force-dynamic'
const PATH = '/security/guard/patrols'

export default async function GuardPatrolRecordsPage() {
  const ctx = await resolveAdminContext()
  const shell = (body: React.ReactNode) => (
    <AdminShell pathname={PATH} section="guard">
      <PageHeader title="巡回の記録" crumb={[{ href: '/security/guard', label: '警備' }, { href: PATH, label: '巡回の記録' }]} />
      <div className="space-y-4 px-5 py-4">{body}</div>
    </AdminShell>
  )
  const note = (text: string) => (
    <p className="rounded-md border border-ge-line bg-white px-4 py-3 text-sm text-ge-ink-3 dark:border-gedline dark:bg-gedbg2 dark:text-gedink2">{text}</p>
  )
  if (!isTenantAdminOrSuper(ctx.role)) return shell(note('この画面は、テナントの管理者だけが使えます。'))
  if (!ctx.tenantId) return <AdminShell pathname={PATH} section="guard"><TenantGate /></AdminShell>
  const options = await getGuardOptions(createSupabaseService(), ctx.tenantId)
  if (!options.patrol) return shell(note('「遠隔の巡回」のオプションは、このテナントでは開いていません。'))
  return shell(<PatrolRecordsClient />)
}
