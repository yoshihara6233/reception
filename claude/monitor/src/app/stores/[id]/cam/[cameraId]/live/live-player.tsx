'use client'

/**
 * Single-camera live view — dual-mode player.
 *
 * Modes
 * ─────
 * **iframe (smooth)**  — Frigate's built-in MSE/WebRTC live UI, embedded in
 *   an <iframe>. ~1-2 s latency, 25 fps. Requires the browser to reach the
 *   recorder over the LAN, so it only works when `liveIframeUrl` is set
 *   (see `recorders.live_host`) and is fragile under network congestion
 *   because it streams continuous video.
 *
 * **jpeg (lightweight)** — the original F13 flow: edge-agent uploads
 *   per-camera snapshot.jpg to Supabase Storage every ~1 s, browser polls.
 *   ~2-3 s latency, 1 fps, but ROBUST under congestion (small payloads,
 *   drops frames gracefully). This is the BCP-friendly mode the user
 *   explicitly asked us to keep available.
 *
 * Selection
 * ─────────
 *  - Default: iframe if liveIframeUrl present, else jpeg.
 *  - User toggle in the toolbar persists to localStorage per camera.
 *  - iframe onerror → auto-fall back to jpeg with a banner.
 *
 * F74/F75 stop_stream race handling stays only in jpeg mode (edge-agent
 * commands are irrelevant when the browser streams direct from the NVR).
 */

import { useEffect, useRef, useState, type ReactNode } from 'react'
import dynamic from 'next/dynamic'
import Hls from 'hls.js'
import { cancelPendingStop, scheduleStop } from '@/lib/edge-stop-registry'
import { FrameAgeBadge, useFrameAge } from '@/components/video/FrameAgeBadge'
import { SaveJpegButton } from '@/components/SaveJpegButton'
import { TriangleAlert } from 'lucide-react'
import { describeVideoError } from '@/lib/video/session-logic'
import { acceptStartedSession, endOnPageHide, endViewingSession, startViewingHeartbeat } from '@/lib/viewing-session'
import LivePlaybackBar from './live-playback-bar'
import { usePollAttention } from '@/components/video/usePollAttention'
import { RESTART_AFTER_HIDDEN_MS, isPageHidden, watchPageReturn } from '@/lib/page-visibility'

// SFU(LiveKit)購読モードは遅延読込（未使用時 livekit-client をバンドルに載せない・SSR不可）。
const LiveKitMode = dynamic(() => import('./live-livekit-mode'), { ssr: false })
// G・VMS の拠点の遠隔ライブ（HLS）。拠点が hls_live を名乗るときだけ使う。
const RemoteHlsLiveMode = dynamic(() => import('./live-remote-hls-mode'), { ssr: false })
// G・VMS の拠点の遠隔ライブ（SFU・§5.4）。拠点が sfu を名乗るときだけ使う。
const RemoteSfuLiveMode = dynamic(() => import('./live-remote-sfu-mode'), { ssr: false })

// Floor between snapshot frames. Polling is onLoad-driven (the next fetch
// starts only after the current frame settles), so this is just a small gap
// to avoid hammering — NOT a fixed interval. A fixed 1s interval cancelled
// every in-flight request because the snapshot route round-trips to Supabase
// (getUser + Storage) and routinely takes >1s.
const FRAME_GAP_MS = 400
const ERROR_THRESHOLD = 5
const STOP_DELAY_MS = 300

// MJPEG/スナップの帯域自動劣化（回線細時に軽量化）。フレーム取得が遅いほど
// 取得間隔を段階的に広げ(=fps低下=帯域減)、回復したら戻す。level=0 が通常。
const ADAPTIVE_GAPS_MS = [FRAME_GAP_MS, 1000, 2500, 5000]
const SLOW_FRAME_MS = 1200   // 1フレーム取得がこれ超で「回線細」と判定→劣化
const FAST_FRAME_MS = 600    // これ未満が続けば回復→1段戻す

// 'sfu' = LiveKit(SFU)購読・H.264サブ秒 / 'hq' = go2rtc 高画質(H.265→H.264変換・Tunnel) /
// 'iframe' = Frigate直/MJPEG / 'remote' = G・VMS の拠点から送る HLS（GVMS_CLOUD_SPEC §5.2）/
// 'jpeg' = 軽量スナップ
type Mode = 'sfu' | 'hq' | 'iframe' | 'remote' | 'jpeg'

