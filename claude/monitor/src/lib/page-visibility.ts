/**
 * 画面が裏に回っている間は、拠点の画像 (グリッド・静止画ライブ) を取りに行かない (接続仕様 §16.5・2026-12-10)。
 *
 * クラウドは画面が画像を取りに来るたびに「見られている期限」を延ばし、G・VMS は見られていない状態が 2 分
 * 続けば送信を止める。ところが裏に回ったタブもブラウザの間引き (1 分に 1 回) で画像を取りに来るので、
 * 誰も見ていないのに「見られている」と数え、送信が止まらなかった (12/10 の検証機・別の端末で開いたまま)。
 * 裏に回ったら取りに行くのを休み、表に戻ったら再開する。長く裏にいた後は G・VMS が送信を止めているので、
 * 呼び側で開始の指示 (start_grid / start_live) を送り直す。
 */

/** これより長く裏にいたら、表に戻ったときに開始の指示を送り直す */
export const RESTART_AFTER_HIDDEN_MS = 60_000

export function isPageHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

/**
 * 画面が裏から表に戻ったら cb(裏にいた ms) を呼ぶ。外すための関数を返す。
 */
export function watchPageReturn(cb: (hiddenMs: number) => void): () => void {
  if (typeof document === 'undefined') return () => {}
  let hiddenAt = isPageHidden() ? Date.now() : 0
  const onChange = () => {
    if (isPageHidden()) {
      if (!hiddenAt) hiddenAt = Date.now()
      return
    }
    if (!hiddenAt) return
    const ms = Date.now() - hiddenAt
    hiddenAt = 0
    cb(ms)
  }
  document.addEventListener('visibilitychange', onChange)
  return () => document.removeEventListener('visibilitychange', onChange)
}
