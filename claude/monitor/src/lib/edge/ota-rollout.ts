/**
 * 順送りの自動更新の進み具合の申告（NVMS/docs/GVMS_CLOUD_SPEC.md §15・WBS E-4-8）。
 *
 * サーバが 2 台以上の拠点は、クラウドから降りてきた更新を 1 台ずつ空にしてから当てる。
 * その進み具合を heartbeat の ota_rollout で受け、拠点の詳細に出す。
 * 守ること（§15.2）:
 *  - **形の崩れた ota_rollout で heartbeat を拒否しない。** 読めなければ null（＝申告なし）。
 *  - 保存するのは決めた項目だけ（拠点が余分な項目を送っても写さない）。
 */

export const CAP_OTA_ROLLOUT = 'ota_rollout'

export type OtaRolloutState = 'running' | 'done' | 'failed'
export type OtaRolloutPhase = 'drain' | 'empty' | 'apply' | 'settle'

/** 判断待ちの種類（§15.4）。知らない値も拒否せずそのまま持つ（言葉は汎用に落とす）。 */
export type OtaRolloutPauseKind = 'drain' | 'return' | 'apply' | 'precheck'
/** 拠点の画面で選べる判断。クラウドからは送らない（§15.2）。 */
export type OtaRolloutPauseAction = 'extend' | 'force' | 'retry' | 'abort'

export interface OtaRolloutPause {
  kind: string
  reason?: string
  actions: OtaRolloutPauseAction[]
  decide_by?: string
}

export interface OtaRolloutStatus {
  version: string
  state: OtaRolloutState
  phase?: OtaRolloutPhase
  node?: string
  done: number
  total: number
  message?: string
  started_at?: string
  updated_at?: string
  /** 判断待ち（running のときだけ・§15.4） */
  paused?: OtaRolloutPause
}

const STATES: readonly OtaRolloutState[] = ['running', 'done', 'failed']
const PHASES: readonly OtaRolloutPhase[] = ['drain', 'empty', 'apply', 'settle']
export const MAX_OTA_ROLLOUT_NODES = 64
export const MAX_OTA_ROLLOUT_MESSAGE = 500
const PAUSE_ACTIONS: readonly OtaRolloutPauseAction[] = ['extend', 'force', 'retry', 'abort']

const str = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.length > 0 ? v.slice(0, max) : null
const time = (v: unknown): string | null => {
  const s = str(v, 40)
  return s && !Number.isNaN(Date.parse(s)) ? s : null
}

/** 判断待ちを整える。kind が読めなければ null（＝判断待ちを省くだけ・申告全体は捨てない）。 */
function sanitizePause(input: unknown): OtaRolloutPause | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const o = input as Record<string, unknown>
  const kind = str(o.kind, 32)
  if (!kind) return null
  const actions = Array.isArray(o.actions)
    ? PAUSE_ACTIONS.filter((a) => (o.actions as unknown[]).includes(a))
    : []
  const out: OtaRolloutPause = { kind, actions }
  const reason = str(o.reason, MAX_OTA_ROLLOUT_MESSAGE)
  if (reason) out.reason = reason
  const decideBy = time(o.decide_by)
  if (decideBy) out.decide_by = decideBy
  return out
}

/** heartbeat の ota_rollout を保存できる形に整える。読めなければ null（＝申告なし）。 */
export function sanitizeOtaRollout(input: unknown): OtaRolloutStatus | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const o = input as Record<string, unknown>
  const version = str(o.version, 64)
  const state = STATES.find((s) => s === o.state)
  const total = typeof o.total === 'number' && Number.isInteger(o.total) ? o.total : 0
  if (!version || !state || total < 1 || total > MAX_OTA_ROLLOUT_NODES) return null
  const doneRaw = typeof o.done === 'number' && Number.isInteger(o.done) ? o.done : 0
  const out: OtaRolloutStatus = { version, state, done: Math.min(Math.max(doneRaw, 0), total), total }
  const phase = PHASES.find((p) => p === o.phase)
  if (state === 'running' && phase) out.phase = phase
  const node = str(o.node, 64)
  if (node && state !== 'done') out.node = node
  const message = str(o.message, MAX_OTA_ROLLOUT_MESSAGE)
  if (message && state === 'failed') out.message = message
  const started = time(o.started_at)
  if (started) out.started_at = started
  const updated = time(o.updated_at)
  if (updated) out.updated_at = updated
  // 判断待ちは進行中のときだけ（done・failed に残っていたら捨てる）
  const paused = state === 'running' ? sanitizePause(o.paused) : null
  if (paused) out.paused = paused
  return out
}

