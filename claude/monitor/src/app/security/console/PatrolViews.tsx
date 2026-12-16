'use client'

/**
 * 管制の画面の巡回（確認待ちの一覧と、ポイントごとに基本画像と並べて確かめる窓）。
 *
 * - 一覧（施設・時刻・か所の数）は、2 秒ごとの問い合わせの返事から出す。社員番号が無くても見える
 * - 静止画は、社員番号を入れてから開く。開いたこと・所見・確認したことは、警備員の名前で記録される
 * - ポイントを 1 つずつ見る: 左が今回の 1 枚、右がふだんの様子（基本画像）。所見を選ぶと次のポイントへ進む
 */
import { useCallback, useEffect, useState } from 'react'

export interface OpenPatrol {
  id: string; store_name: string; trigger: 'scheduled' | 'manual'; captured_at: string | null; shots: number
  status: 'waiting' | 'checking'; checking_by_name: string | null
}
type Finding = 'normal' | 'abnormal' | 'unknown'
interface Shot {
  point_id: string; point_name: string; camera_name: string; checks: string[]
  status: 'pending' | 'completed' | 'failed'; reason: string | null; captured_at: string | null
  finding: Finding | null; answers: boolean[] | null; finding_note: string | null; checked_by_name: string | null
  url: string | null; baseline_url: string | null; baseline_period: 'day' | 'night' | null
}
interface Detail {
  run: { id: string; store_name: string; trigger: string; status: string; created_at: string; captured_at: string | null; checking_by_name: string | null }
  shots: Shot[]
}

const FINDINGS: Array<{ value: Finding; label: string }> = [
  { value: 'normal', label: '異常なし' }, { value: 'abnormal', label: '異常あり' }, { value: 'unknown', label: '判断できず' },
]
const FINDING_LABEL: Record<Finding, string> = { normal: '異常なし', abnormal: '異常あり', unknown: '判断できず' }
const REASON: Record<string, string> = { offline: 'カメラが応答しませんでした', ptz_failed: '向きを変えられませんでした', timeout: '時間内に撮れませんでした' }
const PERIOD: Record<string, string> = { day: '昼', night: '夜' }

const time = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString('ja-JP', { hour12: false }) : '')
const frame = 'flex aspect-video items-center justify-center overflow-hidden rounded bg-[#0E1013]'
const dim = 'text-xs text-ge-ink-3 dark:text-gedink2'

/** 確認待ち・確認中の巡回の一覧。 */
export function PatrolList({ patrols, total, hasOperator, onOpen }: {
  patrols: OpenPatrol[]; total: number; hasOperator: boolean; onOpen: (id: string) => void
}) {
  return (
    <section className="rounded-md border border-ge-line bg-white p-4 dark:border-gedline dark:bg-gedbg2">
      <h2 className="flex items-baseline gap-2 text-sm font-bold">
        確認待ちの巡回
        <span className="font-ge-mono text-xl tabular-nums">{total.toLocaleString('ja-JP')}</span>
        <span className="text-xs font-normal text-ge-ink-3 dark:text-gedink2">件</span>
      </h2>
      {patrols.length === 0 ? (
        <p className="mt-2 text-sm text-ge-ink-3 dark:text-gedink2">確認待ちの巡回はありません。</p>
      ) : (
        <ul className="mt-2 divide-y divide-ge-line dark:divide-gedline">
          {patrols.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
              <span className="font-ge-mono text-xs tabular-nums text-ge-ink-3 dark:text-gedink2">{time(p.captured_at)}</span>
              <span className="font-bold">{p.store_name}</span>
              <span className="font-ge-mono text-xs tabular-nums">{p.shots.toLocaleString('ja-JP')} か所</span>
              {p.trigger === 'manual' && <span className="rounded border border-ge-line px-1.5 py-0.5 text-xs dark:border-gedline">臨時</span>}
              {p.status === 'checking' && <span className={dim}>確認中{p.checking_by_name ? `（${p.checking_by_name}）` : ''}</span>}
              <span className="flex-1" />
              <button type="button" onClick={() => onOpen(p.id)} className="rounded border border-ge-line px-3 py-1 text-sm dark:border-gedline">
                {hasOperator ? '巡回を確かめる' : '担当を入力して開く'}
              </button>
            </li>
          ))}
        </ul>
      )}
      {total > patrols.length && <p className={'mt-2 ' + dim}>古いものから {patrols.length.toLocaleString('ja-JP')} 件を出しています。</p>}
    </section>
  )
}

