/**
 * 警備システムの発報の映像（接続仕様 §17.2〜§17.4・G・VMS の WBS D-2-29）。
 *
 * G・VMS が発報を知らせ、前後の静止画を自分から上げてくる。ここは、その受け口が使う決まりをまとめる:
 * オプションの確かめ・静止画の置き場のキー・受けてよいオフセット・送り先（署名付きの番地）の払い出し。
 *
 * **閉じる側に倒す。** テナントと施設の両方で「発報の映像」が開いていなければ、設定も配らず、発報も受けない。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { getGuardOptions } from './options'

export const GUARD_FRAMES_BUCKET = 'guard-frames'
/** 1 つの発報の静止画の上限（カメラ 4 台 ×（前 30 秒 + 0 秒 + 後 60 秒）・§17.4）。 */
export const MAX_FRAMES_PER_VIEW = 364
/** 1 回に払い出す送り先の上限（§17.4）。 */
export const MAX_UPLOADS_PER_CALL = 64
/** 起きてから届くまでがこれを超えたら「遅れて受信」（§17.3）。 */
export const LATE_MS = 60_000
/** 1 施設で発報の映像の対象にできるカメラの数（§17.2）。 */
export const MAX_SITE_CAMERAS = 16
/** 1 施設の入力の数の上限（G・VMS が受ける上限と同じ）。 */
export const MAX_SITE_INPUTS = 64
/** 画面へ渡す静止画の番地の期限（秒）。 */
export const FRAME_URL_TTL_SEC = 300

export const ALARM_SOURCES = ['external', 'contact', 'camera'] as const
export type AlarmSource = (typeof ALARM_SOURCES)[number]
export const ALARM_KINDS = ['intrusion', 'fire', 'emergency', 'equipment', 'other'] as const
export type AlarmKind = (typeof ALARM_KINDS)[number]
export const ALARM_KIND_LABEL: Record<AlarmKind, string> = {
  intrusion: '侵入', fire: '火災', emergency: '非常', equipment: '設備', other: 'その他',
}
/** カメラ本体のアラームで選べるイベントの種類（G・VMS の種別の名前）。 */
export const CAMERA_EVENT_TYPES = [
  'intrusion_detected', 'motion_detected', 'person_detected', 'vehicle_detected', 'tamper_detected', 'external_alarm',
] as const

/** source_key の形の検査。external は識別子・contact は番号・camera は <番号>/<種類>。 */
export function validSourceKey(source: AlarmSource, key: string): boolean {
  if (key.length < 1 || key.length > 128) return false
  if (source === 'contact') return /^[1-9][0-9]{0,17}$/.test(key)
  if (source === 'camera') {
    const m = /^([1-9][0-9]{0,17})\/([a-z_]{1,40})$/.exec(key)
    return !!m && (CAMERA_EVENT_TYPES as readonly string[]).includes(m[2])
  }
  return /^[\x21-\x7e]{1,128}$/.test(key)
}

export interface GuardSite { tenantId: string; storeId: string }

/**
 * この施設で「発報の映像」が開いているか。開いていればテナントと施設の ID を返す。
 * テナントの契約と施設のオプションの両方が要る。列が無い・取得に失敗は null（閉じる側）。
 */
export async function guardAlarmSite(svc: SupabaseClient, storeId: string): Promise<GuardSite | null> {
  try {
    const { data, error } = await svc.from('stores').select('tenant_id, opt_guard_alarm').eq('id', storeId).maybeSingle()
    if (error || !data) return null
    const s = data as { tenant_id?: string | null; opt_guard_alarm?: boolean | null }
    if (!s.tenant_id || s.opt_guard_alarm !== true) return null
    if (!(await getGuardOptions(svc, s.tenant_id)).alarm) return null
    return { tenantId: s.tenant_id, storeId }
  } catch {
    return null
  }
}

export interface ViewShape { camera_ids: string[]; pre_sec: number; post_sec: number; interval_ms: number }
export interface Shot { camera_id: string; offset_ms: number }