// F80.1: key bumped to v2. The v1 auto-fallback persisted 'jpeg' on a
// transient iframe timeout (see onError below), which permanently stuck
// cameras on the lightweight mode even after Frigate recovered. Bumping the
// key discards all polluted v1 prefs so every camera re-defaults to iframe
// (high-quality) when supported. Only explicit user button clicks persist now.
function modePrefKey(cameraId: string): string {
  return `intereco:live-mode-v2:${cameraId}`
}

function loadMode(cameraId: string, defaultMode: Mode): Mode {
  if (typeof window === 'undefined') return defaultMode
  try {
    const v = window.localStorage.getItem(modePrefKey(cameraId))
    return v === 'sfu' || v === 'hq' || v === 'iframe' || v === 'remote' || v === 'jpeg' ? v : defaultMode
  } catch {
    return defaultMode
  }
}

function saveMode(cameraId: string, mode: Mode): void {
  if (typeof window === 'undefined') return
  try { window.localStorage.setItem(modePrefKey(cameraId), mode) } catch { /* noop */ }
}

interface Props {
  edgeId:        string
  cameraId:      string
  storeId:       string
  room:          string  // unused; kept for caller compatibility
  liveIframeUrl: string | null
  // True when liveIframeUrl is an MJPEG stream (remote/tunnel case) rather than
  // Frigate's embeddable WebRTC UI. MJPEG must render in an <img>, not an
  // <iframe> (a multipart/x-mixed-replace response never fires the iframe load
  // event, which would trip the 8s fallback watchdog).
  liveIsImageStream?: boolean
  // 案2: liveIframeUrl が短TTL署名済み（Cloudflare Worker live-gate 検証）なら true。
  // この時カメラ側 CF Access ログインは不要 → ImageStreamMode はログイン導線を出さず、
  // 失敗時は /api/live-sign で署名URLを取り直す。
  liveSigned?: boolean
  // go2rtc high-quality URL (stream.html, via Cloudflare Tunnel). When set, the
  // camera gets a 高画質(go2rtc) mode that embeds go2rtc's own player. This is
  // how onvif-generic / i-PRO H.265 cameras get high-quality live (edge go2rtc
  // transcodes H.265→H.264). Independent of liveIframeUrl (Frigate).
  hqUrl?: string | null
  // SFU(LiveKit)ベータが有効か（サーバ livekitEnabled()）。true のとき「🛰 SFU」モードを提供。
  sfuEnabled?: boolean
  // 高画質系が構成上そもそも使えない時の理由（例: i-PRO NVR 経由）。
  // ボタンを黙って消すだけだと「壊れている」と読まれるため、1行で理由を出す。
  unavailableNote?: string | null
  // G・VMS の拠点が hls_live を名乗り、置き場（R2）も使えるとき true。「動画 (HLS)」を出す。
  remoteHlsEnabled?: boolean
  // G・VMS の拠点なら true。SFU を視聴 1 回ごとの受け口（§5.4）で開く（従来の LiveKitMode でなく）
  remoteSfu?: boolean
  // 録画再生できるカメラなら、録画再生と同じ操作をライブの画面に並べる（null なら出さない）。
  // rangeMin は録画再生で切り出す長さ（分）で、開始時刻だけで開けるカメラは null。
  playback?: { rangeMin: number | null } | null
}

// 利用可能なモードから、保存済み設定を尊重しつつ有効なモードを選ぶ。
// SFU は「明示選択のみ」（egress抑制のため既定にはしない）。
function resolveMode(prefer: Mode, hasSfu: boolean, hasHq: boolean, hasIframe: boolean, hasRemote: boolean): Mode {
  if (prefer === 'sfu' && hasSfu) return 'sfu'
  if (prefer === 'hq' && hasHq) return 'hq'
  if (prefer === 'iframe' && hasIframe) return 'iframe'
  if (prefer === 'remote' && hasRemote) return 'remote'
  if (prefer === 'jpeg') return 'jpeg'
  // 設定が今のカメラで使えない → 高画質(go2rtc > Frigate) > 遠隔 HLS > 軽量。SFUは自動選択しない。
  return hasHq ? 'hq' : hasIframe ? 'iframe' : hasRemote ? 'remote' : 'jpeg'
}

