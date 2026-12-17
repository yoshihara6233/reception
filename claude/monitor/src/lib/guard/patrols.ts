/**
 * 警備システムの遠隔の巡回（接続仕様 §17.6・G・VMS の WBS D-2-31）。
 *
 * 決めた時刻（か、管理者の「今すぐ巡回」）に、施設の G・VMS へ撮影の指示を出す。
 * G・VMS は警備ポイントの順にプリセットへ回して 1 枚ずつ撮り、自分から上げてくる。
 * 上がった巡回は「確認待ち」になり、管制の席で警備員が基本画像と並べて確かめる。
 *
 * **閉じる側に倒す。** テナントと施設の両方で「遠隔の巡回」が開いていなければ、指示も出さず、静止画も受けない。
 *
 * いまある巡回（lib/security/patrol-*.ts: エッジ端末の AI 警備）とは別の仕組みで、表も分けてある。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { enqueueEdgeCommand, QUEUE_PRIORITY } from '@/lib/edge/command-queue'
import { pickPrimaryEdge } from '@/lib/edge/primary-edge'
import { hasCapability } from '@/lib/edge/capabilities'
import { GUARD_FRAMES_BUCKET } from './alarms'
import { siteCameras } from './alarm-inputs'
import { getGuardOptions } from './options'

/** 1 つの施設の警備ポイントの上限。1 回の指示で撮れる枚数（§17.5 の 64 枚）と同じ。 */
export const MAX_SITE_POINTS = 64
/** 1 つのポイントの確かめる項目の上限と、1 項目の長さ。 */
export const MAX_POINT_CHECKS = 8
export const MAX_CHECK_LEN = 60
/** 1 日の巡回の時刻の上限。 */
export const MAX_TIMES = 24
/** 時刻を過ぎてから、ここまでなら出す（分）。cron の 1 回が抜けても、次の回で拾う。 */
export const SLOT_GRACE_MIN = 30
/** 指示の待ちの期限（秒）。過ぎた指示は G・VMS へ渡さない。 */
export const CAPTURE_TTL_SEC = 600
/** 撮影中のまま、これを過ぎた巡回は締める（分）。指示の期限 + 撮影の時間の見込み。 */
export const CAPTURE_STALE_MIN = 20

export const PATROL_FINDINGS = ['normal', 'abnormal', 'unknown'] as const
export type PatrolFinding = (typeof PATROL_FINDINGS)[number]
export const PATROL_FINDING_LABEL: Record<PatrolFinding, string> = { normal: '異常なし', abnormal: '異常あり', unknown: '判断できず' }
export const SHOT_REASON_LABEL: Record<string, string> = { offline: 'カメラが応答しない', ptz_failed: '向きを変えられない', timeout: '時間切れ' }
export type PatrolPeriod = 'day' | 'night'

const TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/
const JST_MS = 9 * 3_600_000

/** 時刻の並びを検査して整える（HH:MM・重なりを除く・昇順）。形の合わないものがあれば null。 */
export function normalizeTimes(times: readonly string[]): string[] | null {
  if (times.length > MAX_TIMES) return null
  if (times.some((t) => !TIME_RE.test(t))) return null
  return [...new Set(times)].sort()
}

export interface PatrolSchedule {
  enabled: boolean
  times: string[]
  holiday_weekdays: number[]
  holiday_dates: string[]
  holiday_times: string[]
}

/** 日本時間の日付（YYYY-MM-DD）・曜日（0 = 日）・その日の 0 時（UTC のミリ秒）。 */
export function jstDay(now: Date): { ymd: string; weekday: number; midnightMs: number } {
  const j = new Date(now.getTime() + JST_MS)
  const ymd = j.toISOString().slice(0, 10)
  return { ymd, weekday: j.getUTCDay(), midnightMs: Date.parse(ymd + 'T00:00:00Z') - JST_MS }
}

/** その日が休日か（休日にする曜日か、休日にする日）。 */
export function isHoliday(s: Pick<PatrolSchedule, 'holiday_weekdays' | 'holiday_dates'>, day: { ymd: string; weekday: number }): boolean {
  return s.holiday_weekdays.includes(day.weekday) || s.holiday_dates.includes(day.ymd)
}

/**
 * いま出すべき巡回の時刻（過ぎていて、猶予の中のもの）。
 * 同じ時刻を 2 度出さないのは、表の側（同じ施設・同じ時刻は 1 行）で止める。
 * 日付をまたいだ直後（0 時すぎ）は、前の日の遅い時刻も見る。
 */
