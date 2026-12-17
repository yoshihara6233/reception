/**
 * 管理操作の監査ログ記録（admin_audit_log）。
 *
 * - best-effort: 記録失敗で本処理(設定変更)を失敗させない（warn ログのみ）。
 * - 秘密(パスワード等)は呼び出し側で changes に入れない／マスクすること。
 * - **書くのはサーバ (サービスの接続) だけ** (2026-10-29・自主診断 ASVS 16.4.2)。以前は利用者の接続で
 *   書いており、admin_audit_log に「操作者 = 自分」なら何でも INSERT できるポリシーがあった。管理の
 *   利用者が PostgREST を直接呼ぶと、していない操作の行を作れた (証跡として信じられない)。いまは
 *   その INSERT のポリシーを外し (migration 20261029120000)、ここでだけサービスの接続で書く。
 *   actorUserId は呼び出し側が guard で確かめた利用者を渡す。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createSupabaseService } from '@/lib/supabase/server'

export interface AuditEntry {
  actorUserId: string
  action:      string                 // 'recorder.update' / 'edge.update' / 'enrollment.issue' など
  targetType:  'recorder' | 'recorder_cameras' | 'edge' | 'enrollment' | 'inspection_settings' | 'employee' | 'tenant' | 'store'
             | 'user' | 'nvr_model' | 'session_limit' | 'bcp_settings'
             | 'feedback_item' | 'feedback_topic'
             | 'os_update_file'
             | 'license'
             | 'guard_station' | 'guard_operator' | 'guard_settings' | 'guard_alarm_input' | 'guard_alarm_view' | 'guard_patrol_point' | 'guard_patrol_schedule' | 'guard_patrol_run' | 'guard_support_grant'
  targetId:    string | null
  storeId:     string | null          // RLS スコープ用
  changes?:    Record<string, unknown>
}

export async function recordAudit(_supa: SupabaseClient, e: AuditEntry): Promise<void> {
  // 第 1 引数 (呼び出し元のセッションの接続) は互換のため受けるだけで、書き込みには使わない
  const { error } = await createSupabaseService().from('admin_audit_log').insert({
    actor_user_id: e.actorUserId,
    action:        e.action,
    target_type:   e.targetType,
    target_id:     e.targetId,
    store_id:      e.storeId,
    changes:       e.changes ?? null,
  })
  if (error) console.warn('[audit] insert failed:', error.message)
}

/** recorder_id → 所属店舗 id（監査の store スコープ用）。失敗時 null。 */
export async function storeIdForRecorder(supa: SupabaseClient, recorderId: string): Promise<string | null> {
  const { data } = await supa
    .from('recorders')
    .select('edge_devices ( store_id )')
    .eq('id', recorderId)
    .single()
  // to-one リレーションは object だが、型上 array になる場合もあるため両対応。
  const rel = (data as { edge_devices?: unknown } | null)?.edge_devices
  const edge = (Array.isArray(rel) ? rel[0] : rel) as { store_id?: string | null } | undefined
  return edge?.store_id ?? null
}

/** edge_id → 所属店舗 id。失敗時 null。 */
export async function storeIdForEdge(supa: SupabaseClient, edgeId: string): Promise<string | null> {
  const { data } = await supa.from('edge_devices').select('store_id').eq('id', edgeId).single()
  return (data as { store_id?: string | null } | null)?.store_id ?? null
}