export default function LivePlayer({ edgeId, cameraId, storeId, liveIframeUrl, liveIsImageStream, liveSigned, hqUrl, sfuEnabled, unavailableNote, remoteHlsEnabled, remoteSfu, playback }: Props) {
  // ライブを開いている間、G・VMS の指示の問い合わせを 1 秒ごとにする（§16・D-2-25）
  usePollAttention(edgeId)
  // Default mode: go2rtc高画質 > Frigate iframe > 遠隔 HLS > jpeg. User pref overrides.
  // SFU は既定にしない（利用者が明示選択したときだけ・egress有界化）。G・VMS の拠点も
  // 既定は HLS（GVMS_CLOUD_SPEC §5「初めは HLS」・2026-09-25 利用者決定）。
  const defaultMode: Mode = hqUrl ? 'hq' : liveIframeUrl ? 'iframe' : remoteHlsEnabled ? 'remote' : 'jpeg'
  const [mode, setMode]   = useState<Mode>(defaultMode)
  // Auto-fallback banner when iframe fails to load.
  const [iframeFailed, setIframeFailed] = useState(false)
  // S3.2: SFU 接続不能→現行経路への自動退避バナー（F80.1 と同じくセッション限り・永続化しない）。
  const [sfuFailed, setSfuFailed] = useState(false)
  // 遠隔 HLS を拠点が断った（busy 等）→ 静止画ライブへ退避した理由。セッション限り・永続化しない。
  const [remoteFallback, setRemoteFallback] = useState<string | null>(null)

  // G・VMS の拠点が SFU を名乗るときは、遠隔ライブ（SFU）の部品（livekit-client を含む）を
  // 画面が落ち着いてから先に読んでおく。SFU を押してから読むと、読み終わるまで視聴セッションの
  // 開始（POST）も始まらず、iPhone の回線では数百 ms〜1 秒ほど遅れる。
  // SFU を名乗らない拠点では読まない（従来どおり livekit-client を載せない）。
  useEffect(() => {
    if (!sfuEnabled || !remoteSfu) return
    const t = setTimeout(() => { void import('./live-remote-sfu-mode').catch(() => {}) }, 1_500)
    return () => clearTimeout(t)
  }, [sfuEnabled, remoteSfu])

  // Hydrate pref from localStorage on mount (avoids SSR mismatch).
  useEffect(() => {
    const prefer = loadMode(cameraId, defaultMode)
    setMode(resolveMode(prefer, !!sfuEnabled, !!hqUrl, !!liveIframeUrl, !!remoteHlsEnabled))
  }, [cameraId, defaultMode, liveIframeUrl, hqUrl, sfuEnabled, remoteHlsEnabled])

  // ライブ視聴セッション(audit + 同時上限 F-10 + 時間上限 R1)を全モード共通で1本管理する。
  // モード切替(hq/iframe/jpeg)を跨いで1セッション。429=同時上限で視聴をブロック。
  const sessionId = useRef<string | null>(null)
  const [limitReached, setLimitReached]   = useState(false)

  // S4: SFU 視聴のマーキング（egress 概算の母数）。mode は非同期クロージャから
  // 参照するため ref で最新値を持つ。
  const modeRef = useRef(mode)
  modeRef.current = mode
  function markSfu(sid: string) {
    void fetch('/api/sessions', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ action: 'mark_sfu', id: sid }),
    }).catch(() => {})
  }
  // SFU モードに入った時点でセッションへ livekit_room を記録（既に session 開始済の場合）。
  useEffect(() => {
    if (mode === 'sfu' && sessionId.current) markSfu(sessionId.current)
  }, [mode])

  // セッション終了記録（多重発火を防ぐため sessionId.current を消費）。
  function endSession() {
    const sid = sessionId.current
    if (!sid) return
    sessionId.current = null
    endViewingSession(sid)
  }

  useEffect(() => {
    let cancelled = false
    // タブを閉じた・再読み込みでも終了を送る（送り損ねると 6 時間枠を使い続ける）
    const offHide = endOnPageHide(endSession)
    const offBeat = startViewingHeartbeat(() => sessionId.current)
    void (async () => {
      try {
        const res = await fetch('/api/sessions', {
          method:  'POST',
          headers: { 'Content-Type': 'application/json' },
          body:    JSON.stringify({ action: 'start', mode: 'live', storeId, cameraId }),
        })
        if (res.status === 429) { if (!cancelled) setLimitReached(true); return }
        // 応答の前に画面を離れていたら、できたセッションはここで終わらせる
        const j = await acceptStartedSession(res, () => cancelled)
        if (j) {
          sessionId.current = j.id
          // セッション開始前に SFU モードへ入っていた場合（保存設定が sfu）はここで拾う。
          if (modeRef.current === 'sfu') markSfu(j.id)
        }
      } catch { /* 上限チェックの一時失敗では視聴を止めない(可用性優先) */ }
    })()
    return () => {
      cancelled = true
      offHide()
      offBeat()
      endSession()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeId, cameraId])

  function switchMode(next: Mode): void {
    setIframeFailed(false)
    setSfuFailed(false)
    setRemoteFallback(null)
    setMode(next)
    saveMode(cameraId, next)
  }

  return (
    <div className="relative flex h-[calc(100vh-44px)] flex-col bg-black">
      <ModeToolbar
        mode={mode}
        sfuSupported={!!sfuEnabled}
        hqSupported={!!hqUrl}
        iframeSupported={!!liveIframeUrl}
        remoteSupported={!!remoteHlsEnabled}
        iframeFailed={iframeFailed}
        sfuFailed={sfuFailed}
        remoteFallback={remoteFallback}
        unavailableNote={unavailableNote ?? null}
        onSwitch={switchMode}
      />
      {playback && <LivePlaybackBar storeId={storeId} cameraId={cameraId} rangeMin={playback.rangeMin} />}
      {/* min-h-0: flex 子の既定 min-height:auto を外す。無いと中の <img h-full object-contain>
          が「画面の残り高さ」でなく画像の内在サイズ（w-full に合わせた高さ）まで枠を押し広げ、
          横長画面で映像の下端が画面外にはみ出す（640×360 の静止画ライブで実発生）。 */}
      <div className="relative min-h-0 flex-1">
        {limitReached ? (
          <LiveLimitOverlay />
        ) : mode === 'sfu' && sfuEnabled && remoteSfu ? (
          <RemoteSfuLiveMode
            cameraId={cameraId}
            storeId={storeId}
            // 拠点が断ったら: codec_unsupported は HLS を案内（§5.4.2）、busy / bandwidth は
            // 拠点の枠が空いていないので HLS も同じく断られる → 静止画ライブ（§5.1）。
            // セッション限り（saveMode しない）
            onFallback={(code) => {
              setSfuFailed(true)
              setRemoteFallback(code)
              setMode(code === 'codec_unsupported' && remoteHlsEnabled ? 'remote' : 'jpeg')
            }}
          />
        ) : mode === 'sfu' && sfuEnabled ? (
          <LiveKitMode
            cameraId={cameraId}
            edgeId={edgeId}
            // S3.2: 退避先（hq > iframe > jpeg は常に可）がある前提で自動退避。
            // F80.1 と同じくセッション限り — saveMode しない（一時障害で SFU 選好を消さない）。
            onFallback={() => {
              setSfuFailed(true)
              setMode(hqUrl ? 'hq' : liveIframeUrl ? 'iframe' : 'jpeg')
            }}
          />
        ) : mode === 'remote' && remoteHlsEnabled ? (
          <RemoteHlsLiveMode
            cameraId={cameraId}
            storeId={storeId}
            // §5.1: 拠点が断った（busy / bandwidth / codec_unsupported）ら静止画ライブで見せる。
            // F80.1 と同じくセッション限り — saveMode しない（一時的な上限で選好を消さない）。
            onFallback={(code) => {
              setRemoteFallback(code)
              setMode('jpeg')
            }}
          />
        ) : mode === 'hq' && hqUrl ? (
          <Go2rtcMode url={hqUrl} storeId={storeId} cameraId={cameraId} />
        ) : mode === 'iframe' && liveIframeUrl ? (
          liveIsImageStream ? (
            // Remote MJPEG stream (via Cloudflare Tunnel). Render in <img> with
            // an Access-aware error overlay instead of auto-falling back to
            // jpeg: a failed load is usually "not yet authenticated to the
            // camera domain", so we offer a one-click login + retry.
            // 案2: signed=true なら CF ログイン不要（Worker が短TTL署名を検証）→
            // 失敗時はログイン導線を出さず /api/live-sign で署名URLを取り直す。
            <ImageStreamMode url={liveIframeUrl} cameraId={cameraId} signed={!!liveSigned} />
          ) : (
            <IframeMode
              url={liveIframeUrl}
              onError={() => {
                // F80.1: auto-fallback is SESSION-ONLY. Do NOT persist 'jpeg'
                // here — a transient timeout (slow LAN, Frigate restart) must
                // not permanently downgrade the camera. The user's explicit
                // choice (switchMode → saveMode) is the only thing that sticks.
                setIframeFailed(true)
                setMode('jpeg')
              }}
            />
          )
        ) : (
          <JpegMode edgeId={edgeId} cameraId={cameraId} />
        )}
      </div>
    </div>
  )
}

