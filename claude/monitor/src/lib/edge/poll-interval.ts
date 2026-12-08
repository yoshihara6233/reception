/**
 * 指示の問い合わせの間（G・VMS-Cloud 接続仕様 §16・WBS D-2-25・2026-12-08）。
 *
 * G・VMS は `GET /api/edge/commands/next` を 1 秒ごとに叩いていた。指示は普段ほとんど無く、
 * 1 回ごとに関数の起動と観測の記録が課金される（1 拠点 1 日約 6.8 万回・Vercel の費用の 9 割）。
 * **普段は 10 秒・急ぐときだけ 1 秒**にし、間は返事の見出し `X-GVMS-Poll-Interval`（ミリ秒）で伝える。
 *
 * 急ぐのは、拠点ごとの期限 `edge_devices.poll_fast_until` が今より先のときと、動いている遠隔視聴が
 * あるとき。期限は人が待つ操作（拠点の画面を開いている・画面の操作・診断・遠隔視聴の開始）で
 * 「今 + 90 秒」へ延ばす。BCP・アラーム・巡回など裏で動く指示では延ばさない（10 秒以内に取られれば足りる）。
 *
 * 見出しを読まない古い G・VMS は 1 秒ごとのまま、見出しの無い古いクラウドと組んだ新しい G・VMS も
 * 1 秒ごとのままなので、どちらを先に入れても壊れない。
 */
import type { SupabaseClient } from '@supabase/supabase-js'

export const POLL_INTERVAL_HEADER = 'X-GVMS-Poll-Interval'
/** 急ぐときの間（ミリ秒） */
export const POLL_FAST_MS = 1_000
/** 普段の間（ミリ秒） */
export const POLL_IDLE_MS = 10_000
/** 急ぎの期限の長さ。画面の合図（30 秒ごと）の 3 回分 */
export const POLL_FAST_WINDOW_MS = 90_000

/** 次の問い合わせまでの間（ミリ秒）。 */
export function pollIntervalMs(
  fastUntil: string | null | undefined,
  activeVideo: boolean,
  now: number = Date.now(),
): number {
  if (activeVideo) return POLL_FAST_MS
  const until = fastUntil ? Date.parse(fastUntil) : NaN
  return Number.isFinite(until) && until > now ? POLL_FAST_MS : POLL_IDLE_MS
}

/** 返事に付ける見出し。 */
export function pollIntervalHeaders(ms: number): Record<string, string> {
  return { [POLL_INTERVAL_HEADER]: String(ms), 'Cache-Control': 'no-store' }
}

/**
 * 拠点の急ぎの期限を「今 + 90 秒」へ延ばす（すでに先なら縮めない）。
 * service role のクライアントで呼ぶ。失敗しても呼び側の処理は止めない
 * （期限は費用を下げるための工夫で、指示そのものは次の問い合わせで必ず届く）。
 */
export async function extendPollFast(svc: SupabaseClient, edgeId: string, now: number = Date.now()): Promise<void> {
  const until = new Date(now + POLL_FAST_WINDOW_MS).toISOString()
  try {
    const { error } = await svc
      .from('edge_devices')
      .update({ poll_fast_until: until })
      .eq('id', edgeId)
      .or(`poll_fast_until.is.null,poll_fast_until.lt.${until}`)
    if (error) console.error('[poll-interval] extend failed', error.message)
  } catch (e) {
    console.error('[poll-interval] extend failed', e instanceof Error ? e.message : String(e))
  }
}
