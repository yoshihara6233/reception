/**
 * /security/guard/access — 閲覧の記録（だれが・いつ・何を見たか・確認したか・書き出したか）。
 *
 * テナントの管理者と運営（操作中テナント）だけ。警備システムのオプションが開いているテナントだけ。
 * 出るのは文字の記録だけで、映像は出ない。
 */
import { AdminShell } from '@/components/AdminShell'
import { PageHeader } from '@/components/admin/PageHeader'
import { TenantGate } from '@/components/TenantGate'
import { createSupabaseService } from '@/lib/supabase/server'
import { resolveAdminContext } from '@/lib/tenant/acting'
import { isTenantAdminOrSuper } from '@/lib/auth/role-menu'
import { getGuardOptions, guardEnabled } from '@/lib/guard/options'
import { AccessLogClient } from './AccessLogClient'

export const dynamic = 'force-dynamic'
const PATH = '/security/guard/access'

export default async function GuardAccessLogPage() {
  const ctx = await resolveAdminContext()
  const shell = (body: React.ReactNode) => (
    <AdminShell pathname={PATH} section="guard">
      <PageHeader title="閲覧の記録" crumb={[{ href: '/security/guard', label: '警備' }, { href: PATH, label: '閲覧の記録' }]} />
      <div className="space-y-4 px-5 py-4">{body}</div>
    </AdminShell>
  )
  const note = (text: string) => (
    <p className="rounded-md border border-ge-line bg-white px-4 py-3 text-sm text-ge-ink-3 dark:border-gedline dark:bg-gedbg2 dark:text-gedink2">{text}</p>
  )
  if (!isTenantAdminOrSuper(ctx.role)) return shell(note('この画面は、テナントの管理者だけが使えます。'))
  if (!ctx.tenantId) return <AdminShell pathname={PATH} section="guard"><TenantGate /></AdminShell>
  const options = await getGuardOptions(createSupabaseService(), ctx.tenantId)
  if (!guardEnabled(options)) return shell(note('警備システムのオプションは、このテナントでは開いていません。'))
  return shell(<AccessLogClient />)
}
