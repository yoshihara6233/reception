/**
 * 警備システムの設定の受け口の入口（席・警備員・設定を管理者が扱う）。
 *
 * テナントの管理者は自分のテナントだけ。運営（super_admin）は「操作中テナント」を選んでいる間だけ。
 * テナントで警備システムのオプションが開いていなければ断る（閉じる側）。
 */
import { NextResponse } from 'next/server'
import { requireTenantAdminOrSuper } from '@/lib/admin/guard'
import { resolveAdminContext } from '@/lib/tenant/acting'
import { createSupabaseService } from '@/lib/supabase/server'
import { getGuardOptions, guardEnabled, type GuardOptions } from './options'

type Svc = ReturnType<typeof createSupabaseService>

export async function requireGuardAdmin(): Promise<
  | { ok: true; svc: Svc; tenantId: string; userId: string; options: GuardOptions }
  | { ok: false; res: NextResponse }
> {
  const guard = await requireTenantAdminOrSuper()
  if (!guard.ok) return { ok: false, res: NextResponse.json({ error: guard.error }, { status: guard.status }) }
  const tenantId = guard.profile.role === 'super_admin'
    ? (await resolveAdminContext()).tenantId
    : guard.profile.tenant_id
  if (!tenantId) return { ok: false, res: NextResponse.json({ error: 'tenant_required' }, { status: 400 }) }
  const svc = createSupabaseService()
  const options = await getGuardOptions(svc, tenantId)
  if (!guardEnabled(options)) return { ok: false, res: NextResponse.json({ error: 'guard_option_off' }, { status: 403 }) }
  return { ok: true, svc, tenantId, userId: guard.user.id, options }
}
