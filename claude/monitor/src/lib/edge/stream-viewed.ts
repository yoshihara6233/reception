/**
 * グリッド・静止画ライブが「見られている」ことを G・VMS へ伝える（接続仕様 §16.5・WBS D-2-25・2026-12-10）。
 *
 * G・VMS は start_grid / start_live を受けると、止める指示（stop_grid / stop_stream）が来るまで画像を送り続ける。
 * 止める指示は画面を閉じるときにしか送られず、**タブを閉じる・ページごと移ると届かない**。2026-12-08 の検証機では
 * 誰も見ていないのに約 38 時間、2 秒ごとに送り続けた（1 日約 4.3 万回の R2 への PUT と、拠点の上りの回線）。
 *
 * 画面が画像を取りに来るたびに `edge_devices.stream_viewed_until` を「今 + 90 秒」へ延ばし、指示の問い合わせ
 * （commands/next）の返事に見出し `X-GVMS-Stream-Viewed: 1 | 0` を付ける。G・VMS は「0」が 2 分続けば送信を止める。
 * 開きっぱなしの監視室の画面も画像を取りに来るので止まらない。見出しを返さない古いクラウドと組んだ G・VMS は
 * 今までどおり止めない。
 *
 * 画面は 1〜2 秒ごとに画像を取りに来るので、DB への書き込みはインスタンスごとに 30 秒に 1 回までにする。
 */
import type { SupabaseClient } from '@supabase/supabase-js'

export const STREAM_VIEWED_HEADER = 'X-GVMS-Stream-Viewed'
/** 見られている期限の長さ */
export const STREAM_VIEW_WINDOW_MS = 90_000
/** 同じ拠点の期限を書き直す最短の間（インスタンスごと） */
export const STREAM_VIEW_WRITE_EVERY_MS = 30_000

const lastWrite = new Map<string, number>()

/** 試験用: 書き込みの間引きの記録を消す。 */
export function resetStreamViewedThrottle(): void {
  lastWrite.clear()
}

/**
 * 画面が画像を取りに来たことを記録する。service role のクライアントで呼ぶ。
 * 30 秒以内に同じ拠点を書いていれば何もしない。失敗しても投げない（画像の配信を止めない）。
 */
export async function noteStreamViewed(svc: SupabaseClient, edgeId: string, now: number = Date.now()): Promise<void> {
  const prev = lastWrite.get(edgeId)
  if (prev !== undefined && now - prev < STREAM_VIEW_WRITE_EVERY_MS) return
  lastWrite.set(edgeId, now)
  if (lastWrite.size > 5_000) lastWrite.clear() // 長く動くインスタンスで膨らませない
  try {
    const { error } = await svc
      .from('edge_devices')
      .update({ stream_viewed_until: new Date(now + STREAM_VIEW_WINDOW_MS).toISOString() })
      .eq('id', edgeId)
    if (error) console.error('[stream-viewed] note failed', error.message)
  } catch (e) {
    console.error('[stream-viewed] note failed', e instanceof Error ? e.message : String(e))
  }
}

/** 見出しの値。期限が今より先なら '1'、ほかは '0'。 */
export function streamViewedValue(viewedUntil: string | null | undefined, now: number = Date.now()): '1' | '0' {
  const until = viewedUntil ? Date.parse(viewedUntil) : NaN
  return Number.isFinite(until) && until > now ? '1' : '0'
}
