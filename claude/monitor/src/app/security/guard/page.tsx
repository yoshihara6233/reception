/**
 * /security/guard — 警備システムの設定（管制の席・警備員・社員番号の効き目・席を使える回線・発報の入力）。
 *
 * テナントの管理者と運営（操作中テナント）だけ。オプションが閉じているテナントには、その旨だけを出す。
 * 中身の読み書きは /api/admin/guard/*（サーバの鍵 + requireGuardAdmin）で行う。
 */
import { AdminShell } from '@/components/AdminShell'
import { PageHeader } from '@/components/admin/PageHeader'
import { TenantGate } from '@/components/TenantGate'
import { createSupabaseService } from '@/lib/supabase/server'
import { resolveAdminContext } from '@/lib/tenant/acting'
import { isTenantAdminOrSuper } from '@/lib/auth/role-menu'
import { getGuardOptions, guardEnabled } from '@/lib/guard/options'
import { GuardSettingsClient } from './GuardSettingsClient'
import { AlarmInputsSection } from './AlarmInputsSection'
import { SupportGrantSection } from './SupportGrantSection'

export const dynamic = 'force-dynamic'

export default async function GuardSettingsPage() {
  const ctx = await resolveAdminContext()
  const shell = (body: React.ReactNode) => (
    <AdminShell pathname="/security/guard" section="guard">
      <PageHeader title="警備システムの設定" crumb={[{ href: '/security/guard', label: '警備' }, { href: '/security/guard', label: '警備システムの設定' }]} />
      <div className="space-y-4 px-5 py-4">{body}</div>
    </AdminShell>
  )
  if (!isTenantAdminOrSuper(ctx.role)) {
    return shell(<Note>この画面は、テナントの管理者だけが使えます。</Note>)
  }
  if (!ctx.tenantId) {
    return (
      <AdminShell pathname="/security/guard" section="guard"><TenantGate /></AdminShell>
    )
  }
  const options = await getGuardOptions(createSupabaseService(), ctx.tenantId)
  if (!guardEnabled(options)) {
    return shell(<Note>警備システムのオプション（発報の映像・遠隔の巡回）は、このテナントでは開いていません。</Note>)
  }
  return shell(<>
    <GuardSettingsClient options={options} />
    {options.alarm && <AlarmInputsSection />}
    <SupportGrantSection />
  </>)
}

function Note({ children }: { children: React.ReactNode }) {
  return (
    <p className="rounded-md border border-ge-line bg-white px-4 py-3 text-sm text-ge-ink-3 dark:border-gedline dark:bg-gedbg2 dark:text-gedink2">{children}</p>
  )
}
