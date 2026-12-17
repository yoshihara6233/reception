/**
 * 管制の席から見る発報の映像（接続仕様 §17・G・VMS の WBS D-2-29）。
 *
 * 席の受け口は RLS を通らない。ここの関数は、必ず席のテナントと受け持ちの施設で絞って引く。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AuthedStation } from './station'
import { stationCoversStore } from './station'
import { FRAME_URL_TTL_SEC, GUARD_FRAMES_BUCKET } from './alarms'

/** 2 秒ごとの問い合わせで返す、開いている発報の上限。 */
export const OPEN_ALARMS_LIMIT = 20
/** 同じ人が同じ発報を開いた記録を、まとめる時間（静止画の読み足しのたびに記録しないため）。 */
const VIEW_LOG_WINDOW_MS = 5 * 60_000

export interface OpenAlarm {
  id: string
  store_id: string
  store_name: string
  input_name: string
  kind: string
  occurred_at: string
  late: boolean
  /** 試しの発報か */
  is_test: boolean
  status: 'unchecked' | 'checking'
  checking_by_name: string | null
}

type ViewRow = {
  id: string; store_id: string; input_name: string; kind: string; occurred_at: string; late: boolean; is_test: boolean | null
  status: 'unchecked' | 'checking'; checking_by: string | null
}

/** 席の受け持ちの、まだ閉じていない発報（古い順・上限あり）と件数。 */
export async function openAlarms(svc: SupabaseClient, station: AuthedStation): Promise<{ unchecked: number; checking: number; open: OpenAlarm[] }> {
  let q = svc
    .from('guard_alarm_views')
    .select('id, store_id, input_name, kind, occurred_at, late, is_test, status, checking_by')
    .eq('tenant_id', station.tenantId)
    .neq('status', 'closed')
    .order('occurred_at', { ascending: true })
    .limit(200)
  if (station.storeIds) q = q.in('store_id', station.storeIds)
  const { data, error } = await q
  if (error || !data) return { unchecked: 0, checking: 0, open: [] }
  const rows = data as ViewRow[]
  const head = rows.slice(0, OPEN_ALARMS_LIMIT)
  const storeIds = [...new Set(head.map((r) => r.store_id))]
  const opIds = [...new Set(head.map((r) => r.checking_by).filter((x): x is string => !!x))]
  const [stores, ops] = await Promise.all([
    storeIds.length ? svc.from('stores').select('id, name').in('id', storeIds) : Promise.resolve({ data: [] }),
    opIds.length ? svc.from('guard_operators').select('id, name').in('id', opIds).eq('tenant_id', station.tenantId) : Promise.resolve({ data: [] }),
  ])
  const sName = new Map(((stores.data ?? []) as Array<{ id: string; name: string }>).map((s) => [s.id, s.name]))
  const oName = new Map(((ops.data ?? []) as Array<{ id: string; name: string }>).map((o) => [o.id, o.name]))
  return {
    unchecked: rows.filter((r) => r.status === 'unchecked').length,
    checking: rows.filter((r) => r.status === 'checking').length,
    open: head.map((r) => ({
      id: r.id, store_id: r.store_id, store_name: sName.get(r.store_id) ?? '', input_name: r.input_name, kind: r.kind,
      occurred_at: r.occurred_at, late: r.late, is_test: r.is_test === true, status: r.status,
      checking_by_name: r.checking_by ? (oName.get(r.checking_by) ?? null) : null,
    })),
  }
}

export interface AlarmView {
  id: string; tenant_id: string; store_id: string; input_id: string | null; input_name: string; kind: string
  camera_ids: string[]; pre_sec: number; post_sec: number; interval_ms: number
  occurred_at: string; received_at: string; late: boolean; is_test?: boolean | null; frames_done_at: string | null
  status: 'unchecked' | 'checking' | 'closed'
  checking_by: string | null; checking_at: string | null
  closed_by: string | null; closed_at: string | null; result: string | null; note: string | null
}
export const ALARM_VIEW_COLS =
  'id, tenant_id, store_id, input_id, input_name, kind, camera_ids, pre_sec, post_sec, interval_ms, occurred_at, received_at, late, is_test, frames_done_at, ' +
  'status, checking_by, checking_at, closed_by, closed_at, result, note'

/** 席が見てよい発報の記録を 1 件引く（ほかのテナント・受け持ちでない施設のものは null）。 */
export async function alarmViewForStation(svc: SupabaseClient, station: AuthedStation, id: string): Promise<AlarmView | null> {
  const { data } = await svc.from('guard_alarm_views').select(ALARM_VIEW_COLS).eq('id', id).eq('tenant_id', station.tenantId).maybeSingle()
  const v = data as unknown as AlarmView | null
  if (!v || !stationCoversStore(station, v.store_id)) return null
  return v
}

export interface FrameOut { camera_id: string; offset_ms: number; captured_at: string | null; url: string }

/** 上げ終えた静止画と、短い期限の番地。 */
export async function alarmFrames(svc: SupabaseClient, view: AlarmView): Promise<FrameOut[]> {
  const { data } = await svc
    .from('guard_alarm_frames')
    .select('camera_id, offset_ms, captured_at, storage_path')
    .eq('view_id', view.id).eq('status', 'completed')
    .order('offset_ms', { ascending: true })
  const rows = (data ?? []) as Array<{ camera_id: string; offset_ms: number; captured_at: string | null; storage_path: string }>
  if (rows.length === 0) return []
  const { data: signed } = await svc.storage.from(GUARD_FRAMES_BUCKET).createSignedUrls(rows.map((r) => r.storage_path), FRAME_URL_TTL_SEC)
  const url = new Map<string, string>()
  for (const s of signed ?? []) if (s.path && s.signedUrl) url.set(s.path, s.signedUrl)
  return rows.flatMap((r) => {
    const u = url.get(r.storage_path)
    return u ? [{ camera_id: r.camera_id, offset_ms: r.offset_ms, captured_at: r.captured_at, url: u }] : []
  })
}

export type GuardAccessAction = 'alarm_view' | 'alarm_check' | 'alarm_close'

/**
 * 席で見た・確認した記録を書く。失敗しても操作は止めない（記録のために、発報の確認を止めない）。
 * 「開いた」は、同じ人・同じ発報で 5 分に 1 回だけ書く。
 */
export async function logGuardAccess(
  svc: SupabaseClient,
  e: { tenantId: string; storeId: string; stationId: string; operatorId: string; action: GuardAccessAction; viewId: string },
  now: Date = new Date(),
): Promise<void> {
  try {
    if (e.action === 'alarm_view') {
      const { data } = await svc
        .from('guard_access_log')
        .select('id')
        .eq('view_id', e.viewId).eq('operator_id', e.operatorId).eq('action', 'alarm_view')
        .gte('accessed_at', new Date(now.getTime() - VIEW_LOG_WINDOW_MS).toISOString())
        .limit(1)
      if (data && data.length > 0) return
    }
    await svc.from('guard_access_log').insert({
      tenant_id: e.tenantId, store_id: e.storeId, station_id: e.stationId, operator_id: e.operatorId,
      action: e.action, view_id: e.viewId, accessed_at: now.toISOString(),
    })
  } catch { /* 記録の失敗で操作を止めない */ }
}