// 同時視聴上限(F-10)に達した時のオーバーレイ。
function LiveLimitOverlay() {
  return (
    <div className="absolute inset-0 flex items-center justify-center p-4">
      <div className="max-w-md rounded-lg bg-amber-950/90 px-5 py-4 text-center text-sm text-amber-100 ring-1 ring-amber-700">
        <div className="text-base font-semibold">同時視聴の上限に達しました</div>
        <p className="mt-2 text-xs text-amber-200">
          現在、契約の同時ライブ/再生の上限まで視聴中です。
          他の端末・タブの視聴を終了してから、もう一度開いてください。
        </p>
        <button
          onClick={() => history.back()}
          className="mt-3 rounded bg-amber-700 px-3 py-1 text-xs font-semibold text-white hover:bg-amber-600"
        >
          監視に戻る
        </button>
      </div>
    </div>
  )
}

// ─── Mode toolbar ───────────────────────────────────────────────────────────
// Genesis Edge のダーク UI（管制）に合わせる: 背景 ge-dark-bg・選択は左 2px の藍。
// 絵文字は使わず、ボタンはラベルで区別する。

function ModeButton({ active, onClick, title, children }: {
  active: boolean
  onClick: () => void
  title: string
  children: ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      title={title}
      className={
        'rounded border px-2 py-0.5 text-[12px] ' +
        (active
          ? 'border-white/20 bg-white/10 text-white shadow-[inset_2px_0_0_var(--color-ge-dark-accent)]'
          : 'border-white/10 text-slate-300 hover:bg-white/5')
      }
    >
      {children}
    </button>
  )
}