export function dueSlots(s: PatrolSchedule, now: Date, graceMin: number = SLOT_GRACE_MIN): Date[] {
  if (!s.enabled) return []
  const out: Date[] = []
  for (const base of [new Date(now.getTime() - 86_400_000), now]) {
    const day = jstDay(base)
    const times = isHoliday(s, day) ? s.holiday_times : s.times
    for (const t of times) {
      if (!TIME_RE.test(t)) continue
      const slot = day.midnightMs + (Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5))) * 60_000
      const late = now.getTime() - slot
      if (late >= 0 && late <= graceMin * 60_000) out.push(new Date(slot))
    }
  }
  return out
}

/** 撮った時刻が昼か夜か（日本時間の 6 時〜18 時を昼とする）。基本画像の昼・夜を選ぶのに使う。 */
export function periodOf(at: Date): PatrolPeriod {
  const h = new Date(at.getTime() + JST_MS).getUTCHours()
  return h >= 6 && h < 18 ? 'day' : 'night'
}

/** ポイントごとの所見から、巡回 1 回のまとめの結果を決める。1 つでも異常ありなら異常あり。 */
export function overallResult(findings: ReadonlyArray<PatrolFinding | null>): PatrolFinding {
  if (findings.includes('abnormal')) return 'abnormal'
  if (findings.length === 0 || findings.some((f) => f === 'unknown' || f === null)) return 'unknown'
  return 'normal'
}

/** 確かめる項目を整える（前後の空白を除く・空を除く）。上限を超える・長すぎるものがあれば null。 */
export function normalizeChecks(checks: readonly string[]): string[] | null {
  const out = checks.map((c) => c.trim()).filter((c) => c.length > 0)
  if (out.length > MAX_POINT_CHECKS || out.some((c) => c.length > MAX_CHECK_LEN)) return null
  return out
}

/** 見る場所の枠。絵の左上を (0, 0)・右下を (1, 1) とした割合。 */
export interface PatrolRegion { x: number; y: number; w: number; h: number }
/** 枠の一辺の下限（これより小さい枠は、押し間違いとして受けない）。 */
export const MIN_REGION_SIDE = 0.02

/** 枠を検査して整える（小数 4 桁）。絵からはみ出す・小さすぎる・形の合わないものは null。 */
export function normalizeRegion(r: unknown): PatrolRegion | null {
  if (!r || typeof r !== 'object') return null
  const o = r as Record<string, unknown>
  const v = [o.x, o.y, o.w, o.h]
  if (!v.every((n) => typeof n === 'number' && Number.isFinite(n))) return null
  const [x, y, w, h] = (v as number[]).map((n) => Math.round(n * 10_000) / 10_000)
  if (x < 0 || y < 0 || w < MIN_REGION_SIDE || h < MIN_REGION_SIDE || x + w > 1.0001 || y + h > 1.0001) return null
  return { x, y, w, h }
}

/** 静止画の置き場のキー。テナントを頭に置く（発報の静止画と同じ決まり）。 */
export function shotPath(tenantId: string, runId: string, pointId: string): string {
  return `${tenantId}/patrols/${runId}/${pointId}.jpg`
}
/** 基本画像の置き場のキー。登録し直すたびに別の名前にする（置き場は上書きを許さない）。 */
export function baselinePath(tenantId: string, pointId: string, period: PatrolPeriod, at: Date): string {
  return `${tenantId}/baselines/${pointId}/${period}-${at.getTime()}.jpg`
}

export interface GuardSite { tenantId: string; storeId: string }

/**
 * この施設で「遠隔の巡回」が開いているか。開いていればテナントと施設の ID を返す。
 * テナントの契約と施設のオプションの両方が要る。列が無い・取得に失敗は null（閉じる側）。
 */
export async function guardPatrolSite(svc: SupabaseClient, storeId: string): Promise<GuardSite | null> {
  try {
    const { data, error } = await svc.from('stores').select('tenant_id, opt_guard_patrol').eq('id', storeId).maybeSingle()
    if (error || !data) return null
    const s = data as { tenant_id?: string | null; opt_guard_patrol?: boolean | null }
    if (!s.tenant_id || s.opt_guard_patrol !== true) return null
    if (!(await getGuardOptions(svc, s.tenant_id)).patrol) return null
    return { tenantId: s.tenant_id, storeId }
  } catch {
    return null
  }
}

export const POINT_COLS = 'id, store_id, name, camera_id, ptz_preset, checks, sort, enabled, region'
export interface PointRow {
  id: string; store_id: string; name: string; camera_id: string; ptz_preset: string | null
  checks: string[]; sort: number; enabled: boolean; region: PatrolRegion | null
}