/** 巡回 1 回を、ポイントごとに基本画像と並べて確かめる窓。 */
export function PatrolDialog({ id, onClose, onOperatorLost }: { id: string; onClose: () => void; onOperatorLost: () => void }) {
  const [detail, setDetail] = useState<Detail | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [at, setAt] = useState(0)
  const [answers, setAnswers] = useState<boolean[]>([])
  const [pointNote, setPointNote] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (): Promise<Detail | null> => {
    try {
      const r = await fetch(`/api/guard/console/patrols/${id}`, { cache: 'no-store' })
      if (r.status === 403) { onOperatorLost(); return null }
      if (r.status === 404) { setErr('この巡回は、この席からは見られません。'); return null }
      if (!r.ok) throw new Error(String(r.status))
      const d = await r.json() as Detail
      setDetail(d)
      setErr(null)
      return d
    } catch {
      setErr('巡回を取りに行けませんでした。回線を確かめてください。')
      return null
    }
  }, [id, onOperatorLost])

  // 開いたとき: 中身を読み、まだ所見の無い最初のポイントから始める
  useEffect(() => {
    let alive = true
    const t = setTimeout(async () => {
      const d = await load()
      if (!alive || !d) return
      const first = d.shots.findIndex((s) => s.status === 'completed' && s.finding === null)
      setAt(first >= 0 ? first : 0)
    }, 0)
    return () => { alive = false; clearTimeout(t) }
  }, [load])

  const shot = detail?.shots[at] ?? null
  // ポイントを移ったら、項目の答えとメモを、そのポイントに残っている値へ戻す
  useEffect(() => {
    const t = setTimeout(() => {
      setAnswers(shot ? (shot.answers ?? shot.checks.map(() => false)) : [])
      setPointNote(shot?.finding_note ?? '')
    }, 0)
    return () => clearTimeout(t)
  }, [shot])

  const post = async (body: Record<string, unknown>): Promise<boolean> => {
    setBusy(true)
    try {
      const r = await fetch(`/api/guard/console/patrols/${id}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      if (r.status === 403) { onOperatorLost(); return false }
      if (r.status === 409) {
        const j = await r.json().catch(() => ({})) as { error?: string }
        setErr(j.error === 'findings_missing' ? '所見の無いポイントが残っています。' : 'この巡回は、もう確認済みです。')
        return false
      }
      if (!r.ok) { setErr('記録できませんでした。もう一度試してください。'); return false }
      setErr(null)
      return true
    } catch {
      setErr('記録できませんでした。回線を確かめてください。')
      return false
    } finally {
      setBusy(false)
    }
  }

  const setFinding = async (finding: Finding) => {
    if (!shot || !detail) return
    const ok = await post({ action: 'point', point_id: shot.point_id, finding, answers: shot.checks.length > 0 ? answers : undefined, note: pointNote.trim() || undefined })
    if (!ok) return
    const d = await load()
    if (!d) return
    // 次の、まだ所見の無いポイントへ進む（無ければ、その場に留まる）
    const next = d.shots.findIndex((s, i) => i > at && s.status === 'completed' && s.finding === null)
    const any = next >= 0 ? next : d.shots.findIndex((s) => s.status === 'completed' && s.finding === null)
    if (any >= 0) setAt(any)
  }

  const close = async () => {
    if (await post({ action: 'close', note: note.trim() || undefined })) onClose()
  }

  const run = detail?.run
  const done = detail ? detail.shots.filter((s) => s.status === 'completed') : []
  const left = done.filter((s) => s.finding === null).length
  const closed = run?.status === 'closed'
  return (
    <div role="dialog" aria-modal="true" aria-label="巡回の確認" className="fixed inset-0 z-40 flex items-center justify-center bg-black/35 p-3">
      <div className="flex max-h-full w-full max-w-6xl flex-col rounded-[10px] border border-ge-line bg-white shadow-xl dark:border-gedline dark:bg-gedbg2">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-ge-line px-4 py-3 text-sm dark:border-gedline">
          <h2 className="text-base font-bold">{run ? `${run.store_name} · 巡回` : '巡回の確認'}</h2>
          {run && <span className="font-ge-mono text-xs tabular-nums text-ge-ink-3 dark:text-gedink2">{new Date(run.captured_at ?? run.created_at).toLocaleString('ja-JP', { hour12: false })}</span>}
          {run?.status === 'checking' && <span className={dim}>確認中{run.checking_by_name ? `（${run.checking_by_name}）` : ''}</span>}
          <span className="flex-1" />
          <button type="button" onClick={onClose} className="rounded border border-ge-line px-3 py-1 text-sm dark:border-gedline">閉じる</button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {err && <p className="mb-3 text-sm text-ge-danger" role="alert">{err}</p>}
          {!detail && !err && <p className="text-sm text-ge-ink-3 dark:text-gedink2">巡回を取りに行っています。</p>}
          {detail && (
            <>
              <div className="flex flex-wrap gap-1" role="group" aria-label="警備ポイント">
                {detail.shots.map((s, i) => (
                  <button key={s.point_id} type="button" onClick={() => setAt(i)} aria-pressed={i === at}
                    className={`rounded border px-2 py-1 text-xs ${i === at
                      ? 'border-ge-accent bg-ge-accent-soft text-ge-ink dark:border-gedaccent dark:bg-gedbg3 dark:text-gedink'
                      : 'border-ge-line dark:border-gedline'}`}>
                    {s.point_name}
                    <span className="ml-1.5 text-ge-ink-3 dark:text-gedink2">
                      {s.status !== 'completed' ? '撮れず' : s.finding ? FINDING_LABEL[s.finding] : '未'}
                    </span>
                  </button>
                ))}
              </div>

              {shot && (
                <div className="mt-3">
                  <div className="grid gap-3 md:grid-cols-2">
                    <figure>
                      <div className={frame}>
                        {shot.url
                          // eslint-disable-next-line @next/next/no-img-element -- 期限つきの番地の絵。最適化の経路を通さない
                          ? <img src={shot.url} alt={`${shot.point_name} 今回`} className="h-full w-full object-contain" />
                          : <span className="px-3 text-center text-xs text-[#9AA3AF]">{shot.status === 'failed' ? (REASON[shot.reason ?? ''] ?? '撮れませんでした') : '静止画がありません'}</span>}
                      </div>
                      <figcaption className={'mt-1 ' + dim}>今回 <span className="font-ge-mono tabular-nums">{time(shot.captured_at)}</span> · {shot.camera_name || 'カメラ'}</figcaption>
                    </figure>
                    <figure>
                      <div className={frame}>
                        {shot.baseline_url
                          // eslint-disable-next-line @next/next/no-img-element -- 期限つきの番地の絵。最適化の経路を通さない
                          ? <img src={shot.baseline_url} alt={`${shot.point_name} 基本画像`} className="h-full w-full object-contain" />
                          : <span className="px-3 text-center text-xs text-[#9AA3AF]">基本画像は、まだ登録されていません</span>}
                      </div>
                      <figcaption className={'mt-1 ' + dim}>基本画像{shot.baseline_period ? `（${PERIOD[shot.baseline_period]}）` : ''}</figcaption>
                    </figure>
                  </div>

                  {shot.status === 'completed' && !closed && (
                    <div className="mt-3 flex flex-wrap items-end gap-x-4 gap-y-2">
                      {shot.checks.length > 0 && (
                        <fieldset className="text-sm">
                          <legend className={dim}>確かめる項目（確かめたものに印）</legend>
                          {shot.checks.map((c, i) => (
                            <label key={c} className="mt-1 flex items-center gap-2">
                              <input type="checkbox" checked={answers[i] === true}
                                onChange={(e) => setAnswers((a) => shot.checks.map((_, j) => (j === i ? e.target.checked : a[j] === true)))} />{c}
                            </label>
                          ))}
                        </fieldset>
                      )}
                      <div className="min-w-[14rem] flex-1">
                        <label className={'block ' + dim} htmlFor="gp-point-note">このポイントのメモ（任意）</label>
                        <input id="gp-point-note" value={pointNote} maxLength={500} onChange={(e) => setPointNote(e.target.value)}
                          className="mt-1 w-full rounded border border-ge-line bg-white px-2 py-1.5 text-sm dark:border-gedline dark:bg-gedbg" />
                      </div>
                      <div className="flex gap-2" role="group" aria-label="所見">
                        {FINDINGS.map((f) => (
                          <button key={f.value} type="button" disabled={busy} onClick={() => void setFinding(f.value)} aria-pressed={shot.finding === f.value}
                            className={`rounded border px-4 py-2 text-sm disabled:opacity-50 ${shot.finding === f.value
                              ? 'border-ge-accent bg-ge-accent-soft dark:border-gedaccent dark:bg-gedbg3'
                              : 'border-ge-line dark:border-gedline'}`}>{f.label}</button>
                        ))}
                      </div>
                    </div>
                  )}
                  {shot.finding && (
                    <p className={'mt-2 ' + dim}>
                      所見: {FINDING_LABEL[shot.finding]}{shot.checked_by_name ? `（${shot.checked_by_name}）` : ''}{shot.finding_note ? ` · ${shot.finding_note}` : ''}
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {run && !closed && (
          <footer className="flex flex-wrap items-end gap-3 border-t border-ge-line px-4 py-3 dark:border-gedline">
            <span className="pb-2 text-sm text-ge-ink-3 dark:text-gedink2">
              所見 <span className="font-ge-mono tabular-nums">{(done.length - left).toLocaleString('ja-JP')} / {done.length.toLocaleString('ja-JP')}</span> か所
            </span>
            <div className="min-w-[14rem] flex-1">
              <label className={'block ' + dim} htmlFor="gp-note">巡回のまとめ（任意）</label>
              <input id="gp-note" value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)}
                className="mt-1 w-full rounded border border-ge-line bg-white px-2 py-1.5 text-sm dark:border-gedline dark:bg-gedbg" />
            </div>
            <button type="button" disabled={busy || left > 0 || done.length === 0} onClick={() => void close()}
              className="rounded bg-ge-accent px-4 py-2 text-sm font-medium text-white disabled:opacity-50 dark:bg-gedaccent dark:text-gedbg">確認済みにする</button>
          </footer>
        )}
      </div>
    </div>
  )
}