function ModeToolbar({
  mode, sfuSupported, hqSupported, iframeSupported, remoteSupported, iframeFailed, sfuFailed, remoteFallback,
  unavailableNote, onSwitch,
}: {
  mode:            Mode
  sfuSupported:    boolean
  hqSupported:     boolean
  iframeSupported: boolean
  remoteSupported: boolean
  iframeFailed:    boolean
  sfuFailed:       boolean
  remoteFallback:  string | null
  unavailableNote: string | null
  onSwitch:        (m: Mode) => void
}) {
  const label =
    mode === 'sfu'    ? '高画質ライブ (SFU / LiveKit・H.264サブ秒)'
    : mode === 'hq'     ? '高画質ライブ (HLS・go2rtc H.264変換)'
    : mode === 'iframe' ? '高画質ライブ (NVR直接)'
    : mode === 'remote' ? '遠隔ライブ (HLS・拠点から送信・遅延 3〜6 秒)'
    : '軽量モード (JPEG・1秒スナップ)'
  const warning =
    iframeFailed ? '高画質モードに接続できないため、軽量モードへ切り替えました'
    : sfuFailed ? 'SFU に接続できないため、通常の経路へ切り替えました'
    : remoteFallback ? `${describeVideoError(remoteFallback)}。静止画ライブへ切り替えました`
    : null
  return (
    <div className="flex items-center justify-between gap-2 border-b border-white/10 bg-ge-dark-bg px-3 py-1.5">
      <div className="flex items-center gap-1.5">
        {sfuSupported && (
          <ModeButton active={mode === 'sfu'} onClick={() => onSwitch('sfu')} title="SFU (LiveKit・遠隔でも H.264 サブ秒・ベータ)">
            SFU
          </ModeButton>
        )}
        {remoteSupported && (
          <ModeButton active={mode === 'remote'} onClick={() => onSwitch('remote')} title="拠点から動画を送ってもらう (HLS・遅延 3〜6 秒)">
            動画 (HLS)
          </ModeButton>
        )}
        {hqSupported && (
          <ModeButton active={mode === 'hq'} onClick={() => onSwitch('hq')} title="高画質 (HLS・go2rtcでH.265→H.264変換, ~1-3s 遅延)">
            高画質 (HLS)
          </ModeButton>
        )}
        {iframeSupported && (
          <ModeButton active={mode === 'iframe'} onClick={() => onSwitch('iframe')} title="高画質 (Frigate, 25fps, ~1-2s 遅延)">
            高画質{hqSupported ? ' (Frigate)' : ''}
          </ModeButton>
        )}
        <ModeButton active={mode === 'jpeg'} onClick={() => onSwitch('jpeg')} title="軽量モード (JPEG 1fps・低帯域) — BCP / 回線混雑時推奨">
          軽量 (JPEG)
        </ModeButton>
      </div>
      <div className="flex items-center gap-2 text-[11px] text-slate-400">
        <span>{label}</span>
        {warning && (
          <span className="inline-flex items-center gap-1 text-ge-warning">
            <TriangleAlert className="h-4 w-4" strokeWidth={1.5} aria-hidden />
            {warning}
          </span>
        )}
        {unavailableNote && <span className="text-slate-500">{unavailableNote}</span>}
      </div>
    </div>
  )
}