export type StartError = 'no_points' | 'no_edge' | 'not_supported' | 'busy' | 'slot_taken' | 'db_error'

/**
 * 巡回を 1 回始める: 記録を作り、ポイントごとの行を作り、G・VMS へ撮影の指示を出す。
 *
 * - 外したカメラのポイントは撮らない。有効なポイントが 1 つも無ければ始めない。
 * - 撮影中の巡回が残っている施設では始めない（PTZ を取り合わないため）。
 * - 施設の G・VMS が巡回の撮影を名乗っていなければ始めない（not_supported）。
 * - 決めた時刻の巡回は、同じ施設・同じ時刻で 1 回だけ（表の一意の索引で止まる）。
 */
export async function startPatrolRun(
  svc: SupabaseClient,
  site: GuardSite,
  opts: { trigger: 'scheduled' | 'manual'; scheduledFor?: Date; startedBy?: string },
): Promise<{ runId: string; shots: number } | { error: StartError }> {
  const [cams, { data: pts }, { data: busy }] = await Promise.all([
    siteCameras(svc, site.storeId),
    svc.from('guard_patrol_points').select(POINT_COLS).eq('store_id', site.storeId).eq('tenant_id', site.tenantId).eq('enabled', true)
      .order('sort', { ascending: true }).order('created_at', { ascending: true }).limit(MAX_SITE_POINTS),
    svc.from('guard_patrol_runs').select('id').eq('store_id', site.storeId).eq('status', 'capturing').limit(1),
  ])
  if (busy && busy.length > 0) return { error: 'busy' }
  const channel = new Map(cams.cameras.map((c) => [c.id, c.channel]))
  const points = ((pts ?? []) as unknown as PointRow[]).filter((p) => channel.has(p.camera_id))
  if (points.length === 0) return { error: 'no_points' }

  const { data: edges } = cams.edgeIds.length
    ? await svc.from('edge_devices').select('id, last_seen_at, agent_version, capabilities').in('id', cams.edgeIds)
    : { data: [] }
  const all = (edges ?? []) as Array<{ id: string; last_seen_at: string | null; agent_version: string | null; capabilities: string[] | null }>
  if (all.length === 0) return { error: 'no_edge' }
  // 巡回の撮影を名乗っていない G・VMS（版が古い・ライセンスにオプションが無い）へは、指示を出さない。
  // 出しても読み飛ばされ、巡回が「撮影中」のまま 20 分残ってしまう
  const edge = pickPrimaryEdge(all.filter((e) => hasCapability(e, 'guard_patrol')))
  if (!edge?.id) return { error: 'not_supported' }

  const { data: run, error } = await svc.from('guard_patrol_runs').insert({
    tenant_id: site.tenantId, store_id: site.storeId, edge_id: edge.id, trigger: opts.trigger,
    scheduled_for: opts.scheduledFor ? opts.scheduledFor.toISOString() : null,
    started_by: opts.startedBy ?? null, shots_expected: points.length,
  }).select('id').single()
  if (error?.code === '23505') return { error: 'slot_taken' }
  if (error || !run) return { error: 'db_error' }
  const runId = (run as { id: string }).id

  const { error: sErr } = await svc.from('guard_patrol_shots').insert(points.map((p, i) => ({
    run_id: runId, point_id: p.id, tenant_id: site.tenantId, point_name: p.name, camera_id: p.camera_id,
    ptz_preset: p.ptz_preset, checks: p.checks ?? [], sort: i, storage_path: shotPath(site.tenantId, runId, p.id),
    region: normalizeRegion(p.region),
  })))
  const sent = sErr ? { error: 'db_error' } : await enqueueEdgeCommand(svc, edge.id, 'guard_patrol_capture', {
    run_id: runId,
    shots: points.map((p) => ({
      camera_id: p.camera_id, channel: channel.get(p.camera_id)!, point_id: p.id,
      ...(p.ptz_preset ? { ptz_preset: p.ptz_preset } : {}),
    })),
  }, { priority: QUEUE_PRIORITY.patrol, ttlSec: CAPTURE_TTL_SEC })
  if ('error' in sent) {
    // 指示を出せなかった巡回を「撮影中」のまま残さない
    await svc.from('guard_patrol_runs').update({ status: 'failed', captured_at: new Date().toISOString() }).eq('id', runId)
    return { error: 'db_error' }
  }
  return { runId, shots: points.length }
}

export interface PatrolTarget { camera_id: string; point_id: string }
export interface PatrolUpload extends PatrolTarget { url: string }