/** この発報で受けてよい (カメラ, オフセット) か。 */
export function shotAllowed(view: ViewShape, shot: Shot): boolean {
  if (!view.camera_ids.includes(shot.camera_id)) return false
  const o = shot.offset_ms
  if (!Number.isInteger(o) || o < -view.pre_sec * 1000 || o > view.post_sec * 1000) return false
  return o % view.interval_ms === 0
}

/** 静止画の置き場のキー。テナントを頭に置く（保存期間の削除・書き出しをテナントごとに行うため）。 */
export function framePath(tenantId: string, viewId: string, cameraId: string, offsetMs: number): string {
  return `${tenantId}/${viewId}/${cameraId}/${offsetMs}.jpg`
}

export interface Upload { camera_id: string; offset_ms: number; url: string }

/**
 * 静止画の送り先を払い出す。
 *
 * - 受けてよい (カメラ, オフセット) だけ。上げ終えた分には返さない（最初の 1 枚を残す）。
 * - 置き場は上書きを許さない。もう置かれている場所の署名は失敗するので、その分も返らない。
 * - 1 つの発報の上限（364 枚）を超える分は返さない。
 */
export async function issueUploads(
  svc: SupabaseClient,
  view: ViewShape & { id: string; tenant_id: string },
  shots: Shot[],
): Promise<Upload[]> {
  const seen = new Set<string>()
  const want: Shot[] = []
  for (const s of shots) {
    const k = `${s.camera_id}/${s.offset_ms}`
    if (seen.has(k) || !shotAllowed(view, s)) continue
    seen.add(k)
    want.push(s)
    if (want.length >= MAX_UPLOADS_PER_CALL) break
  }
  if (want.length === 0) return []

  const { data: rows } = await svc.from('guard_alarm_frames').select('camera_id, offset_ms, status').eq('view_id', view.id)
  const have = new Map<string, string>()
  for (const r of (rows ?? []) as Array<{ camera_id: string; offset_ms: number; status: string }>) {
    have.set(`${r.camera_id}/${r.offset_ms}`, r.status)
  }
  let room = MAX_FRAMES_PER_VIEW - have.size
  const fresh: Shot[] = []
  const todo: Shot[] = []
  for (const s of want) {
    const st = have.get(`${s.camera_id}/${s.offset_ms}`)
    if (st === 'completed') continue
    if (!st) {
      if (room <= 0) continue
      room--
      fresh.push(s)
    }
    todo.push(s)
  }
  if (fresh.length > 0) {
    const { error } = await svc.from('guard_alarm_frames').upsert(
      fresh.map((s) => ({
        view_id: view.id, camera_id: s.camera_id, offset_ms: s.offset_ms, tenant_id: view.tenant_id,
        storage_path: framePath(view.tenant_id, view.id, s.camera_id, s.offset_ms),
      })),
      { onConflict: 'view_id,camera_id,offset_ms', ignoreDuplicates: true },
    )
    if (error) return []
  }
  const signed = await Promise.all(todo.map(async (s): Promise<Upload | null> => {
    const { data, error } = await svc.storage
      .from(GUARD_FRAMES_BUCKET)
      .createSignedUploadUrl(framePath(view.tenant_id, view.id, s.camera_id, s.offset_ms))
    if (error || !data) {
      // もう置かれている（上げたあと、知らせる前に G・VMS が止まった）。置かれた 1 枚を生かす
      if (/exist|duplicate/i.test(error?.message ?? '')) {
        await svc.from('guard_alarm_frames')
          .update({ status: 'completed', completed_at: new Date().toISOString() })
          .eq('view_id', view.id).eq('camera_id', s.camera_id).eq('offset_ms', s.offset_ms).eq('status', 'pending')
      }
      return null
    }
    return { camera_id: s.camera_id, offset_ms: s.offset_ms, url: data.signedUrl }
  }))
  return signed.filter((u): u is Upload => u !== null)
}
