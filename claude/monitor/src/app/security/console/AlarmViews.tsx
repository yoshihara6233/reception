'use client'

/**
 * 管制の画面の発報の映像（未確認の一覧と、前後の静止画を見る窓）。
 *
 * - 一覧（施設・入力・時刻）は、2 秒ごとの問い合わせの返事から出す。社員番号が無くても見える
 * - 映像（静止画）は、社員番号を入れてから開く。開いたこと・確認したことは、警備員の名前で記録される
 * - カメラごとに「ライブ」「録画」へ切り替えられる（1 度に 1 台。閉じていない発報の、入力のカメラだけ）。
 *   開いたことは、警備員の名前で記録される。録画は発報の 30 秒前から映す
 * - 静止画は発報の後から足されてくる（0 秒の 1 枚がすぐ・前後は 1〜2 分後）。全部そろうまで 3 秒ごとに取り直す
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { GuardVideo, type GuardVideoKind } from './GuardVideo'

export interface OpenAlarm {
  id: string; store_name: string; input_name: string; kind: string
  occurred_at: string; late: boolean; is_test?: boolean; status: 'unchecked' | 'checking'; checking_by_name: string | null
}
interface Detail {
  alarm: {
    id: string; store_name: string; input_name: string; kind: string; occurred_at: string; received_at: string
    late: boolean; is_test?: boolean; frames_done: boolean; pre_sec: number; post_sec: number; interval_ms: number
    status: 'unchecked' | 'checking' | 'closed'; checking_by_name: string | null
  }
  cameras: Array<{ id: string; name: string; ptz?: string[] }>
  frames: Array<{ camera_id: string; offset_ms: number; captured_at: string | null; url: string }>
}

const KIND_LABEL: Record<string, string> = { intrusion: '侵入', fire: '火災', emergency: '非常', equipment: '設備', other: 'その他' }
const RESULTS: Array<{ value: string; label: string }> = [
  { value: 'real', label: '異常あり' }, { value: 'false_alarm', label: '誤報' }, { value: 'test', label: '試験' }, { value: 'unknown', label: '判断できず' },
]
const DETAIL_POLL_MS = 3000

const time = (iso: string) => new Date(iso).toLocaleTimeString('ja-JP', { hour12: false })
const offsetText = (ms: number) => (ms === 0 ? '発報' : `${ms > 0 ? '+' : '−'}${Math.abs(ms) / 1000} 秒`)

/** 未確認・確認中の発報の一覧。 */
export function AlarmList({ alarms, total, hasOperator, onOpen }: {
  alarms: OpenAlarm[]; total: number; hasOperator: boolean; onOpen: (id: string) => void
}) {
  return (
    <section className="rounded-md border border-ge-line bg-white p-4 dark:border-gedline dark:bg-gedbg2">
      <h2 className="flex items-baseline gap-2 text-sm font-bold">
        未確認の発報
        <span className="font-ge-mono text-xl tabular-nums">{total.toLocaleString('ja-JP')}</span>
        <span className="text-xs font-normal text-ge-ink-3 dark:text-gedink2">件</span>
      </h2>
      {alarms.length === 0 ? (
        <p className="mt-2 text-sm text-ge-ink-3 dark:text-gedink2">未確認の発報はありません。</p>
      ) : (
        <ul className="mt-2 divide-y divide-ge-line dark:divide-gedline">
          {alarms.map((a) => (
            <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
              <span className="font-ge-mono text-xs tabular-nums text-ge-ink-3 dark:text-gedink2">{time(a.occurred_at)}</span>
              <span className="font-bold">{a.store_name}</span>
              <span>{a.input_name}</span>
              <span className="rounded border border-ge-line px-1.5 py-0.5 text-xs dark:border-gedline">{KIND_LABEL[a.kind] ?? a.kind}</span>
              {a.is_test && <span className="rounded border border-ge-line px-1.5 py-0.5 text-xs dark:border-gedline">試験</span>}
              {a.late && <span className="rounded bg-[#F6EBDA] px-1.5 py-0.5 text-xs text-ge-warning dark:bg-[#2B2217]">遅れて受信</span>}
              {a.status === 'checking' && (
                <span className="text-xs text-ge-ink-3 dark:text-gedink2">確認中{a.checking_by_name ? `（${a.checking_by_name}）` : ''}</span>
              )}
              <span className="flex-1" />
              <button type="button" onClick={() => onOpen(a.id)}
                className="rounded border border-ge-line px-3 py-1 text-sm dark:border-gedline">
                {hasOperator ? '映像を開く' : '担当を入力して開く'}
              </button>
            </li>
          ))}
        </ul>
      )}
      {total > alarms.length && (
        <p className="mt-2 text-xs text-ge-ink-3 dark:text-gedink2">古いものから {alarms.length.toLocaleString('ja-JP')} 件を出しています。</p>
      )}
    </section>
  )
}

