/**
 * 警備システムのオプションが、テナントで開いているか（接続仕様 §17.1・G・VMS の WBS D-2-28）。
 *
 * **閉じる側に倒す。** いまある 3 つのオプション（巡回・発報・検査）は、列が無い・取得に失敗の
 * ときに「開く」へ倒すが、警備システムは映像を外の会社（警備会社）へ見せる機能なので、
 * 分からないときは開かない。
 */
import type { SupabaseClient } from '@supabase/supabase-js'

export interface GuardOptions { alarm: boolean; patrol: boolean }
export const GUARD_OFF: GuardOptions = { alarm: false, patrol: false }

/** テナントのオプション。停止したテナント・列が無い・取得に失敗は、どちらも false。 */
export async function getGuardOptions(svc: SupabaseClient, tenantId: string): Promise<GuardOptions> {
  try {
    const { data, error } = await svc
      .from('tenants')
      .select('status, opt_guard_alarm, opt_guard_patrol')
      .eq('id', tenantId)
      .maybeSingle()
    if (error || !data) return GUARD_OFF
    const t = data as { status?: string; opt_guard_alarm?: boolean | null; opt_guard_patrol?: boolean | null }
    if (t.status === 'suspended') return GUARD_OFF
    return { alarm: t.opt_guard_alarm === true, patrol: t.opt_guard_patrol === true }
  } catch {
    return GUARD_OFF
  }
}

/** 共通の土台（席・警備員・管制の画面）は、どちらかが開いていれば開く。 */
export function guardEnabled(o: GuardOptions): boolean {
  return o.alarm || o.patrol
}
