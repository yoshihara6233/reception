/**
 * 巡回の記録を見るための決まり（管制の席と、管理者の画面の両方が使う）。
 *
 * 席の受け口は RLS を通らない。席から引く関数は、必ず席のテナントと受け持ちの施設で絞る。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AuthedStation } from './station'
import { stationCoversStore } from './station'
import { FRAME_URL_TTL_SEC, GUARD_FRAMES_BUCKET } from './alarms'
import { normalizeRegion, periodOf, type PatrolFinding, type PatrolPeriod, type PatrolRegion } from './patrols'

/** 2 秒ごとの問い合わせで返す、確認待ちの巡回の上限。 */
export const OPEN_PATROLS_LIMIT = 20
/** 同じ人が同じ巡回を開いた記録を、まとめる時間。 */
const VIEW_LOG_WINDOW_MS = 5 * 60_000

export interface OpenPatrol {
  id: string
  store_id: string
  store_name: string
  trigger: 'scheduled' | 'manual'
  captured_at: string | null
  shots: number
  status: 'waiting' | 'checking'
  checking_by_name: string | null
}

/** 席の受け持ちの、確認待ち・確認中の巡回（古い順・上限あり）と件数。 */
export async function openPatrols(svc: SupabaseClient, station: AuthedStation): Promise<{ waiting: number; checking: number; open: OpenPatrol[] }> {
  let q = svc
    .from('guard_patrol_runs')
    .select('id, store_id, trigger, captured_at, shots_expected, status, checking_by')
    .eq('tenant_id', station.tenantId)
    .in('status', ['waiting', 'checking'])
    .order('created_at', { ascending: true })
    .limit(200)
  if (station.storeIds) q = q.in('store_id', station.storeIds)
  const { data, error } = await q
  if (error || !data) return { waiting: 0, checking: 0, open: [] }
  type Row = { id: string; store_id: string; trigger: 'scheduled' | 'manual'; captured_at: string | null; shots_expected: number; status: 'waiting' | 'checking'; checking_by: string | null }
  const rows = data as Row[]
  const head = rows.slice(0, OPEN_PATROLS_LIMIT)
  const storeIds = [...new Set(head.map((r) => r.store_id))]
  const opIds = [...new Set(head.map((r) => r.checking_by).filter((x): x is string => !!x))]
  const [stores, ops] = await Promise.all([
    storeIds.length ? svc.from('stores').select('id, name').in('id', storeIds) : Promise.resolve({ data: [] }),
    opIds.length ? svc.from('guard_operators').select('id, name').in('id', opIds).eq('tenant_id', station.tenantId) : Promise.resolve({ data: [] }),
  ])
  const sName = new Map(((stores.data ?? []) as Array<{ id: string; name: string }>).map((s) => [s.id, s.name]))
  const oName = new Map(((ops.data ?? []) as Array<{ id: string; name: string }>).map((o) => [o.id, o.name]))
  return {
    waiting: rows.filter((r) => r.status === 'waiting').length,
    checking: rows.filter((r) => r.status === 'checking').length,
    open: head.map((r) => ({
      id: r.id, store_id: r.store_id, store_name: sName.get(r.store_id) ?? '', trigger: r.trigger,
      captured_at: r.captured_at, shots: r.shots_expected, status: r.status,
      checking_by_name: r.checking_by ? (oName.get(r.checking_by) ?? null) : null,
    })),
  }
}

export interface PatrolRun {
  id: string; tenant_id: string; store_id: string; trigger: 'scheduled' | 'manual'; scheduled_for: string | null
  status: 'capturing' | 'waiting' | 'checking' | 'closed' | 'failed'; shots_expected: number
  captured_at: string | null; checking_by: string | null; checking_at: string | null
  closed_by: string | null; closed_at: string | null; result: PatrolFinding | null; note: string | null
  frames_purged_at: string | null; created_at: string
}
export const PATROL_RUN_COLS =
  'id, tenant_id, store_id, trigger, scheduled_for, status, shots_expected, captured_at, checking_by, checking_at, ' +
  'closed_by, closed_at, result, note, frames_purged_at, created_at'

/** 席が見てよい巡回を 1 件引く（ほかのテナント・受け持ちでない施設のものは null）。 */
export async function patrolRunForStation(svc: SupabaseClient, station: AuthedStation, id: string): Promise<PatrolRun | null> {
  const { data } = await svc.from('guard_patrol_runs').select(PATROL_RUN_COLS).eq('id', id).eq('tenant_id', station.tenantId).maybeSingle()
  const r = data as unknown as PatrolRun | null
  if (!r || !stationCoversStore(station, r.store_id)) return null
  return r
}

export interface ShotOut {
  point_id: string; point_name: string; camera_id: string; ptz_preset: string | null; checks: string[]
  status: 'pending' | 'completed' | 'failed'; reason: string | null; captured_at: string | null
  finding: PatrolFinding | null; answers: boolean[] | null; finding_note: string | null
  checked_by_name: string | null; checked_at: string | null
  /** 撮った 1 枚の番地（撮れていない・保存期間を過ぎたものは null） */
  url: string | null
  /** 並べて見る基本画像（撮った時間帯のもの。無ければもう一方）と、その時間帯 */
  baseline_url: string | null
  baseline_period: PatrolPeriod | null
  /** 見る場所の枠（撮ったときの写し。無ければ null） */
  region: PatrolRegion | null
}