// ─── iframe mode ────────────────────────────────────────────────────────────

function IframeMode({ url, onError }: { url: string; onError: () => void }) {
  // iframe's onError doesn't fire on most browsers for cross-origin embeds,
  // so we use a timeout + content-load probe. After 8 s of no load event we
  // assume the embed is dead and fall back. This is rough; we improve it in
  // F80.1 if needed.
  const [loaded, setLoaded] = useState(false)
  useEffect(() => {
    const t = setTimeout(() => {
      if (!loaded) onError()
    }, 8_000)
    return () => clearTimeout(t)
  }, [loaded, onError])

  return (
    <iframe
      src={url}
      className="h-full w-full border-0"
      allow="autoplay; fullscreen"
      // sandbox kept open enough for Frigate's React UI to run scripts
      // and websockets, but no top navigation or popup spawn.
      sandbox="allow-scripts allow-same-origin allow-forms"
      onLoad={() => setLoaded(true)}
      onError={onError}
      title="NVR live"
    />
  )
}

// ─── go2rtc high-quality mode (H.265→H.264, via monitor's authenticated proxy) ─

function Go2rtcMode({ url, storeId, cameraId }: { url: string; storeId?: string; cameraId?: string }) {
  // `url` is the monitor's OWN proxy HLS playlist (/api/live-proxy/<cam>/...),
  // not go2rtc directly. The proxy attaches the Cloudflare Access service token
  // server-side, so playback needs only the monitor (Supabase) session — no
  // second Cloudflare login. Same-origin, so hls.js (no CORS issue) works.
  const videoRef                  = useRef<HTMLVideoElement>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [failed, setFailed]       = useState(false)

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    setFailed(false)

    // C3 計測: 初フレーム表示までの時間(ttff_ms)を1回だけ ingest（best-effort）。
    const startTs = Date.now()
    let reported = false
    const onPlaying = () => {
      if (reported) return
      reported = true
      const ttff = Date.now() - startTs
      void fetch('/api/metrics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'ttff_ms', storeId, cameraId, value: ttff, meta: { transport: 'hls' } }),
        keepalive: true,
      }).catch(() => {})
    }
    video.addEventListener('playing', onPlaying)

    // Safari plays HLS natively; everyone else uses hls.js.
    if (!Hls.isSupported()) {
      if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = url
        video.play().catch(() => {})
        return () => video.removeEventListener('playing', onPlaying)
      }
      setFailed(true)
      return () => video.removeEventListener('playing', onPlaying)
    }

    const hls = new Hls({ liveSyncDurationCount: 3, manifestLoadingMaxRetry: 2 })
    hls.loadSource(url)
    hls.attachMedia(video)
    hls.on(Hls.Events.MANIFEST_PARSED, () => { video.play().catch(() => {}) })
    hls.on(Hls.Events.ERROR, (_evt, data) => {
      // Fatal errors (network/media) → show retry. Non-fatal are auto-recovered.
      if (data.fatal) setFailed(true)
    })
    return () => { video.removeEventListener('playing', onPlaying); hls.destroy() }
  }, [url, reloadKey, storeId, cameraId])

  return (
    <div className="relative h-full w-full bg-black">
      {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
      <video
        ref={videoRef}
        autoPlay
        muted
        playsInline
        controls
        className="h-full w-full bg-black object-contain"
      />
      {failed && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/75 px-6 text-center text-sm text-slate-200">
          <div>高画質映像を表示できません（go2rtc / 回線）。</div>
          <button
            type="button"
            onClick={() => { setFailed(false); setReloadKey((k) => k + 1) }}
            className="rounded bg-slate-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-600"
          >
            🔄 再試行
          </button>
        </div>
      )}
    </div>
  )
}

// ─── remote MJPEG image stream (Cloudflare Tunnel) ───────────────────────────

