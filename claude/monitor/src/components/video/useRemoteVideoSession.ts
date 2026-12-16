'use client'

/**
 * 遠隔視聴のセッションを開いて、再生できるようになるまでを見張る（GVMS_CLOUD_SPEC §5.1・§5.2.2）。
 *
 *   1. POST /api/video/sessions でセッションを開く
 *   2. GET /api/video/sessions/<id> を見張って、プレイリストが届く（ready）のを待つ。
 *      **hls.js は 404 を取り直さない**ので、届く前に再生を始めない。
 *      見張りの間隔は始めの 5 秒は 250 ms、10 秒までは 500 ms、以後 1 秒（startPollDelayMs）。
 *      1 秒ごとだと届いてから気付くまで平均 0.5 秒待っていた（2026-09-29 の計測）
 *   3. 再生中も 10 秒ごとに GET する。これが画面の生存の合図で、途切れるとクラウドは
 *      拠点へ stop_video を渡す（閉じたのに送り続けさせない）
 *   4. 画面を閉じたら DELETE（ページを離れるときも keepalive で送る）
 *
 * SFU（§5.4）は、拠点が送り始める**前から** ready になり、購読専用のトークン（livekit）が届く。
 * 画面は先に部屋へ入って拠点の映像を待つ（拠点の WHIP の交渉と並べる）。映像は LiveKit へ
 * つなぐ側（live-remote-sfu-mode.tsx）が受ける。見張りと停止はここで共通。
 * SFU は ready の時点ではまだ映っていないので、開始から START_TIMEOUT_MS までは 1 秒ごとに
 * 見張りを続ける（拠点が送り出しに失敗した報告 §5.5 をすぐ画面へ出すため）。
 *
 * 失敗は §5.1 の値で返す。busy / bandwidth / codec_unsupported は fallback=true で、
 * 呼び出し側が静止画ライブへ戻す。
 *
 * 回線が一時的に切れたときの自動の再接続は呼び出し側（useAutoReconnect）が attempt を進めて行う。
 * attempt が変わるとここの後始末が前のセッションを DELETE するので、やり直しで視聴は増えない。
 * 圏外で DELETE が届かなくても、次の POST でクラウドが同じ利用者・同じカメラの古いセッションを
 * 止める（api/video/sessions の POST）。
 */
import { useEffect, useState } from 'react'
import {
  START_POLL_SLOW_MS, VIEWER_KEEPALIVE_MS, shouldFallbackToJpeg, startPollDelayMs, type VideoState,
} from '@/lib/video/session-logic'

export interface RemoteVideoRequest {
  cameraId: string
  kind: 'hls_live' | 'hls_vod' | 'sfu'
  from?: string
  to?: string
}

export type RemotePhase = 'starting' | 'playing' | 'ended' | 'failed'

export interface RemoteFailure {
  /**
   * §5.1 の値、または timeout / stopped / not_supported / storage_unavailable / sfu_unavailable /
   * network（クラウドへ届かない）/ request_rejected（開始の要求が 4xx で断られた）
   */
  code: string
  fallback: boolean
}

export interface LiveKitJoin { url: string; room: string; token: string }

interface StatusResp {
  state: VideoState
  error: string | null
  ready: boolean
  livekit?: LiveKitJoin
}

/** 開始の指示から映像が届くまで待つ上限。受け入れ基準は 10 秒以内（§7-1・§7-2）。余裕を見て 25 秒。 */
export const START_TIMEOUT_MS = 25_000

/**
 * セッションを開く口と、様子・停止・HLS の口の頭。既定は利用者の視聴（/api/video/sessions）。
 * 警備システムの管制の席は、席の鍵と社員番号で入る別の口を渡す（中身の形は同じ）。
 */
export interface RemoteVideoEndpoint { open: string; base: string }
const USER_ENDPOINT: RemoteVideoEndpoint = { open: '/api/video/sessions', base: '/api/video/sessions' }

function stopSession(base: string, id: string): void {
  void fetch(`${base}/${id}`, { method: 'DELETE', keepalive: true }).catch(() => {})
}

/**
 * @param attempt 変えると開き直す（再試行・録画再生の時刻の指定し直し）。
 */
interface SessionView {
  phase: RemotePhase
  src: string | null
  /** SFU のときだけ。最初に届いたものを持ち続ける（取り直すたびにつなぎ直さない） */
  livekit: LiveKitJoin | null
  failure: RemoteFailure | null
  /**
   * 見始めの内訳（この開き直しの始まりからの ms）。初表示までの時間の計測（ttff）に添えて、
   * どこで時間を使ったかを後から追えるようにする。
   *  - sessionMs: セッションが開けた（POST の応答）
   *  - readyMs: 再生を始められると分かった（HLS はプレイリストが届いた・SFU は部屋へ入れる）
   */
  timing: { sessionMs: number | null; readyMs: number | null }
}