type ShotRow = {
  point_id: string; point_name: string; camera_id: string; ptz_preset: string | null; checks: unknown; sort: number
  storage_path: string; status: 'pending' | 'completed' | 'failed'; reason: string | null; captured_at: string | null
  finding: PatrolFinding | null; answers: unknown; finding_note: string | null; checked_by: string | null; checked_at: string | null
  region: unknown
}

/** 巡回 1 回のポイントごとの行に、静止画と基本画像の短い期限の番地を付けて返す（並びは撮った順）。 */
export async function patrolShots(svc: SupabaseClient, run: PatrolRun): Promise<ShotOut[]> {
  const { data } = await svc
    .from('guard_patrol_shots')
    .select('point_id, point_name, camera_id, ptz_preset, checks, sort, storage_path, status, reason, captured_at, finding, answers, finding_note, checked_by, checked_at, region')
    .eq('run_id', run.id)
    .order('sort', { ascending: true })
  const rows = (data ?? []) as unknown as ShotRow[]
  if (rows.length === 0) return []

  const pointIds = rows.map((r) => r.point_id)
  const opIds = [...new Set(rows.map((r) => r.checked_by).filter((x): x is string => !!x))]
  const [bases, ops] = await Promise.all([
    svc.from('guard_patrol_baselines').select('point_id, period, storage_path').in('point_id', pointIds).eq('tenant_id', run.tenant_id),
    opIds.length ? svc.from('guard_operators').select('id, name').in('id', opIds).eq('tenant_id', run.tenant_id) : Promise.resolve({ data: [] }),
  ])
  const base = new Map<string, string>()
  for (const b of (bases.data ?? []) as Array<{ point_id: string; period: PatrolPeriod; storage_path: string }>) base.set(`${b.point_id}/${b.period}`, b.storage_path)
  const oName = new Map(((ops.data ?? []) as Array<{ id: string; name: string }>).map((o) => [o.id, o.name]))

  const pick = (r: ShotRow): { path: string; period: PatrolPeriod } | null => {
    const want = periodOf(new Date(r.captured_at ?? run.captured_at ?? run.created_at))
    const other: PatrolPeriod = want === 'day' ? 'night' : 'day'
    const a = base.get(`${r.point_id}/${want}`)
    if (a) return { path: a, period: want }
    const b = base.get(`${r.point_id}/${other}`)
    return b ? { path: b, period: other } : null
  }
  const purged = run.frames_purged_at !== null
  const paths = new Set<string>()
  for (const r of rows) {
    if (r.status === 'completed' && !purged) paths.add(r.storage_path)
    const b = pick(r)
    if (b) paths.add(b.path)
  }
  const url = new Map<string, string>()
  if (paths.size > 0) {
    const { data: signed } = await svc.storage.from(GUARD_FRAMES_BUCKET).createSignedUrls([...paths], FRAME_URL_TTL_SEC)
    for (const s of signed ?? []) if (s.path && s.signedUrl) url.set(s.path, s.signedUrl)
  }
  return rows.map((r) => {
    const b = pick(r)
    return {
      point_id: r.point_id, point_name: r.point_name, camera_id: r.camera_id, ptz_preset: r.ptz_preset,
      checks: Array.isArray(r.checks) ? (r.checks as unknown[]).filter((c): c is string => typeof c === 'string') : [],
      status: r.status, reason: r.reason, captured_at: r.captured_at,
      finding: r.finding, answers: Array.isArray(r.answers) ? (r.answers as unknown[]).map((a) => a === true) : null,
      finding_note: r.finding_note,
      checked_by_name: r.checked_by ? (oName.get(r.checked_by) ?? null) : null, checked_at: r.checked_at,
      url: r.status === 'completed' && !purged ? (url.get(r.storage_path) ?? null) : null,
      baseline_url: b ? (url.get(b.path) ?? null) : null,
      baseline_period: b?.period ?? null,
      region: normalizeRegion(r.region),
    }
  })
}

export type PatrolAccessAction = 'patrol_view' | 'patrol_check' | 'patrol_close' | 'patrol_export'

/**
 * 巡回を見た・確認した記録を書く。失敗しても操作は止めない。
 * 席の操作では operatorId と stationId を、管理者の画面からは actorUserId を入れる。
 * 「開いた」は、同じ人・同じ巡回で 5 分に 1 回だけ書く。
 */
export async function logPatrolAccess(
  svc: SupabaseClient,
  e: { tenantId: string; storeId: string; action: PatrolAccessAction; runId: string; stationId?: string; operatorId?: string; actorUserId?: string; supportGrantId?: string | null },
  now: Date = new Date(),
): Promise<void> {
  try {
    if (e.action === 'patrol_view') {
      let q = svc.from('guard_access_log').select('id').eq('run_id', e.runId).eq('action', 'patrol_view')
        .gte('accessed_at', new Date(now.getTime() - VIEW_LOG_WINDOW_MS).toISOString()).limit(1)
      q = e.operatorId ? q.eq('operator_id', e.operatorId) : q.eq('actor_user_id', e.actorUserId ?? '')
      const { data } = await q
      if (data && data.length > 0) return
    }
    await svc.from('guard_access_log').insert({
      tenant_id: e.tenantId, store_id: e.storeId, station_id: e.stationId ?? null, operator_id: e.operatorId ?? null,
      actor_user_id: e.actorUserId ?? null, action: e.action, run_id: e.runId, accessed_at: now.toISOString(),
      support_grant_id: e.supportGrantId ?? null,
    })
  } catch { /* 記録の失敗で操作を止めない */ }
}