/** 発報 1 件の前後の静止画を見て、確認を記録する窓。 */
export function AlarmDialog({ id, onClose, onOperatorLost }: { id: string; onClose: () => void; onOperatorLost: () => void }) {
  const [detail, setDetail] = useState<Detail | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [offset, setOffset] = useState(0)
  const [result, setResult] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  // 番地は期限つきで、取り直すたびに変わる。先に受け取った番地を使い続ける（絵を読み直させない）
  const [urls, setUrls] = useState<Record<string, string>>({})
  // ライブか録画を映しているカメラ（1 度に 1 台。同時視聴の本数を食いすぎないため）
  const [video, setVideo] = useState<{ cameraId: string; kind: GuardVideoKind } | null>(null)
  const [ptzMsg, setPtzMsg] = useState<string | null>(null)

  const load = useCallback(async (auto = false): Promise<Detail | null> => {
    try {
      const r = await fetch(`/api/guard/console/alarms/${id}${auto ? '?auto=1' : ''}`, { cache: 'no-store' })
      if (r.status === 403) { onOperatorLost(); return null }
      if (r.status === 404) { setErr('この発報は、この席からは見られません。'); return null }
      if (!r.ok) throw new Error(String(r.status))
      const d = await r.json() as Detail
      setDetail(d)
      setUrls((prev) => {
        const next = { ...prev }
        for (const f of d.frames) { const k = `${f.camera_id}/${f.offset_ms}`; if (!next[k]) next[k] = f.url }
        return next
      })
      setErr(null)
      return d
    } catch {
      setErr('映像を取りに行けませんでした。回線を確かめてください。')
      return null
    }
  }, [id, onOperatorLost])

  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout>
    let first = true
    const tick = async () => {
      // 最初の 1 回は警備員が開いた操作。その後の読み足しは、効き目を延ばさない
      const d = await load(!first)
      first = false
      if (!alive) return
      // 静止画が全部そろったら、取り直さない
      if (d && d.alarm.frames_done) return
      timer = setTimeout(tick, DETAIL_POLL_MS)
    }
    timer = setTimeout(tick, 0)
    return () => { alive = false; clearTimeout(timer) }
  }, [load])

  const offsets = useMemo(() => {
    if (!detail) return [0]
    const { pre_sec, post_sec, interval_ms } = detail.alarm
    const out: number[] = []
    for (let ms = -Math.floor((pre_sec * 1000) / interval_ms) * interval_ms; ms <= post_sec * 1000; ms += interval_ms) out.push(ms)
    return out
  }, [detail])
  const have = useMemo(() => new Set((detail?.frames ?? []).map((f) => `${f.camera_id}/${f.offset_ms}`)), [detail])

  const act = async (body: Record<string, unknown>) => {
    setBusy(true)
    try {
      const r = await fetch(`/api/guard/console/alarms/${id}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      if (r.status === 403) { onOperatorLost(); return }
      if (!r.ok && r.status !== 409) { setErr('記録できませんでした。もう一度試してください。'); return }
      if (body.action === 'close') { onClose(); return }
      await load()
    } catch {
      setErr('記録できませんでした。回線を確かめてください。')
    } finally {
      setBusy(false)
    }
  }

  // 向きを変える。指示を出すだけで、回り終わるのは待たない（ライブの映像で確かめる）
  const turn = async (cameraId: string, preset: string) => {
    setPtzMsg(null)
    try {
      const r = await fetch(`/api/guard/console/alarms/${id}/ptz`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ camera_id: cameraId, preset }) })
      if (r.status === 403 && ((await r.json().catch(() => ({}))) as { error?: string }).error === 'operator_required') { onOperatorLost(); return }
      setPtzMsg(r.ok ? `プリセット ${preset} へ回す指示を出しました。回り終わるまで、数秒かかります。`
        : r.status === 429 ? '向きを変える操作が続いたため、しばらく受け付けません。1 分ほど待ってください。'
        : r.status === 409 ? 'この施設の G・VMS は、向きを変える指示に対応していません。'
        : '向きを変えられませんでした。この発報がもう確認済みか、設定が変わっています。')
    } catch {
      setPtzMsg('向きを変える指示を送れませんでした。回線を確かめてください。')
    }
  }

  const a = detail?.alarm
  const got = detail ? detail.frames.length : 0
  const want = detail ? offsets.length * detail.cameras.length : 0
  return (
    <div role="dialog" aria-modal="true" aria-label="発報の映像" className="fixed inset-0 z-40 flex items-center justify-center bg-black/35 p-3">
      <div className="flex max-h-full w-full max-w-5xl flex-col rounded-[10px] border border-ge-line bg-white shadow-xl dark:border-gedline dark:bg-gedbg2">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-ge-line px-4 py-3 text-sm dark:border-gedline">
          <h2 className="text-base font-bold">{a ? `${a.store_name} · ${a.input_name}` : '発報の映像'}</h2>
          {a && <span className="rounded border border-ge-line px-1.5 py-0.5 text-xs dark:border-gedline">{KIND_LABEL[a.kind] ?? a.kind}</span>}
          {a && <span className="font-ge-mono text-xs tabular-nums text-ge-ink-3 dark:text-gedink2">{new Date(a.occurred_at).toLocaleString('ja-JP', { hour12: false })}</span>}
          {a?.is_test && <span className="rounded border border-ge-line px-1.5 py-0.5 text-xs dark:border-gedline">試験</span>}
          {a?.late && <span className="rounded bg-[#F6EBDA] px-1.5 py-0.5 text-xs text-ge-warning dark:bg-[#2B2217]">遅れて受信</span>}
          <span className="flex-1" />
          <button type="button" onClick={onClose} className="rounded border border-ge-line px-3 py-1 text-sm dark:border-gedline">閉じる</button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {err && <p className="mb-3 text-sm text-ge-danger" role="alert">{err}</p>}
          {!detail && !err && <p className="text-sm text-ge-ink-3 dark:text-gedink2">映像を取りに行っています。</p>}
          {detail && (
            <>
              <div className={`grid gap-3 ${detail.cameras.length > 1 ? 'md:grid-cols-2' : ''}`}>
                {detail.cameras.map((c) => {
                  const src = urls[`${c.id}/${offset}`]
                  return (
                    <figure key={c.id}>
                      {video?.cameraId === c.id ? (
                        <GuardVideo key={`${c.id}/${video.kind}`} alarmId={id} cameraId={c.id} kind={video.kind}
                          label={video.kind === 'hls_live' ? 'ライブ' : '録画'} />
                      ) : (
                        <div className="flex aspect-video items-center justify-center overflow-hidden rounded bg-[#0E1013]">
                          {src && have.has(`${c.id}/${offset}`)
                            // eslint-disable-next-line @next/next/no-img-element -- 期限つきの番地の絵。最適化の経路を通さない
                            ? <img src={src} alt={`${c.name} ${offsetText(offset)}`} className="h-full w-full object-contain" />
                            : <span className="text-xs text-[#9AA3AF]">{a?.frames_done ? 'この時刻の静止画はありません' : 'この時刻の静止画は、まだ届いていません'}</span>}
                        </div>
                      )}
                      <figcaption className="mt-1 flex flex-wrap items-center gap-2 text-xs text-ge-ink-3 dark:text-gedink2">
                        <span>{c.name || 'カメラ'}</span>
                        {a && a.status !== 'closed' && (
                          <span className="flex gap-1" role="group" aria-label={`${c.name || 'カメラ'} の見方`}>
                            {([['still', '静止画'], ['hls_live', 'ライブ'], ['hls_vod', '録画']] as const).map(([k, label]) => {
                              const on = k === 'still' ? video?.cameraId !== c.id : video?.cameraId === c.id && video.kind === k
                              return (
                                <button key={k} type="button" aria-pressed={on}
                                  onClick={() => setVideo(k === 'still' ? (video?.cameraId === c.id ? null : video) : { cameraId: c.id, kind: k })}
                                  className={`rounded border px-2 py-0.5 ${on
                                    ? 'border-ge-accent bg-ge-accent-soft text-ge-ink dark:border-gedaccent dark:bg-gedbg3 dark:text-gedink'
                                    : 'border-ge-line dark:border-gedline'}`}>{label}</button>
                              )
                            })}
                          </span>
                        )}
                        {/* 向きを変えるボタンは、ライブを映している間だけ出す（結果を目で確かめられるように） */}
                        {a && a.status !== 'closed' && video?.cameraId === c.id && video.kind === 'hls_live' && (c.ptz?.length ?? 0) > 0 && (
                          <span className="flex flex-wrap items-center gap-1" role="group" aria-label={`${c.name || 'カメラ'} の向き`}>
                            <span>向き</span>
                            {c.ptz!.map((p) => (
                              <button key={p} type="button" onClick={() => void turn(c.id, p)}
                                className="rounded border border-ge-line px-2 py-0.5 font-ge-mono dark:border-gedline">{p}</button>
                            ))}
                          </span>
                        )}
                      </figcaption>
                    </figure>
                  )
                })}
              </div>

              {ptzMsg && <p className="mt-2 text-xs text-ge-ink-3 dark:text-gedink2" role="status">{ptzMsg}</p>}
              <div className="mt-3 flex flex-wrap items-center gap-1" role="group" aria-label="静止画の時刻">
                {offsets.map((ms) => {
                  const any = detail.cameras.some((c) => have.has(`${c.id}/${ms}`))
                  const on = ms === offset
                  return (
                    <button key={ms} type="button" onClick={() => setOffset(ms)} aria-pressed={on}
                      className={`rounded border px-2 py-1 font-ge-mono text-xs tabular-nums ${on
                        ? 'border-ge-accent bg-ge-accent-soft text-ge-ink dark:border-gedaccent dark:bg-gedbg3 dark:text-gedink'
                        : 'border-ge-line dark:border-gedline'} ${any ? '' : 'opacity-40'}`}>
                      {offsetText(ms)}
                    </button>
                  )
                })}
              </div>
              <p className="mt-2 text-xs text-ge-ink-3 dark:text-gedink2">
                静止画 <span className="font-ge-mono tabular-nums">{got.toLocaleString('ja-JP')} / {want.toLocaleString('ja-JP')}</span> 枚
                {a && !a.frames_done && '（前後の分は、発報の 1〜2 分後に届きます）'}
              </p>
            </>
          )}
        </div>

        {a && a.status !== 'closed' && (
          <footer className="flex flex-wrap items-end gap-3 border-t border-ge-line px-4 py-3 dark:border-gedline">
            {a.status === 'unchecked' ? (
              <button type="button" disabled={busy} onClick={() => void act({ action: 'start' })}
                className="rounded border border-ge-line px-4 py-2 text-sm disabled:opacity-50 dark:border-gedline">確認を始める</button>
            ) : (
              <span className="pb-2 text-sm text-ge-ink-3 dark:text-gedink2">確認中{a.checking_by_name ? `（${a.checking_by_name}）` : ''}</span>
            )}
            <span className="flex-1" />
            <div>
              <label className="block text-xs text-ge-ink-3 dark:text-gedink2" htmlFor="ga-result">確認の結果</label>
              <select id="ga-result" value={result} onChange={(e) => setResult(e.target.value)}
                className="mt-1 rounded border border-ge-line bg-white px-2 py-1.5 text-sm dark:border-gedline dark:bg-gedbg">
                <option value="">選ぶ</option>
                {RESULTS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
              </select>
            </div>
            <div className="min-w-[14rem] flex-1">
              <label className="block text-xs text-ge-ink-3 dark:text-gedink2" htmlFor="ga-note">所見（任意）</label>
              <input id="ga-note" value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)}
                className="mt-1 w-full rounded border border-ge-line bg-white px-2 py-1.5 text-sm dark:border-gedline dark:bg-gedbg" />
            </div>
            <button type="button" disabled={busy || !result} onClick={() => void act({ action: 'close', result, note: note.trim() || undefined })}
              className="rounded bg-ge-accent px-4 py-2 text-sm font-medium text-white disabled:opacity-50 dark:bg-gedaccent dark:text-gedbg">確認済みにする</button>
          </footer>
        )}
      </div>
    </div>
  )
}