const STARTING: SessionView = {
  phase: 'starting', src: null, livekit: null, failure: null, timing: { sessionMs: null, readyMs: null },
}

export function useRemoteVideoSession(req: RemoteVideoRequest, attempt: number, endpoint: RemoteVideoEndpoint = USER_ENDPOINT): SessionView {
  const { cameraId, kind, from, to } = req
  const { open: openUrl, base } = endpoint
  // 状態は「どの要求のものか」と一緒に持つ。開き直したら古い状態は読まない
  // （効果の中で同期的に初期化しない＝描画を連鎖させない）
  const key = `${openUrl}|${cameraId}|${kind}|${from ?? ''}|${to ?? ''}|${attempt}`
  const [state, setState] = useState<{ key: string } & SessionView>({ key, ...STARTING })

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let sessionId: string | null = null
    let sessionMs: number | null = null
    const startedAt = Date.now()
    const update = (patch: Partial<SessionView>) => {
      if (cancelled) return
      setState((prev) => ({ ...(prev.key === key ? prev : { key, ...STARTING }), ...patch }))
    }

    const fail = (code: string, fallback = shouldFallbackToJpeg(code)) => {
      update({ failure: { code, fallback }, phase: 'failed', src: null })
    }

    const poll = async (ready: boolean) => {
      if (cancelled || !sessionId) return
      let s: StatusResp | null = null
      try {
        const r = await fetch(`${base}/${sessionId}`, { cache: 'no-store' })
        if (r.ok) s = await r.json() as StatusResp
      } catch { /* 一時的な失敗は次の周期で取り直す */ }
      if (cancelled) return

      if (s?.state === 'error') return fail(s.error ?? 'internal')
      if (s?.state === 'stopped') return fail('stopped', false)
      if (!ready) {
        if (s?.ready && kind === 'sfu') {
          if (!s.livekit) return fail('internal', false)
          update({ livekit: s.livekit, phase: 'playing', timing: { sessionMs, readyMs: Date.now() - startedAt } })
          timer = setTimeout(() => void poll(true), keepaliveDelay())
          return
        }
        if (s?.ready) {
          update({
            src: `${base}/${sessionId}/hls/index.m3u8`,
            phase: s.state === 'ended' ? 'ended' : 'playing',
            timing: { sessionMs, readyMs: Date.now() - startedAt },
          })
          timer = setTimeout(() => void poll(true), keepaliveDelay())
          return
        }
        if (s?.state === 'ended') return fail('no_recording', false)
        const elapsed = Date.now() - startedAt
        if (elapsed > START_TIMEOUT_MS) return fail('timeout', false)
        timer = setTimeout(() => void poll(false), startPollDelayMs(elapsed))
        return
      }
      if (s?.state === 'ended') update({ phase: 'ended' })
      timer = setTimeout(() => void poll(true), keepaliveDelay())
    }

    /**
     * 再生を始めてからの見張りの間隔。SFU は ready の時点ではまだ映っていない（先に部屋へ
     * 入っただけ）ので、開始の待ちの上限までは 1 秒ごとに見て、拠点の失敗の報告を早く拾う。
     */
    const keepaliveDelay = () =>
      kind === 'sfu' && Date.now() - startedAt < START_TIMEOUT_MS ? START_POLL_SLOW_MS : VIEWER_KEEPALIVE_MS

    void (async () => {
      try {
        const r = await fetch(openUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ camera_id: cameraId, kind, from, to }),
        })
        const j = await r.json().catch(() => null) as { id?: string; error?: string } | null
        if (!r.ok || !j?.id) {
          // 名乗りが消えた・置き場が未設定: 静止画ライブで見られるので戻す
          if (j?.error === 'not_supported' || j?.error === 'storage_unavailable' || j?.error === 'sfu_unavailable') {
            return fail(j.error, true)
          }
          // 契約の同時視聴の上限 (429)。やり直しても同じなので、文を出して止める
          if (j?.error === 'session_limit_reached') return fail('session_limit', false)
          // 5xx（クラウドの一時的な失敗・中継の 502/504）は自動の再接続でやり直す。
          // 4xx（ログイン切れ・カメラが無い・範囲の誤り）はやり直しても変わらない
          return fail(r.status >= 500 ? 'internal' : 'request_rejected', false)
        }
        if (cancelled) { stopSession(base, j.id); return }
        sessionId = j.id
        sessionMs = Date.now() - startedAt
        void poll(false)
      } catch {
        // 手元の回線が切れていてクラウドへ届かない（圏外・機内モード）
        fail('network', false)
      }
    })()

    const onPageHide = () => { if (sessionId) stopSession(base, sessionId) }
    window.addEventListener('pagehide', onPageHide)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      window.removeEventListener('pagehide', onPageHide)
      if (sessionId) stopSession(base, sessionId)
    }
  }, [key, cameraId, kind, from, to, openUrl, base])

  return state.key === key ? state : STARTING
}
