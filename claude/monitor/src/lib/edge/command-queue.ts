/**
 * 拠点への指示の列（接続仕様 §17.5・G・VMS の WBS D-2-28・2026-12-16）。
 *
 * いままでの指示は edge_devices.pending_command の 1 枠だけで、埋まっていると書き手によって
 * 上書き・見送り・断るのどれかになる。警備の映像（§17）の指示は、枠を取り合わないよう
 * 表 edge_command_queue に入れる。**1 枠はそのまま残し、いまある書き手は触らない。**
 *
 * 受け渡しの順は GET /api/edge/commands/next が決める: 1 枠 → この列 → 遠隔視聴。
 * 拠点から見た形（1 回に 1 件・{ action, request_id, ... }・無ければ 204）は変わらない。
 *
 * 渡したのに拠点が受け取れなかった（返事が途中で切れた）指示は、渡し直さない。1 枠と同じ扱い
 * （枠は読んだ時点で空にする）。要る指示は、書き手が結果（status）を見てやり直す。
 */
import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'

/** 優先度。小さいほど先に渡す。間は後から足せるよう空けてある。 */
export const QUEUE_PRIORITY = {
  /** 発報の確認にかかわる指示（設定の取り直し・発報の確認中の PTZ） */
  alarm: 10,
  /** 裏で動く証跡の指示 */
  evidence: 30,
  /** 巡回の撮影 */
  patrol: 40,
  normal: 50,
} as const

/** 指示の名前の形。表の CHECK と同じ式。 */
const ACTION_RE = /^[a-z][a-z0-9_]{0,63}$/
/** 待ちの期限の既定と上限（秒）。期限を過ぎた指示は渡さない。 */
export const QUEUE_TTL_DEFAULT_SEC = 600
export const QUEUE_TTL_MAX_SEC = 86_400

export type QueuedCommand = { action: string; request_id: string } & Record<string, unknown>

/** 表が無い（migration より先に配備された）ときの DB の誤り。指示の受け渡しを止めないために見分ける。 */
export function isMissingQueueTable(err: { code?: string } | null | undefined): boolean {
  return err?.code === '42P01' || err?.code === 'PGRST205'
}

/**
 * 指示を列に入れる。返り値は request_id（結果の突き合わせに使う）。
 * body に request_id・action があっても、ここで決めた値で上書きする。
 */
export async function enqueueEdgeCommand(
  svc: SupabaseClient,
  edgeId: string,
  action: string,
  body: Record<string, unknown> = {},
  opts: { priority?: number; ttlSec?: number; now?: Date } = {},
): Promise<{ requestId: string } | { error: string }> {
  if (!ACTION_RE.test(action)) return { error: 'invalid_action' }
  const requestId = randomUUID()
  const ttl = Math.min(Math.max(opts.ttlSec ?? QUEUE_TTL_DEFAULT_SEC, 1), QUEUE_TTL_MAX_SEC)
  const now = opts.now ?? new Date()
  const { error } = await svc.from('edge_command_queue').insert({
    id: requestId,
    edge_id: edgeId,
    priority: opts.priority ?? QUEUE_PRIORITY.normal,
    action,
    command: { ...body, action, request_id: requestId },
    expires_at: new Date(now.getTime() + ttl * 1000).toISOString(),
  })
  if (error) return { error: error.code ?? 'db_error' }
  return { requestId }
}

/**
 * この拠点の待ちの指示を 1 件取り出し、「渡した」にする。無ければ null。
 *
 * 2 つの問い合わせが同時に来ても同じ指示を 2 度渡さないよう、「待ちのままなら渡したにする」を
 * 条件付きの更新で行い、取れなかったら次の候補へ進む（候補は 3 件まで見る）。
 * 表が無いときは null（指示の受け渡しを止めない）。
 */
export async function claimNextQueued(
  svc: SupabaseClient,
  edgeId: string,
  now: Date = new Date(),
): Promise<QueuedCommand | null> {
  const nowIso = now.toISOString()
  const { data: rows, error } = await svc
    .from('edge_command_queue')
    .select('id, action, command')
    .eq('edge_id', edgeId)
    .eq('status', 'queued')
    .gt('expires_at', nowIso)
    .order('priority', { ascending: true })
    .order('created_at', { ascending: true })
    .limit(3)
  if (error) {
    if (!isMissingQueueTable(error)) {
      console.error('[edge/command-queue] 待ちの指示を読めませんでした', { code: error.code })
    }
    return null
  }
  for (const row of (rows ?? []) as Array<{ id: string; action: string; command: unknown }>) {
    const { data: claimed, error: upErr } = await svc
      .from('edge_command_queue')
      .update({ status: 'sent', sent_at: nowIso })
      .eq('id', row.id)
      .eq('status', 'queued')
      .select('id')
    if (upErr) {
      console.error('[edge/command-queue] 指示を渡した印を付けられませんでした', { code: upErr.code })
      return null
    }
    if (!claimed || claimed.length === 0) continue // ほかの問い合わせが先に取った
    const body = (row.command && typeof row.command === 'object' ? row.command : {}) as Record<string, unknown>
    // 表の列を正とする（command の中の action・request_id が食い違っていても、列の値で渡す）
    return { ...body, action: row.action, request_id: row.id }
  }
  return null
}

/** 拠点が返した結果を列に写す。列の指示でなければ 0 行一致で素通り（冪等）。 */
export async function finishQueued(
  svc: SupabaseClient,
  edgeId: string,
  requestId: string,
  ok: boolean,
  errMsg: string | null,
  now: Date = new Date(),
): Promise<void> {
  const { error } = await svc
    .from('edge_command_queue')
    .update({ status: ok ? 'done' : 'failed', done_at: now.toISOString(), error: ok ? null : errMsg })
    .eq('id', requestId)
    .eq('edge_id', edgeId)
    .eq('status', 'sent')
  if (error && !isMissingQueueTable(error)) {
    console.error('[edge/command-queue] 結果を写せませんでした', { code: error.code })
  }
}

/**
 * 掃除: 期限を過ぎた待ちを expired にし、days 日より古い行を消す。日次の cron から呼ぶ。
 * 受領の記録（edge_command_runs）と同じ 14 日が既定。
 */
export async function pruneQueue(svc: SupabaseClient, days = 14, now: Date = new Date()): Promise<void> {
  const nowIso = now.toISOString()
  const { error: expErr } = await svc
    .from('edge_command_queue')
    .update({ status: 'expired' })
    .eq('status', 'queued')
    .lte('expires_at', nowIso)
  if (expErr && !isMissingQueueTable(expErr)) console.error('[edge/command-queue] 期限切れの印を付けられませんでした', { code: expErr.code })
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString()
  const { error: delErr } = await svc.from('edge_command_queue').delete().lt('created_at', cutoff)
  if (delErr && !isMissingQueueTable(delErr)) console.error('[edge/command-queue] 古い行を消せませんでした', { code: delErr.code })
}
