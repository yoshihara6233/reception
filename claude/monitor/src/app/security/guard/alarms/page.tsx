/**
 * /security/guard/alarms — 発報の映像の記録（過去の一覧と、確認票の書き出し）。
 *
 * テナントの管理者と運営（操作中テナント）だけ。「発報の映像」のオプションが開いているテナントだけ。
 * 一覧に静止画は出さない。静止画を含むのは確認票（PDF）で、書き出すと記録が残る。
 */
import { AdminShell } from '@/components/AdminShell'
import { PageHeader } from '@/components/admin/PageHeader'
import { TenantGate } from '@/components/TenantGate'
import { createSupabaseService } from '@/lib/supabase/server'
import { resolveAdminContext } from '@/lib/tenant/acting'
import { isTenantAdminOrSuper } from '@/lib/auth/role-menu'
import { getGuardOptions } from '@/lib/guard/options'
import { AlarmRecordsClient } from './AlarmRecordsClient'

export const dynamic = 'force-dynamic'
const PATH = '/security/guard/alarms'

export default async function GuardAlarmRecordsPage() {
  const ctx = await resolveAdminContext()
  const shell = (body: React.ReactNode) => (
    <AdminShell pathname={PATH} section="security">
      <PageHeader title="発報の映像の記録" crumb={[{ href: '/security', label: '警備' }, { href: '/security/guard', label: '警備システムの設定' }, { href: PATH, label: '発報の映像の記録' }]} />
      <div className="space-y-4 px-5 py-4">{body}</div>
    </AdminShell>
  )
  const note = (text: string) => (
    <p className="rounded-md border border-ge-line bg-white px-4 py-3 text-sm text-ge-ink-3 dark:border-gedline dark:bg-gedbg2 dark:text-gedink2">{text}</p>
  )
  if (!isTenantAdminOrSuper(ctx.role)) return shell(note('この画面は、テナントの管理者だけが使えます。'))
  if (!ctx.tenantId) return <AdminShell pathname={PATH} section="security"><TenantGate /></AdminShell>
  const options = await getGuardOptions(createSupabaseService(), ctx.tenantId)
  if (!options.alarm) return shell(note('「発報の映像」のオプションは、このテナントでは開いていません。'))
  return shell(<AlarmRecordsClient />)
}
