'use client'
/**
 * 拠点の画面が開いている合図（G・VMS-Cloud 接続仕様 §16.1・WBS D-2-25）。
 *
 * G・VMS は普段 10 秒ごとに指示を問い合わせる。人が「ライブを見る」などを押してから映るまでを
 * 今までと同じ速さに保つため、急ぐ指示を出せる画面（拠点の画面・ライブ・録画の再生）は、
 * 開いている間 30 秒ごとに POST /api/edges/[id]/attention を呼び、問い合わせを 1 秒ごとへ切り替える。
 *
 * **タブが見えていて、5 分以内に操作があるときだけ呼ぶ。** 監視室で開きっぱなしの画面が
 * ずっと急ぎにして費用を戻さないため。タブが見えるようになった・操作が戻ったときはすぐ呼ぶ。
 * 失敗は黙って捨てる（合図が届かなくても、問い合わせが 10 秒ごとのままになるだけ）。
 */
import { useEffect } from 'react'

const BEAT_MS = 30_000
const IDLE_MS = 5 * 60_000
const ACTIVITY = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const

export function usePollAttention(edgeId: string | null | undefined): void {
  useEffect(() => {
    if (!edgeId) return
    let lastActivity = Date.now()
    let lastSent = 0
    const send = () => {
      if (document.visibilityState !== 'visible') return
      if (Date.now() - lastActivity > IDLE_MS) return
      lastSent = Date.now()
      fetch(`/api/edges/${encodeURIComponent(edgeId)}/attention`, { method: 'POST', keepalive: true }).catch(() => {})
    }
    const onActivity = () => {
      const idleBefore = Date.now() - lastActivity > IDLE_MS
      lastActivity = Date.now()
      // 長く操作が無かった後の最初の操作は、30 秒を待たずに合図する
      if (idleBefore || Date.now() - lastSent > BEAT_MS) send()
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') send()
    }
    send()
    const timer = setInterval(send, BEAT_MS)
    for (const ev of ACTIVITY) window.addEventListener(ev, onActivity, { passive: true })
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      for (const ev of ACTIVITY) window.removeEventListener(ev, onActivity)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [edgeId])
}
