'use client'

/**
 * 発報の映像の記録の一覧。施設・状態・期間で絞り、1 件ずつ確認票（PDF）を書き出す。
 * 読み出しは /api/admin/guard/alarm-views。静止画はここには出ない。
 */
import { useCallback, useEffect, useState } from 'react'

interface Store { id: string; name: string }
interface View {
  id: string; store_name: string; input_name: string; kind: string; occurred_at: string; late: boolean; status: string
  checking_by_name: string | null; closed_by_name: string | null; closed_at: string | null
  result: string | null; note: string | null; frames_purged: boolean; is_test?: boolean
}

const KIND: Record<string, string> = { intrusion: '侵入', fire: '火災', emergency: '非常', equipment: '設備', other: 'その他' }
const STATUS: Record<string, string> = { unchecked: '未確認', checking: '確認中', closed: '確認済み' }
const RESULT: Record<string, string> = { real: '異常あり', false_alarm: '誤報', test: '試験', unknown: '判断できず' }

const card = 'rounded-md border border-ge-line bg-white p-4 dark:border-gedline dark:bg-gedbg2'
const input = 'rounded border border-ge-line bg-white px-2 py-1.5 text-sm text-ge-ink dark:border-gedline dark:bg-gedbg dark:text-gedink'
const btn = 'rounded border border-ge-line px-3 py-1.5 text-sm text-ge-ink disabled:opacity-50 dark:border-gedline dark:text-gedink'
const th = 'border-b border-ge-line bg-ge-paper px-3 py-2 text-left text-xs font-medium text-ge-ink-3 dark:border-gedline dark:bg-gedbg3 dark:text-gedink2'
const td = 'border-b border-ge-line px-3 py-2 text-sm align-top dark:border-gedline'

const dt = (iso: string | null) => (iso ? new Date(iso).toLocaleString('ja-JP', { hour12: false }) : '')
/** 日付の欄（その土地の日付）を、その日の始まり・終わりの時刻にする。 */
const dayEdge = (d: string, end: boolean) => (d ? new Date(`${d}T${end ? '23:59:59' : '00:00:00'}`).toISOString() : '')

export function AlarmRecordsClient() {
  const [stores, setStores] = useState<Store[]>([])
  const [views, setViews] = useState<View[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [storeId, setStoreId] = useState('')
  const [status, setStatus] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (before: string | null) => {
    setBusy(true)
    try {
      const q = new URLSearchParams()
      if (storeId) q.set('store_id', storeId)
      if (status) q.set('status', status)
      if (from) q.set('from', dayEdge(from, false))
      if (to) q.set('to', dayEdge(to, true))
      if (before) q.set('before', before)
      const r = await fetch(`/api/admin/guard/alarm-views?${q}`, { cache: 'no-store' })
      if (!r.ok) { setMsg('読み出せませんでした。しばらくして、もう一度試してください。'); return }
      const j = await r.json() as { stores: Store[]; views: View[]; next_before: string | null }
      setStores(j.stores)
      setViews((prev) => (before ? [...prev, ...j.views] : j.views))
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

  return (
    <section className={card}>
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-xs text-ge-ink-3 dark:text-gedink2">施設
          <select value={storeId} onChange={(e) => setStoreId(e.target.value)} className={input + ' mt-1 block'}>
            <option value="">すべて</option>
            {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label className="text-xs text-ge-ink-3 dark:text-gedink2">状態
          <select value={status} onChange={(e) => setStatus(e.target.value)} className={input + ' mt-1 block'}>
            <option value="">すべて</option>
            {Object.keys(STATUS).map((k) => <option key={k} value={k}>{STATUS[k]}</option>)}
          </select>
        </label>
        <label className="text-xs text-ge-ink-3 dark:text-gedink2">いつから
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={input + ' mt-1 block font-ge-mono'} />
        </label>
        <label className="text-xs text-ge-ink-3 dark:text-gedink2">いつまで
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={input + ' mt-1 block font-ge-mono'} />
        </label>
      </div>
      <p className="mt-2 text-xs text-ge-ink-3 dark:text-gedink2">
        確認票には前後の静止画の抜粋が入ります。書き出すと、だれがいつ書き出したかが記録されます。
      </p>
      {msg && <p className="mt-2 text-sm text-ge-danger" role="alert">{msg}</p>}

      <div className="mt-3 overflow-x-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <th className={th}>起きた時刻</th><th className={th}>施設</th><th className={th}>入力</th><th className={th}>状態</th>
              <th className={th}>確認した警備員</th><th className={th}>結果と所見</th><th className={th} />
            </tr>
          </thead>
          <tbody>
            {views.length === 0 && !busy && (
              <tr><td className={td + ' text-ge-ink-3 dark:text-gedink2'} colSpan={7}>この条件の記録はありません。</td></tr>
            )}
            {views.map((v) => (
              <tr key={v.id}>
                <td className={td + ' whitespace-nowrap font-ge-mono text-xs tabular-nums'}>
                  {dt(v.occurred_at)}
                  {v.is_test && <span className="ml-2 rounded border border-ge-line px-1.5 py-0.5 font-sans text-xs dark:border-gedline">試験</span>}
                  {v.late && <span className="ml-2 rounded bg-[#F6EBDA] px-1.5 py-0.5 font-sans text-xs text-ge-warning dark:bg-[#2B2217]">遅れて受信</span>}
                </td>
                <td className={td}>{v.store_name}</td>
                <td className={td}>{v.input_name}<span className="ml-2 text-xs text-ge-ink-3 dark:text-gedink2">{KIND[v.kind] ?? v.kind}</span></td>
                <td className={td}>{STATUS[v.status] ?? v.status}</td>
                <td className={td}>
                  {v.closed_by_name ?? v.checking_by_name ?? ''}
                  {v.closed_at && <span className="block font-ge-mono text-xs tabular-nums text-ge-ink-3 dark:text-gedink2">{dt(v.closed_at)}</span>}
                </td>
                <td className={td}>
                  {v.result ? (RESULT[v.result] ?? v.result) : ''}
                  {v.note && <span className="block text-xs text-ge-ink-3 dark:text-gedink2">{v.note}</span>}
                  {v.frames_purged && <span className="block text-xs text-ge-ink-3 dark:text-gedink2">静止画は保存期間を過ぎて消してあります</span>}
                </td>
                <td className={td + ' whitespace-nowrap text-right'}>
                  <a className={btn} href={`/api/admin/guard/alarm-views/${v.id}/pdf`}>確認票を書き出す</a>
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
    </section>
  )
}