function ImageStreamMode({ url, cameraId, signed }: { url: string; cameraId: string; signed: boolean }) {
  // Remote high-quality is a Frigate MJPEG stream behind Cloudflare Tunnel.
  //
  // signed=false (従来): カメラドメインへ未認証だと <img> が CF Access ログインに 302 され
  //   失敗する。ワンクリック「カメラにログイン」→ 再試行（SameSite=None cookie）で復帰。
  //
  // signed=true (案2): URL に短TTL HMAC 署名が付き、Worker live-gate が検証して通すため
  //   CF ログインは不要。失敗（多くは TTL 切れ後の再接続）時は /api/live-sign で署名URLを
  //   取り直して再試行する。ログイン導線は出さない。
  const [errored, setErrored] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [curUrl, setCurUrl] = useState(url)
  // SSR から渡る署名URLが変わったら追従（カメラ切替等）。
  useEffect(() => { setCurUrl(url) }, [url])

  let loginOrigin: string | null = null
  try { loginOrigin = new URL(curUrl).origin } catch { loginOrigin = null }
  const src = `${curUrl}${curUrl.includes('?') ? '&' : '?'}_r=${reloadKey}`

  // 署名モードの再試行: 新しい署名URLを取得してから再読込（TTL切れの復帰）。
  async function retrySigned() {
    try {
      const r = await fetch(`/api/live-sign/${cameraId}`, { cache: 'no-store' })
      if (r.ok) {
        const j = await r.json().catch(() => null) as { url?: string } | null
        if (j?.url) setCurUrl(j.url)
      }
    } catch { /* 取得失敗でも既存URLで再試行する */ }
    setErrored(false)
    setReloadKey((k) => k + 1)
  }

  return (
    <div className="relative h-full w-full bg-black">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        key={reloadKey}
        src={src}
        className="h-full w-full bg-black object-contain"
        onLoad={() => setErrored(false)}
        onError={() => setErrored(true)}
        alt="NVR live"
      />
      {errored && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/75 px-6 text-center text-sm text-slate-200">
          <div>
            高画質映像を表示できません。
            {!signed && (<><br />カメラ側の認証が必要な場合があります。</>)}
          </div>
          <div className="flex gap-2">
            {!signed && loginOrigin && (
              <button
                type="button"
                onClick={() => window.open(loginOrigin!, '_blank', 'noopener,noreferrer')}
                className="rounded bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500"
              >
                📹 カメラにログイン
              </button>
            )}
            <button
              type="button"
              onClick={() => { if (signed) void retrySigned(); else { setErrored(false); setReloadKey((k) => k + 1) } }}
              className="rounded bg-slate-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-600"
            >
              🔄 再試行
            </button>
          </div>
          {!signed && (
            <div className="text-[11px] text-slate-400">
              別タブでログイン後、「再試行」を押してください
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ─── JPEG mode (legacy F13 + F74/F75 flow) ──────────────────────────────────

function JpegMode({
  edgeId, cameraId,
}: {
  edgeId:   string
  cameraId: string
}) {
  // セッション(audit + 同時上限)は LivePlayer 直下で全モード共通に管理する。
  // ここは描画と edge への start_live/stop_stream コマンドのみ。
  const [tick, setTick]         = useState(0)
  const [loaded, setLoaded]     = useState(0)
  const [failStreak, setFails]  = useState(0)
  const cancelledRef            = useRef(false)
  const pollTimer               = useRef<ReturnType<typeof setTimeout> | null>(null)
  const frameStartRef           = useRef(0)        // 現フレームの取得開始時刻
  const levelRef                = useRef(0)        // 帯域劣化レベル(0=通常)
  const [degraded, setDegraded] = useState(0)      // 表示用ミラー
  const pausedRef               = useRef(false)    // 裏に回っていて次の取得を休んでいる

  // Advance to the next frame after the current <img> settles (load or error).
  // onLoad-driven instead of a fixed interval so a slow snapshot route never
  // gets its request cancelled by the next tick. 取得間隔は劣化レベルで可変。
  function scheduleNextFrame() {
    if (cancelledRef.current) return
    if (pollTimer.current) clearTimeout(pollTimer.current)
    const gap = ADAPTIVE_GAPS_MS[levelRef.current] ?? FRAME_GAP_MS
    pollTimer.current = setTimeout(() => {
      if (cancelledRef.current) return
      // 裏に回ったタブは取りに行かない (§16.5・page-visibility.ts)。表に戻ったら再開する
      if (isPageHidden()) { pausedRef.current = true; return }
      frameStartRef.current = Date.now()
      setTick((t) => t + 1)
    }, gap)
  }

  // フレーム取得完了。所要時間で帯域劣化レベルを上げ下げする。
  function onFrameLoad() {
    setLoaded((n) => n + 1)
    setFails(0)
    const dt = frameStartRef.current ? Date.now() - frameStartRef.current : 0
    if (dt > SLOW_FRAME_MS && levelRef.current < ADAPTIVE_GAPS_MS.length - 1) {
      levelRef.current += 1; setDegraded(levelRef.current)
    } else if (dt > 0 && dt < FAST_FRAME_MS && levelRef.current > 0) {
      levelRef.current -= 1; setDegraded(levelRef.current)
    }
    scheduleNextFrame()
  }

  useEffect(() => {
    cancelledRef.current = false
    levelRef.current = 0
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDegraded(0)   // カメラ切替時に劣化表示をリセット
    cancelPendingStop(edgeId)
    fetch(`/api/edges/${edgeId}/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'start_live', camera_id: cameraId }),
    }).catch(() => {})

    // Kick off the first fetch; subsequent frames are driven by the <img>
    // onLoad/onError handlers via scheduleNextFrame().
    frameStartRef.current = Date.now()
    setTick((t) => t + 1)

    // 表に戻ったら取得を再開する。長く裏にいた間に G・VMS は送信を止めているので、開始を送り直す
    const offReturn = watchPageReturn((hiddenMs) => {
      if (hiddenMs >= RESTART_AFTER_HIDDEN_MS) {
        fetch(`/api/edges/${edgeId}/commands`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'start_live', camera_id: cameraId }),
        }).catch(() => {})
      }
      if (pausedRef.current && !cancelledRef.current) {
        pausedRef.current = false
        frameStartRef.current = Date.now()
        setTick((t) => t + 1)
      }
    })

    const cleanupEdgeId = edgeId

    return () => {
      offReturn()
      cancelledRef.current = true
      if (pollTimer.current) { clearTimeout(pollTimer.current); pollTimer.current = null }
      scheduleStop(cleanupEdgeId, () => {
        fetch(`/api/edges/${cleanupEdgeId}/commands`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'stop_stream' }),
        }).catch(() => {})
      }, STOP_DELAY_MS)
    }
  }, [edgeId, cameraId])

  const showError   = failStreak >= ERROR_THRESHOLD && loaded === 0
  // 画像の経過。開いた直後に前回の画像が出ているときに「約 ○ 秒前の映像」と出す
  // (2026-11-04・シナリオ試験の所見)
  const frameAgeMs = useFrameAge(`/api/edges/${edgeId}/cam/${cameraId}/snapshot`)
  const showWaiting = loaded === 0 && !showError

  return (
    <div className="relative h-full w-full bg-black">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={`/api/edges/${edgeId}/cam/${cameraId}/snapshot?_=${tick}`}
        alt="live"
        className="h-full w-full object-contain"
        onLoad={onFrameLoad}
        onError={() => { setFails((n) => n + 1); scheduleNextFrame() }}
      />

      {loaded > 0 && (
        <div className="absolute right-2 top-2">
          <SaveJpegButton endpoint={`/api/edges/${edgeId}/cam/${cameraId}/snapshot`} name={`live_${cameraId.slice(0, 8)}`} />
        </div>
      )}

      {showWaiting && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-slate-300">
          <div className="rounded bg-black/60 px-4 py-2">読込中…</div>
        </div>
      )}
      {showError && (
        <div className="absolute inset-0 flex items-center justify-center p-4">
          <div className="max-w-md rounded bg-red-950/90 px-5 py-4 text-sm text-red-100 ring-1 ring-red-700">
            <div className="font-semibold">読込失敗 ({failStreak})</div>
            <div className="mt-1 text-xs text-red-200">
              エッジ <code>{edgeId.slice(0, 8)}…</code> がこのカメラの JPEG を Storage にまだ
              アップロードしていません。原因の多くは以下:
            </div>
            <ol className="ml-4 mt-1.5 list-decimal text-xs text-red-200">
              <li>edge-agent が起動していない</li>
              <li>start_live コマンドが届いていない</li>
              <li>RTSP / Frigate からフレームが取れていない</li>
            </ol>
            <button
              onClick={() => { setFails(0); setTick((t) => t + 1) }}
              className="mt-3 rounded bg-red-700 px-3 py-1 text-xs font-semibold text-white hover:bg-red-600"
            >
              再試行
            </button>
          </div>
        </div>
      )}

      {loaded > 0 && <FrameAgeBadge ageMs={frameAgeMs} className="absolute left-2 top-2" />}

      {loaded > 0 && (
        <div className="absolute bottom-2 left-2 rounded bg-black/60 px-2 py-0.5 font-mono text-[10px] tabular-nums text-slate-300">
          #{loaded}
        </div>
      )}

      {degraded > 0 && (
        <div className="absolute bottom-2 right-2 rounded bg-amber-900/80 px-2 py-0.5 text-[10px] font-medium text-amber-100 ring-1 ring-amber-700/60"
             title="回線が細いため自動で軽量化しています（フレーム間隔を拡大）">
          ⚠ 回線細→軽量化中 (約 {(1000 / (ADAPTIVE_GAPS_MS[degraded] ?? FRAME_GAP_MS)).toFixed(1)} fps)
        </div>
      )}
    </div>
  )
}
