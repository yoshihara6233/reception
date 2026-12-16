/**
 * /security/guard/patrol — 巡回の設定（警備ポイント・巡回の時刻・今すぐ巡回）。
 *
 * テナントの管理者と運営（操作中テナント）だけ。「遠隔の巡回」のオプションが開いているテナントだけ。
 */
import { AdminShell } from '@/components/AdminShell'
import { PageHeader } from '@/components/admin/PageHeader'
import { TenantGate } from '@/components/TenantGate'
import { createSupabaseService } from '@/lib/supabase/server'
import { resolveAdminContext } from '@/lib/tenant/acting'
import { isTenantAdminOrSuper } from '@/lib/auth/role-menu'
import { getGuardOptions } from '@/lib/guard/options'
import { PatrolSettingsClient } from './PatrolSettingsClient'

export const dynamic = 'force-dynamic'
const PATH = '/security/guard/patrol'

export default async function GuardPatrolSettingsPage() {
  const ctx = await resolveAdminContext()
  const shell = (body: React.ReactNode) => (
    <AdminShell pathname={PATH} section="guard">
      <PageHeader title="巡回の設定" crumb={[{ href: '/security/guard', label: '警備' }, { href: PATH, label: '巡回の設定' }]} />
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
  return shell(<PatrolSettingsClient />)
}