/**
 * 静止画の送り先を払い出す。待ちの行（指示を出したときに作った行）にだけ返す。
 * 置き場は上書きを許さない。もう置かれている場所は「上げ終えた」に進める（最初の 1 枚を残す）。
 */
export async function issuePatrolUploads(
  svc: SupabaseClient,
  run: { id: string; tenant_id: string },
  targets: PatrolTarget[],
): Promise<PatrolUpload[]> {
  if (targets.length === 0) return []
  const { data } = await svc.from('guard_patrol_shots').select('point_id, camera_id, status, storage_path').eq('run_id', run.id)
  const rows = new Map(((data ?? []) as Array<{ point_id: string; camera_id: string; status: string; storage_path: string }>).map((r) => [r.point_id, r]))
  const seen = new Set<string>()
  const todo = targets.filter((t) => {
    const r = rows.get(t.point_id)
    if (!r || r.camera_id !== t.camera_id || r.status !== 'pending' || seen.has(t.point_id)) return false
    seen.add(t.point_id)
    return true
  })
  const signed = await Promise.all(todo.map(async (t): Promise<PatrolUpload | null> => {
    const { data: s, error } = await svc.storage.from(GUARD_FRAMES_BUCKET).createSignedUploadUrl(rows.get(t.point_id)!.storage_path)
    if (error || !s) {
      if (/exist|duplicate/i.test(error?.message ?? '')) {
        await svc.from('guard_patrol_shots')
          .update({ status: 'completed', captured_at: new Date().toISOString() })
          .eq('run_id', run.id).eq('point_id', t.point_id).eq('status', 'pending')
      }
      return null
    }
    return { camera_id: t.camera_id, point_id: t.point_id, url: s.signedUrl }
  }))
  return signed.filter((u): u is PatrolUpload => u !== null)
}

/**
 * 撮影を締める: 1 枚でも撮れていれば「確認待ち」、1 枚も無ければ「撮れなかった」。
 * 待ちのまま残った行は、時間切れとして「撮れなかった」にする。撮影中の巡回だけを進める（冪等）。
 */
export async function closeCapture(svc: SupabaseClient, runId: string, now: Date = new Date()): Promise<void> {
  await svc.from('guard_patrol_shots').update({ status: 'failed', reason: 'timeout' }).eq('run_id', runId).eq('status', 'pending')
  const { count } = await svc.from('guard_patrol_shots').select('point_id', { count: 'exact', head: true }).eq('run_id', runId).eq('status', 'completed')
  await svc.from('guard_patrol_runs')
    .update({ status: (count ?? 0) > 0 ? 'waiting' : 'failed', captured_at: now.toISOString() })
    .eq('id', runId).eq('status', 'capturing')
}

/** 撮影中のまま時間の過ぎた巡回を締める（G・VMS が止まっていた・指示が届かなかった）。締めた件数を返す。 */
export async function closeStaleCaptures(svc: SupabaseClient, now: Date = new Date()): Promise<number> {
  const { data } = await svc.from('guard_patrol_runs').select('id')
    .eq('status', 'capturing').lt('created_at', new Date(now.getTime() - CAPTURE_STALE_MIN * 60_000).toISOString()).limit(100)
  const ids = ((data ?? []) as Array<{ id: string }>).map((r) => r.id)
  for (const id of ids) await closeCapture(svc, id, now)
  return ids.length
}

/**
 * 時刻の来た施設の巡回を始める。10 分ごとの cron から呼ぶ。
 * 表が無い（migration より先に配備された）ときは、何もしない。
 */
export async function dispatchDuePatrols(svc: SupabaseClient, now: Date = new Date()): Promise<{ started: number; skipped: number; closed: number }> {
  const out = { started: 0, skipped: 0, closed: 0 }
  const { data, error } = await svc.from('guard_patrol_schedules')
    .select('store_id, enabled, times, holiday_weekdays, holiday_dates, holiday_times').eq('enabled', true).limit(2000)
  if (error) return out
  out.closed = await closeStaleCaptures(svc, now)
  for (const row of (data ?? []) as Array<PatrolSchedule & { store_id: string }>) {
    // 猶予の中に時刻が 2 つあっても、新しいほうの 1 回だけ撮る（続けて 2 回撮らない）
    const slot = dueSlots(row, now).sort((a, b) => b.getTime() - a.getTime())[0]
    if (!slot) continue
    const site = await guardPatrolSite(svc, row.store_id)
    if (!site) { out.skipped++; continue }
    const r = await startPatrolRun(svc, site, { trigger: 'scheduled', scheduledFor: slot })
    if ('runId' in r) out.started++
    else if (r.error !== 'slot_taken') out.skipped++
  }
  return out
}
