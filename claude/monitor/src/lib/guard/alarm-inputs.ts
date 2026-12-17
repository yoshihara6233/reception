/**
 * 発報の入力の設定（管理者の画面から・接続仕様 §17.2）。
 *
 * 入力を変えると、表のトリガが施設の版を上げる。ここでは、その施設の G・VMS へ
 * 「設定を取り直す」指示を書く（待たせない。届かなくても、G・VMS は 5 分ごとに取りに来る）。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { enqueueEdgeCommand } from '@/lib/edge/command-queue'
import { normalizePtz, PtzField, type PtzMap } from './ptz'
import { ALARM_KINDS, ALARM_SOURCES, MAX_SITE_CAMERAS, MAX_SITE_INPUTS, validSourceKey, type AlarmSource } from './alarms'

export const INPUT_COLS = 'id, store_id, name, source, source_key, kind, camera_ids, pre_sec, post_sec, interval_ms, enabled, ptz, created_at, updated_at'

export interface AlarmInputRow {
  id: string; store_id: string; name: string; source: AlarmSource; source_key: string; kind: string
  camera_ids: string[]; pre_sec: number; post_sec: number; interval_ms: number; enabled: boolean
  ptz?: PtzMap
}

export const InputFields = z.object({
  name: z.string().trim().min(1).max(40),
  source: z.enum(ALARM_SOURCES),
  source_key: z.string().trim().min(1).max(128),
  kind: z.enum(ALARM_KINDS),
  camera_ids: z.array(z.string().uuid()).min(1).max(4).refine((a) => new Set(a).size === a.length),
  pre_sec: z.number().int().min(0).max(30),
  post_sec: z.number().int().min(0).max(60),
  interval_ms: z.number().int().min(1000).max(5000).refine((n) => n % 1000 === 0),
  enabled: z.boolean(),
  // カメラごとの、席が回してよいプリセットと戻す先（省けば、回せるカメラなし）
  ptz: PtzField.default({}),
})
export type InputFieldsT = z.infer<typeof InputFields>

export interface SiteCamera { id: string; name: string; channel: number }

/** この施設の G・VMS のカメラ（外したものを除く）。発報の入力で選べるのはこれだけ。 */
export async function siteCameras(svc: SupabaseClient, storeId: string): Promise<{ cameras: SiteCamera[]; edgeIds: string[] }> {
  const { data: edges } = await svc.from('edge_devices').select('id').eq('store_id', storeId)
  const edgeIds = ((edges ?? []) as Array<{ id: string }>).map((e) => e.id)
  if (edgeIds.length === 0) return { cameras: [], edgeIds }
  const { data: recs } = await svc.from('recorders').select('id').in('edge_id', edgeIds).eq('vendor', 'nvms')
  const recIds = ((recs ?? []) as Array<{ id: string }>).map((r) => r.id)
  if (recIds.length === 0) return { cameras: [], edgeIds }
  const { data: cams } = await svc
    .from('recorder_cameras')
    .select('id, name, channel')
    .in('recorder_id', recIds).is('removed_at', null)
    .order('channel', { ascending: true })
    .limit(2000)
  return {
    cameras: ((cams ?? []) as Array<{ id: string; name: string | null; channel: number }>).map((c) => ({ id: c.id, name: c.name ?? '', channel: c.channel })),
    edgeIds,
  }
}

export interface SiteContact { no: number; name: string; enabled: boolean }

/**
 * この施設の G・VMS が届けた接点入力の一覧（番号の順）。まだ届いていない・表が無いときは空。
 * 空でも、接点の番号を手で入れれば入力は登録できる（一覧は、選びやすくするためのもの）。
 */
export async function siteContacts(svc: SupabaseClient, storeId: string): Promise<SiteContact[]> {
  try {
    const { data, error } = await svc.from('guard_site_contacts').select('contact_no, name, enabled')
      .eq('store_id', storeId).order('contact_no', { ascending: true }).limit(500)
    if (error) return []
    return ((data ?? []) as Array<{ contact_no: number; name: string; enabled: boolean }>).map((c) => ({ no: c.contact_no, name: c.name, enabled: c.enabled }))
  } catch {
    return []
  }
}

/**
 * 保存してよいかの検査。だめなら理由（1 語）を返す。
 * others は、同じ施設のほかの入力（いま直している 1 件を除く）。
 */
export function checkInput(f: InputFieldsT, cameras: SiteCamera[], others: AlarmInputRow[]): string | null {
  if (!validSourceKey(f.source, f.source_key)) return 'invalid_source_key'
  const known = new Set(cameras.map((c) => c.id))
  if (f.camera_ids.some((id) => !known.has(id))) return 'unknown_camera'
  if (normalizePtz(f.ptz, f.camera_ids) === null) return 'invalid_ptz'
  if (f.source === 'camera') {
    const ch = Number(f.source_key.split('/')[0])
    if (!cameras.some((c) => c.channel === ch)) return 'unknown_camera'
  }
  if (others.length >= MAX_SITE_INPUTS) return 'too_many_inputs'
  if (others.some((o) => o.source === f.source && o.source_key === f.source_key)) return 'source_taken'
  if (f.enabled) {
    const all = new Set(f.camera_ids)
    for (const o of others) if (o.enabled) for (const id of o.camera_ids) all.add(id)
    if (all.size > MAX_SITE_CAMERAS) return 'too_many_cameras'
  }
  return null
}

/** その施設の G・VMS へ「発報の設定を取り直す」指示を書く（失敗しても保存は成り立つ）。 */
export async function notifyGuardConfigChanged(svc: SupabaseClient, edgeIds: string[]): Promise<void> {
  await Promise.all(edgeIds.map((id) => enqueueEdgeCommand(svc, id, 'guard_refresh_config').catch(() => null)))
}
