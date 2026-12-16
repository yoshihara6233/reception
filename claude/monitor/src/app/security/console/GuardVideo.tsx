'use client'

/**
 * 管制の席で、発報のカメラのライブか録画を映す。
 *
 * 利用者の視聴と同じ部品（HLS の中継）を、席の入口（/api/guard/console/...）で使う。
 * 開けるのは、まだ閉じていない発報の、入力に結び付けたカメラだけ。開いたことは警備員の名前で記録される。
 * 録画は、発報の 30 秒前から映す。
 */
import { useMemo, useState } from 'react'
import { RemoteHlsVideo } from '@/components/video/RemoteHlsVideo'
import { useRemoteVideoSession } from '@/components/video/useRemoteVideoSession'

export type GuardVideoKind = 'hls_live' | 'hls_vod'

const FAIL: Record<string, string> = {
  session_limit: '同時に見られる本数の上限に達しています。ほかの視聴を閉じてから、もう一度開いてください。',
  not_supported: 'この施設の G・VMS は、この見方に対応していません。',
  storage_unavailable: '映像の中継の準備ができていません。管理者に知らせてください。',
  no_recording: 'この時刻の録画がありません。',
  timeout: '映像が届きませんでした。施設の回線を確かめて、もう一度開いてください。',
  stopped: '映像を止めました。',
  network: 'クラウドへ届きません。この端末の回線を確かめてください。',
  request_rejected: '開けませんでした。担当の入力が切れているか、この発報がもう確認済みです。',
  busy: '施設の G・VMS が、いま映像を送れません（同時に送れる本数の上限）。少し待って、もう一度開いてください。',
  bandwidth: '施設の回線の余裕が足りず、映像を送れません。',
  codec_unsupported: 'このカメラの映像は、この端末では再生できない形式です。',
  camera_offline: 'カメラが応答していません。',
}

export function GuardVideo({ alarmId, cameraId, kind, label }: { alarmId: string; cameraId: string; kind: GuardVideoKind; label: string }) {
  const [attempt, setAttempt] = useState(0)
  const [fatal, setFatal] = useState<string | null>(null)
  const endpoint = useMemo(() => ({ open: `/api/guard/console/alarms/${alarmId}/video`, base: '/api/guard/console/video' }), [alarmId])
  const { phase, src, failure } = useRemoteVideoSession({ cameraId, kind }, attempt, endpoint)
  const retry = () => { setFatal(null); setAttempt((n) => n + 1) }
  const message = fatal ?? (failure ? (FAIL[failure.code] ?? '映像を開けませんでした。もう一度開いてください。') : null)

  return (
    <div className="relative flex aspect-video items-center justify-center overflow-hidden rounded bg-[#0E1013]">
      {message ? (
        <div className="px-4 text-center">
          <p className="text-xs text-[#C9CED6]">{message}</p>
          <button type="button" onClick={retry} className="mt-2 rounded border border-[#3A4048] px-3 py-1 text-xs text-[#C9CED6]">もう一度開く</button>
        </div>
      ) : src ? (
        <RemoteHlsVideo key={src} src={src} live={kind === 'hls_live'}
          onFatal={(k) => setFatal(k === 'unsupported' ? 'このブラウザでは、この映像を再生できません。' : '映像が途切れました。もう一度開いてください。')} />
      ) : (
        <span className="text-xs text-[#9AA3AF]">{phase === 'starting' ? `${label}を開いています（10 秒ほどかかります）` : '映像がありません'}</span>
      )}
      <span className="pointer-events-none absolute left-2 top-2 rounded bg-black/60 px-1.5 py-0.5 text-[11px] text-white">{label}</span>
    </div>
  )
}
