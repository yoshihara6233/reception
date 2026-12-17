'use client'

/**
 * 巡回の記録の一覧。施設・状態・期間で絞り、1 件を開くと、ポイントごとの静止画・基本画像・所見が出る。
 * 撮れた 1 枚を、そのポイントの基本画像（昼・夜）として登録できる。見る場所の枠も、ここで絵の上に描く。
 * 巡回 1 回ごとに、巡回レポート（PDF）を書き出せる。
 * 読み出しは /api/admin/guard/patrol-runs。静止画は 1 件を開いたときだけ読む（開いたことは記録される）。
 */
import { useCallback, useEffect, useState } from 'react'
import { PatrolPicture, type Region } from '../PatrolPicture'

interface Store { id: string; name: string }
interface Run {
  id: string; store_name: string; trigger: string; status: string; shots: number; created_at: string; captured_at: string | null
  checking_by_name: string | null; closed_by_name: string | null; closed_at: string | null
  result: string | null; note: string | null; frames_purged: boolean
}
interface Shot {
  point_id: string; point_name: string; status: string; reason: string | null; captured_at: string | null
  finding: string | null; finding_note: string | null; checked_by_name: string | null
  url: string | null; baseline_url: string | null; baseline_period: 'day' | 'night' | null; region: Region | null
}

const STATUS: Record<string, string> = { capturing: '撮影中', waiting: '確認待ち', checking: '確認中', closed: '確認済み', failed: '撮れなかった' }
const RESULT: Record<string, string> = { normal: '異常なし', abnormal: '異常あり', unknown: '判断できず' }
const REASON: Record<string, string> = { offline: 'カメラが応答しない', ptz_failed: '向きを変えられない', timeout: '時間切れ' }
const PERIOD: Record<string, string> = { day: '昼', night: '夜' }

const card = 'rounded-md border border-ge-line bg-white p-4 dark:border-gedline dark:bg-gedbg2'
const input = 'rounded border border-ge-line bg-white px-2 py-1.5 text-sm text-ge-ink dark:border-gedline dark:bg-gedbg dark:text-gedink'
const btn = 'rounded border border-ge-line px-3 py-1.5 text-sm text-ge-ink disabled:opacity-50 dark:border-gedline dark:text-gedink'
const th = 'border-b border-ge-line bg-ge-paper px-3 py-2 text-left text-xs font-medium text-ge-ink-3 dark:border-gedline dark:bg-gedbg3 dark:text-gedink2'
const td = 'border-b border-ge-line px-3 py-2 text-sm align-top dark:border-gedline'
const dim = 'text-xs text-ge-ink-3 dark:text-gedink2'

const dt = (iso: string | null) => (iso ? new Date(iso).toLocaleString('ja-JP', { hour12: false }) : '')
const dayEdge = (d: string, end: boolean) => (d ? new Date(`${d}T${end ? '23:59:59' : '00:00:00'}`).toISOString() : '')

