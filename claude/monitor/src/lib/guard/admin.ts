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
  | { ok: true; svc: Svc; tenantId: string; userId: string; options: GuardOptions; isSuper: boolean }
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
  return { ok: true, svc, tenantId, userId: guard.user.id, options, isSuper: guard.profile.role === 'super_admin' }
}

/** いま効いている、運営の閲覧の承認（無ければ null）。 */
export async function activeSupportGrant(svc: Svc, tenantId: string, now: Date = new Date()): Promise<{ id: string; ends_at: string; reason: string } | null> {
  const iso = now.toISOString()
  const { data } = await svc.from('guard_support_grants')
    .select('id, ends_at, reason')
    .eq('tenant_id', tenantId).is('revoked_at', null).lte('starts_at', iso).gt('ends_at', iso)
    .order('ends_at', { ascending: false }).limit(1)
  return ((data ?? []) as Array<{ id: string; ends_at: string; reason: string }>)[0] ?? null
}

/**
 * 警備システムの**静止画を返す**受け口の入口（巡回の中身・確認票・巡回レポート）。
 *
 * テナントの管理者は、そのまま通す。運営（super_admin）は、警備会社の管理者が出した承認が
 * 効いている間だけ通す（当社の例外の閲覧・実装計画 5-3）。承認が無ければ 403 support_grant_required。
 * 通したときは、どの承認のもとで見たかを返す（見た記録に残すため）。
 * 承認を読めない（表が無い・DB の失敗）ときも、運営は通さない（閉じる側）。
 */
export async function requireGuardImages(): Promise<
  | { ok: true; svc: Svc; tenantId: string; userId: string; options: GuardOptions; isSuper: boolean; supportGrantId: string | null }
  | { ok: false; res: NextResponse }
> {
  const g = await requireGuardAdmin()
  if (!g.ok) return g
  if (!g.isSuper) return { ...g, supportGrantId: null }
  let grant: { id: string } | null = null
  try { grant = await activeSupportGrant(g.svc, g.tenantId) } catch { grant = null }
  if (!grant) return { ok: false, res: NextResponse.json({ error: 'support_grant_required' }, { status: 403 }) }
  return { ...g, supportGrantId: grant.id }
}
