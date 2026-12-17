'use client'

/**
 * 警備システムの閲覧の記録。だれが・いつ・どの発報や巡回の映像を見たか・確認したか・書き出したかを、
 * 施設・操作・警備員・期間で絞って見る。出るのは文字の記録だけ（映像は出ない）。
 * 読み出しは /api/admin/guard/access-log。
 */
import { useCallback, useEffect, useState } from 'react'

interface Store { id: string; name: string }
interface Operator { id: string; name: string; employee_no: string }
interface Row {
  id: number; accessed_at: string; action: string; store_name: string; station_name: string | null
  who: string; who_kind: 'operator' | 'admin' | 'support'; target: string; target_at: string | null
  camera_name: string | null; detail: string | null; by_support_grant: boolean
}

const ACTION: Record<string, string> = {
  alarm_view: '発報の映像を開いた', alarm_check: '発報の確認を始めた', alarm_close: '発報を確認済みにした',
  alarm_live: '発報のカメラのライブを開いた', alarm_playback: '発報のカメラの録画を開いた', alarm_ptz: 'カメラの向きを変えた',
  alarm_export: '確認票を書き出した',
  patrol_view: '巡回の静止画を開いた', patrol_check: '巡回の確認を始めた', patrol_close: '巡回を確認済みにした',
  patrol_export: '巡回レポートを書き出した',
}

const card = 'rounded-md border border-ge-line bg-white p-4 dark:border-gedline dark:bg-gedbg2'
const input = 'rounded border border-ge-line bg-white px-2 py-1.5 text-sm text-ge-ink dark:border-gedline dark:bg-gedbg dark:text-gedink'
const btn = 'rounded border border-ge-line px-3 py-1.5 text-sm text-ge-ink disabled:opacity-50 dark:border-gedline dark:text-gedink'
const th = 'border-b border-ge-line bg-ge-paper px-3 py-2 text-left text-xs font-medium text-ge-ink-3 dark:border-gedline dark:bg-gedbg3 dark:text-gedink2'
const td = 'border-b border-ge-line px-3 py-2 text-sm align-top dark:border-gedline'
const dim = 'text-xs text-ge-ink-3 dark:text-gedink2'

const dt = (iso: string | null) => (iso ? new Date(iso).toLocaleString('ja-JP', { hour12: false }) : '')
const dayEdge = (d: string, end: boolean) => (d ? new Date(`${d}T${end ? '23:59:59' : '00:00:00'}`).toISOString() : '')

export function AccessLogClient() {
  const [stores, setStores] = useState<Store[]>([])
  const [operators, setOperators] = useState<Operator[]>([])
  const [rows, setRows] = useState<Row[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [storeId, setStoreId] = useState('')
  const [action, setAction] = useState('')
  const [operatorId, setOperatorId] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (before: string | null) => {
    setBusy(true)
    try {
      const q = new URLSearchParams()
      if (storeId) q.set('store_id', storeId)
      if (action) q.set('action', action)
      if (operatorId) q.set('operator_id', operatorId)
      if (from) q.set('from', dayEdge(from, false))
      if (to) q.set('to', dayEdge(to, true))
      if (before) q.set('before', before)
      const r = await fetch(`/api/admin/guard/access-log?${q}`, { cache: 'no-store' })
      if (!r.ok) { setMsg('読み出せませんでした。しばらくして、もう一度試してください。'); return }
      const j = await r.json() as { stores: Store[]; operators: Operator[]; rows: Row[]; next_before: string | null }
      setStores(j.stores)
      setOperators(j.operators)
      setRows((prev) => (before ? [...prev, ...j.rows] : j.rows))
      setNext(j.next_before)
      setMsg(null)
    } catch {
      setMsg('読み出せませんでした。回線を確かめてください。')
    } finally {
      setBusy(false)
    }
  }, [storeId, action, operatorId, from, to])

  useEffect(() => {
    const t = setTimeout(() => { void load(null) }, 0)
    return () => clearTimeout(t)
  }, [load])

  return (
    <section className={card}>
      <div className="flex flex-wrap items-end gap-3">
        <label className={dim}>施設
          <select value={storeId} onChange={(e) => setStoreId(e.target.value)} className={input + ' mt-1 block'}>
            <option value="">すべて</option>
            {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label className={dim}>操作
          <select value={action} onChange={(e) => setAction(e.target.value)} className={input + ' mt-1 block'}>
            <option value="">すべて</option>
            {Object.keys(ACTION).map((k) => <option key={k} value={k}>{ACTION[k]}</option>)}
          </select>
        </label>
        <label className={dim}>警備員
          <select value={operatorId} onChange={(e) => setOperatorId(e.target.value)} className={input + ' mt-1 block'}>
            <option value="">すべて</option>
            {operators.map((o) => <option key={o.id} value={o.id}>{o.name}（{o.employee_no}）</option>)}
          </select>
        </label>
        <label className={dim}>いつから
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={input + ' mt-1 block font-ge-mono'} />
        </label>
        <label className={dim}>いつまで
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={input + ' mt-1 block font-ge-mono'} />
        </label>
      </div>
      <p className={'mt-2 ' + dim}>映像を見た・確認した・書き出した記録です。映像そのものは、ここには出ません。記録は消せません。</p>
      {msg && <p className="mt-2 text-sm text-ge-danger" role="alert">{msg}</p>}

      <div className="mt-3 overflow-x-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <th className={th}>時刻</th><th className={th}>だれが</th><th className={th}>操作</th><th className={th}>施設</th>
              <th className={th}>対象</th><th className={th}>席</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && !busy && <tr><td className={td + ' text-ge-ink-3 dark:text-gedink2'} colSpan={6}>この条件の記録はありません。</td></tr>}
            {rows.map((r) => (
              <tr key={r.id}>
                <td className={td + ' whitespace-nowrap font-ge-mono text-xs tabular-nums'}>{dt(r.accessed_at)}</td>
                <td className={td}>
                  {r.who}
                  {r.who_kind === 'admin' && <span className={'ml-2 ' + dim}>管理者</span>}
                  {r.by_support_grant && <span className="ml-2 rounded bg-[#F6EBDA] px-1.5 py-0.5 text-xs text-ge-warning dark:bg-[#2B2217]">承認のもとで閲覧</span>}
                </td>
                <td className={td}>
                  {ACTION[r.action] ?? r.action}
                  {r.detail && <span className={'ml-2 font-ge-mono ' + dim}>プリセット {r.detail}</span>}
                </td>
                <td className={td}>{r.store_name}</td>
                <td className={td}>
                  {r.target}
                  {r.target_at && <span className={'ml-2 font-ge-mono tabular-nums ' + dim}>{dt(r.target_at)}</span>}
                  {r.camera_name && <span className={'block ' + dim}>{r.camera_name}</span>}
                </td>
                <td className={td}>{r.station_name ?? ''}</td>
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