export function PatrolRecordsClient() {
  const [stores, setStores] = useState<Store[]>([])
  const [runs, setRuns] = useState<Run[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [storeId, setStoreId] = useState('')
  const [status, setStatus] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  const [shots, setShots] = useState<Shot[] | null>(null)
  // 枠を描いている途中のポイント
  const [drawing, setDrawing] = useState<string | null>(null)

  const load = useCallback(async (before: string | null) => {
    setBusy(true)
    try {
      const q = new URLSearchParams()
      if (storeId) q.set('store_id', storeId)
      if (status) q.set('status', status)
      if (from) q.set('from', dayEdge(from, false))
      if (to) q.set('to', dayEdge(to, true))
      if (before) q.set('before', before)
      const r = await fetch(`/api/admin/guard/patrol-runs?${q}`, { cache: 'no-store' })
      if (!r.ok) { setMsg('読み出せませんでした。しばらくして、もう一度試してください。'); return }
      const j = await r.json() as { stores: Store[]; runs: Run[]; next_before: string | null }
      setStores(j.stores)
      setRuns((prev) => (before ? [...prev, ...j.runs] : j.runs))
      setNext(j.next_before)
      setMsg(null)
    } catch {
      setMsg('読み出せませんでした。回線を確かめてください。')
    } finally {
      setBusy(false)
    }
  }, [storeId, status, from, to])

  useEffect(() => {
    const t = setTimeout(() => { void load(null) }, 0)
    return () => clearTimeout(t)
  }, [load])

  const openRun = useCallback(async (id: string) => {
    setOpenId(id); setShots(null); setDrawing(null)
    try {
      const r = await fetch(`/api/admin/guard/patrol-runs/${id}`, { cache: 'no-store' })
      if (!r.ok) {
        const code = ((await r.json().catch(() => ({}))) as { error?: string }).error
        setMsg(code === 'support_grant_required'
          ? '運営は、警備会社の管理者の承認が効いている間だけ、静止画を見られます（警備システムの設定 → 運営の閲覧の承認）。'
          : '巡回の中身を読み出せませんでした。')
        setOpenId(null); return
      }
      setShots(((await r.json()) as { shots: Shot[] }).shots)
    } catch {
      setMsg('巡回の中身を読み出せませんでした。回線を確かめてください。'); setOpenId(null)
    }
  }, [])

  const setBaseline = async (s: Shot, period: 'day' | 'night') => {
    if (!openId) return
    if (!window.confirm(`「${s.point_name}」の${PERIOD[period]}の基本画像を、この 1 枚にします。前の基本画像は消えます。`)) return
    setBusy(true)
    try {
      const r = await fetch(`/api/admin/guard/patrol-points/${s.point_id}/baseline`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ run_id: openId, period }),
      })
      const code = r.ok ? '' : ((await r.json().catch(() => ({}))) as { error?: string }).error
      setMsg(r.ok ? `「${s.point_name}」の${PERIOD[period]}の基本画像を登録しました。`
        : code === 'not_found' ? 'この警備ポイントは、もう消されています。' : '基本画像を登録できませんでした。')
      if (r.ok) void openRun(openId)
    } catch {
      setMsg('基本画像を登録できませんでした。回線を確かめてください。')
    } finally {
      setBusy(false)
    }
  }

  const setRegion = async (s: Shot, region: Region | null) => {
    if (!openId) return
    setBusy(true)
    try {
      const r = await fetch(`/api/admin/guard/patrol-points/${s.point_id}/region`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ region, run_id: openId }),
      })
      setMsg(r.ok ? (region ? `「${s.point_name}」の見る場所の枠を決めました。次の巡回から、確認の画面に出ます。` : `「${s.point_name}」の枠を外しました。`)
        : r.status === 404 ? 'この警備ポイントは、もう消されています。' : '枠を保存できませんでした。')
      setDrawing(null)
      if (r.ok) void openRun(openId)
    } catch {
      setMsg('枠を保存できませんでした。回線を確かめてください。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className={card}>
      <div className="flex flex-wrap items-end gap-3">
        <label className={dim}>施設
          <select value={storeId} onChange={(e) => setStoreId(e.target.value)} className={input + ' mt-1 block'}>
            <option value="">すべて</option>
            {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label className={dim}>状態
          <select value={status} onChange={(e) => setStatus(e.target.value)} className={input + ' mt-1 block'}>
            <option value="">すべて</option>
            {Object.keys(STATUS).map((k) => <option key={k} value={k}>{STATUS[k]}</option>)}
          </select>
        </label>
        <label className={dim}>いつから
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={input + ' mt-1 block font-ge-mono'} />
        </label>
        <label className={dim}>いつまで
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={input + ' mt-1 block font-ge-mono'} />
        </label>
        <span className="flex-1" />
        <button type="button" className={btn} disabled={busy} onClick={() => void load(null)}>読み直す</button>
      </div>
      <p className={'mt-2 ' + dim}>静止画を開く・レポートを書き出すと、だれがいつ行ったかが記録されます。確認は、管制の席で警備員が行います。</p>
      {msg && <p className="mt-2 text-sm text-ge-ink-2 dark:text-gedink" role="status">{msg}</p>}

      <div className="mt-3 overflow-x-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <th className={th}>始めた時刻</th><th className={th}>施設</th><th className={th}>きっかけ</th><th className={th}>か所</th>
              <th className={th}>状態</th><th className={th}>確認した警備員</th><th className={th}>結果とまとめ</th><th className={th} />
            </tr>
          </thead>
          <tbody>
            {runs.length === 0 && !busy && <tr><td className={td + ' text-ge-ink-3 dark:text-gedink2'} colSpan={8}>この条件の記録はありません。</td></tr>}
            {runs.map((r) => (
              <tr key={r.id} className={r.id === openId ? 'bg-ge-accent-soft dark:bg-gedbg3' : ''}>
                <td className={td + ' whitespace-nowrap font-ge-mono text-xs tabular-nums'}>{dt(r.created_at)}</td>
                <td className={td}>{r.store_name}</td>
                <td className={td}>{r.trigger === 'manual' ? '今すぐ巡回' : '決めた時刻'}</td>
                <td className={td + ' font-ge-mono tabular-nums'}>{r.shots.toLocaleString('ja-JP')}</td>
                <td className={td}>{STATUS[r.status] ?? r.status}</td>
                <td className={td}>
                  {r.closed_by_name ?? r.checking_by_name ?? ''}
                  {r.closed_at && <span className={'block font-ge-mono tabular-nums ' + dim}>{dt(r.closed_at)}</span>}
                </td>
                <td className={td}>
                  {r.result ? (RESULT[r.result] ?? r.result) : ''}
                  {r.note && <span className={'block ' + dim}>{r.note}</span>}
                  {r.frames_purged && <span className={'block ' + dim}>静止画は保存期間を過ぎて消してあります</span>}
                </td>
                <td className={td + ' whitespace-nowrap text-right'}>
                  {r.status !== 'capturing' && (
                    <>
                      <button type="button" className={btn} onClick={() => void openRun(r.id)}>中身を開く</button>
                      <a className={btn + ' ml-2'} href={`/api/admin/guard/patrol-runs/${r.id}/pdf`}>レポートを書き出す</a>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {next && (
        <div className="mt-3 text-center">
          <button type="button" className={btn} disabled={busy} onClick={() => void load(next)}>続きを読む</button>
        </div>
      )}

      {openId && (
        <div className="mt-4 rounded-md border border-ge-line p-4 dark:border-gedline">
          <div className="flex items-center gap-3">
            <h2 className="text-sm font-bold">巡回の中身</h2>
            <span className="flex-1" />
            <button type="button" className={btn} onClick={() => { setOpenId(null); setShots(null) }}>閉じる</button>
          </div>
          {!shots && <p className={'mt-2 ' + dim}>読み出しています。</p>}
          {shots && shots.length === 0 && <p className={'mt-2 ' + dim}>ポイントの記録がありません。</p>}
          {shots?.map((s) => (
            <div key={s.point_id} className="mt-4 border-t border-ge-line pt-3 dark:border-gedline">
              <p className="text-sm font-bold">{s.point_name}
                <span className={'ml-3 font-normal ' + dim}>
                  {s.status === 'completed' ? (s.finding ? `${RESULT[s.finding] ?? s.finding}${s.checked_by_name ? `（${s.checked_by_name}）` : ''}` : '所見はまだありません')
                    : `撮れなかった（${REASON[s.reason ?? ''] ?? '理由なし'}）`}
                  {s.finding_note ? ` · ${s.finding_note}` : ''}
                </span>
              </p>
              <div className="mt-2 grid gap-3 md:grid-cols-2">
                <figure>
                  <PatrolPicture src={s.url} alt={`${s.point_name} 今回`} region={s.region} empty="静止画がありません"
                    onDraw={drawing === s.point_id ? (r) => void setRegion(s, r) : undefined} />
                  <figcaption className={'mt-1 flex flex-wrap items-center gap-2 ' + dim}>
                    <span>今回 <span className="font-ge-mono tabular-nums">{dt(s.captured_at)}</span></span>
                    {s.url && (
                      <>
                        <button type="button" className={btn} disabled={busy} onClick={() => void setBaseline(s, 'day')}>昼の基本画像にする</button>
                        <button type="button" className={btn} disabled={busy} onClick={() => void setBaseline(s, 'night')}>夜の基本画像にする</button>
                        <button type="button" className={btn} disabled={busy} aria-pressed={drawing === s.point_id}
                          onClick={() => setDrawing((d) => (d === s.point_id ? null : s.point_id))}>
                          {drawing === s.point_id ? '枠を描くのをやめる' : '見る場所の枠を描く'}
                        </button>
                        {s.region && <button type="button" className={btn} disabled={busy} onClick={() => void setRegion(s, null)}>枠を外す</button>}
                        {drawing === s.point_id && <span>絵の上を押したまま動かして、四角で囲んでください。</span>}
                      </>
                    )}
                  </figcaption>
                </figure>
                <figure>
                  <PatrolPicture src={s.baseline_url} alt={`${s.point_name} 基本画像`} region={s.region} empty="基本画像は、まだ登録されていません" />
                  <figcaption className={'mt-1 ' + dim}>基本画像{s.baseline_period ? `（${PERIOD[s.baseline_period]}）` : ''}</figcaption>
                </figure>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
