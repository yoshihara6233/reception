/**
 * 巡回の設定の受け口（管理者の画面）が共に使う形と問い合わせ。
 * （Next.js の route.ts は、決まった名前のほかを外へ出せないので、ここへ置く）
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { MAX_CHECK_LEN, MAX_POINT_CHECKS } from './patrols'

export const PointFields = z.object({
  name: z.string().trim().min(1).max(40),
  camera_id: z.string().uuid(),
  ptz_preset: z.string().trim().max(64).nullable(),
  // 上限と長さは normalizeChecks で確かめる（空の行を除いてから数えるため、ここは緩く受ける）
  checks: z.array(z.string().max(MAX_CHECK_LEN + 20)).max(MAX_POINT_CHECKS + 8),
  sort: z.number().int().min(0).max(9999),
  enabled: z.boolean(),
})

/** 遠隔の巡回が開いている施設（このテナントのもの）。 */
export async function patrolStores(svc: SupabaseClient, tenantId: string): Promise<Array<{ id: string; name: string }>> {
  const { data } = await svc.from('stores').select('id, name').eq('tenant_id', tenantId).eq('opt_guard_patrol', true).order('name')
  return (data ?? []) as Array<{ id: string; name: string }>
}