const PHASE_LABEL: Record<OtaRolloutPhase, string> = {
  drain: 'カメラを他のサーバへ移しています',
  empty: 'カメラが移り終わるのを待っています',
  apply: '入れ替えています',
  settle: 'カメラを戻して落ち着くのを待っています',
}

const PAUSE_KIND_LABEL: Record<OtaRolloutPauseKind, string> = {
  drain: 'カメラを他のサーバへ移しきれません',
  return: 'カメラが元のサーバへ戻りません',
  apply: '入れ替えられません',
  precheck: '始める前の点検で、移せないかもしれないカメラが見つかりました',
}

const PAUSE_ACTION_LABEL: Record<OtaRolloutPauseAction, string> = {
  extend: '延ばす',
  force: '進める',
  retry: 'やり直す',
  abort: 'やめる',
}

export const OTA_ROLLOUT_PAUSE_GUIDE = '拠点の画面（設定 › 基本 › バージョンアップ）で選んでください。'

const jst = (iso: string) =>
  new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

export interface OtaRolloutView {
  tone: 'running' | 'paused' | 'done' | 'failed'
  /** 札に出す短い言葉 */
  badge: string
  /** 1 行の説明 */
  text: string
  /** 止めた理由（failed）・判断待ちの理由（paused） */
  detail: string | null
  /** 判断待ちの案内（期限・選べる判断・どこで選ぶか）。paused のときだけ */
  guide: string | null
}

/** 画面に出す言葉。判定はここ 1 か所に置く（詳細と一覧でずれないように）。 */
export function otaRolloutView(st: OtaRolloutStatus): OtaRolloutView {
  const n = (v: number) => v.toLocaleString('ja-JP')
  if (st.state === 'done') {
    return { tone: 'done', badge: '1 台ずつ更新 完了', text: `版 ${st.version} へ ${n(st.total)} 台を 1 台ずつ更新しました。`, detail: null, guide: null }
  }
  if (st.state === 'failed') {
    return {
      tone: 'failed',
      badge: '1 台ずつ更新 停止',
      text: `版 ${st.version} への更新を${st.node ? ` ${st.node} で` : ''}止めました（${n(st.done)} / ${n(st.total)} 台が更新済み）。残りのサーバは前の版のままです。`,
      detail: st.message ?? null,
      guide: null,
    }
  }
  const current = Math.min(st.done + 1, st.total)
  const where = `${n(st.total)} 台中 ${n(current)} 台目${st.node ? `（${st.node}）` : ''}`
  if (st.paused) {
    const p = st.paused
    const what = PAUSE_KIND_LABEL[p.kind as OtaRolloutPauseKind] ?? '続けてよいか確認が要ります'
    const choices = p.actions.map((a) => PAUSE_ACTION_LABEL[a]).join('・')
    const guide = [
      p.decide_by ? `${jst(p.decide_by)} までに選ばれなければ、拠点が更新をやめて元に戻します。` : null,
      choices ? `選べる判断: ${choices}。` : null,
      OTA_ROLLOUT_PAUSE_GUIDE,
    ].filter(Boolean).join('')
    return {
      tone: 'paused',
      badge: `1 台ずつ更新 判断待ち ${n(st.done)} / ${n(st.total)} 台`,
      text: `版 ${st.version} への更新が判断待ちです。${where}: ${what}。`,
      detail: p.reason ?? null,
      guide,
    }
  }
  const what = st.phase ? PHASE_LABEL[st.phase] : '進めています'
  return {
    tone: 'running',
    badge: `1 台ずつ更新中 ${n(st.done)} / ${n(st.total)} 台`,
    text: `版 ${st.version} へ更新中です。${where}: ${what}。`,
    detail: null,
    guide: null,
  }
}
