'use client'

/**
 * 巡回の設定。施設を選び、警備ポイント（どのカメラの、どの向きを、何を確かめるために撮るか）と、
 * 巡回の時刻（平日と休日）を決める。「今すぐ巡回」で、その場で 1 回撮らせることもできる。
 *
 * 基本画像（ふだんの様子の 1 枚）は、巡回の記録の画面で、撮れた 1 枚から登録する。
 */
import { useCallback, useEffect, useState } from 'react'

interface Store { id: string; name: string }
interface Camera { id: string; name: string; channel: number }
interface Point { id: string; name: string; camera_id: string; ptz_preset: string | null; checks: string[]; sort: number; enabled: boolean }
interface Baseline { point_id: string; period: 'day' | 'night' }
interface Schedule { enabled: boolean; times: string[]; holiday_weekdays: number[]; holiday_dates: string[]; holiday_times: string[] }
interface Draft { id: string | null; name: string; cameraId: string; preset: string; checks: string; sort: string; enabled: boolean }

const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土']
const ERR: Record<string, string> = {
  invalid_body: '入力の形を確かめてください。',
  unknown_camera: 'この施設に無いカメラが選ばれています。',
  too_many_points: '警備ポイントの数が上限（64 件）に達しています。',
  guard_option_off: '「遠隔の巡回」のオプションが開いていません。',
  no_points: '撮れる警備ポイントがありません。ポイントを登録し、有効にしてください。',
  no_edge: 'この施設の G・VMS が見つかりません。',
  not_supported: 'この施設の G・VMS は、巡回の撮影に対応していません。G・VMS の版が古いか、ライセンスに「遠隔の巡回」のオプションが入っていません。警備ポイントと時刻の登録はできます。',
  busy: 'この施設は、いま巡回の撮影中です。終わってから試してください。',
}

const card = 'rounded-md border border-ge-line bg-white p-4 dark:border-gedline dark:bg-gedbg2'
const input = 'rounded border border-ge-line bg-white px-2 py-1.5 text-sm text-ge-ink dark:border-gedline dark:bg-gedbg dark:text-gedink'
const btn = 'rounded border border-ge-line px-3 py-1.5 text-sm text-ge-ink disabled:opacity-50 dark:border-gedline dark:text-gedink'
const th = 'border-b border-ge-line bg-ge-paper px-3 py-2 text-left text-xs font-medium text-ge-ink-3 dark:border-gedline dark:bg-gedbg3 dark:text-gedink2'
const td = 'border-b border-ge-line px-3 py-2 text-sm align-top dark:border-gedline'
const label = 'block text-xs text-ge-ink-3 dark:text-gedink2'
const sub = 'text-xs text-ge-ink-3 dark:text-gedink2'

const emptyDraft = (sort: number): Draft => ({ id: null, name: '', cameraId: '', preset: '', checks: '', sort: String(sort), enabled: true })
/** 欄の文字（空白・読点・改行で区切る）を、時刻や日付の並びにする。 */
const split = (s: string) => s.split(/[\s,、]+/).map((x) => x.trim()).filter(Boolean)

async function call(path: string, method: string, body?: unknown): Promise<{ ok: boolean; data: Record<string, unknown>; error: string | null }> {
  try {
    const r = await fetch(path, { method, cache: 'no-store', headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined })
    const data = await r.json().catch(() => ({})) as Record<string, unknown>
    const code = typeof data.error === 'string' ? data.error : ''
    return { ok: r.ok, data, error: r.ok ? null : (ERR[code] ?? '保存できませんでした。しばらくして、もう一度試してください。') }
  } catch {
    return { ok: false, data: {}, error: '送れませんでした。回線を確かめてください。' }
  }
}

export function PatrolSettingsClient() {
  const [stores, setStores] = useState<Store[]>([])
  const [storeId, setStoreId] = useState('')
  const [points, setPoints] = useState<Point[]>([])
  const [cameras, setCameras] = useState<Camera[]>([])
  const [baselines, setBaselines] = useState<Baseline[]>([])
  const [enabled, setEnabled] = useState(false)
  const [times, setTimes] = useState('')
  const [holidayTimes, setHolidayTimes] = useState('')
  const [holidayDays, setHolidayDays] = useState<number[]>([0, 6])
  const [holidayDates, setHolidayDates] = useState('')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)

  const load = useCallback(async (sid: string) => {
    const r = await call('/api/admin/guard/patrol-points' + (sid ? `?store_id=${sid}` : ''), 'GET')
    setLoaded(true)
    if (!r.ok) { setMsg(r.error); return }
    const st = (r.data.stores as Store[]) ?? []
    setStores(st)
    if (!sid) { if (st.length > 0) setStoreId(st[0].id); return }
    setPoints((r.data.points as Point[]) ?? [])
    setCameras((r.data.cameras as Camera[]) ?? [])
    setBaselines((r.data.baselines as Baseline[]) ?? [])
    const s = r.data.schedule as Schedule
    setEnabled(s.enabled)
    setTimes(s.times.join(' '))
    setHolidayTimes(s.holiday_times.join(' '))
    setHolidayDays(s.holiday_weekdays)
    setHolidayDates(s.holiday_dates.join(' '))
  }, [])

  useEffect(() => {
    const t = setTimeout(() => { void load(storeId) }, 0)
    return () => clearTimeout(t)
  }, [load, storeId])

  const saveSchedule = async () => {
    setBusy(true); setMsg(null)
    const r = await call('/api/admin/guard/patrol-schedule', 'PUT', {
      store_id: storeId, enabled, times: split(times), holiday_weekdays: holidayDays,
      holiday_dates: split(holidayDates), holiday_times: split(holidayTimes),
    })
    setBusy(false)
    setMsg(r.ok ? '巡回の時刻を保存しました。' : (r.data.error === 'invalid_body' ? '時刻は 09:00 の形、日付は 2027-01-01 の形で入れてください。' : r.error))
    if (r.ok) void load(storeId)
  }

  const savePoint = async () => {
    if (!draft) return
    const body = {
      name: draft.name.trim(), camera_id: draft.cameraId, ptz_preset: draft.preset.trim() || null,
      checks: draft.checks.split('\n'), sort: Number(draft.sort) || 0, enabled: draft.enabled,
    }
    setBusy(true); setMsg(null)
    const r = draft.id
      ? await call(`/api/admin/guard/patrol-points/${draft.id}`, 'PATCH', body)
      : await call('/api/admin/guard/patrol-points', 'POST', { ...body, store_id: storeId })
    setBusy(false)
    if (!r.ok) { setMsg(r.error); return }
    setDraft(null)
    setMsg('警備ポイントを保存しました。次の巡回から使われます。')
    void load(storeId)
  }

  const removePoint = async (p: Point) => {
    if (!window.confirm(`警備ポイント「${p.name}」を消します。基本画像も消えます。これまでの巡回の記録は残ります。`)) return
    const r = await call(`/api/admin/guard/patrol-points/${p.id}`, 'DELETE')
    setMsg(r.ok ? '消しました。' : r.error)
    void load(storeId)
  }

  const runNow = async () => {
    if (!window.confirm('この施設の巡回を、いま 1 回撮ります。PTZ のカメラは、撮る間だけ向きが変わります。')) return
    setBusy(true); setMsg(null)
    const r = await call('/api/admin/guard/patrol-runs', 'POST', { store_id: storeId })
    setBusy(false)
    setMsg(r.ok
      ? `撮影の指示を出しました（${Number(r.data.shots).toLocaleString('ja-JP')} か所）。撮れた分は、巡回の記録と管制の席に出ます。`
      : r.error)
  }

  const camName = (id: string) => cameras.find((c) => c.id === id)?.name || '（外したカメラ）'
  const hasBase = (id: string, period: 'day' | 'night') => baselines.some((b) => b.point_id === id && b.period === period)

  if (loaded && stores.length === 0) {
    return (
      <section className={card}>
        <p className="text-sm text-ge-ink-3 dark:text-gedink2">
          「遠隔の巡回」のオプションを開いた施設がありません。右上の歯車（設定）→ 拠点 → 施設の「編集」→ 店舗別オプションの「遠隔の巡回（警備システム）」に印を付けて、保存してください。
        </p>
        {msg && <p className="mt-2 text-sm text-ge-ink-3 dark:text-gedink2">{msg}</p>}
      </section>
    )
  }

  return (
    <>
      <section className={card}>
        <div className="flex flex-wrap items-center gap-3">
          <label className={label + ' flex items-center gap-2'}>施設
            <select value={storeId} onChange={(e) => { setDraft(null); setMsg(null); setStoreId(e.target.value) }} className={input}>
              {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </label>
          <span className="flex-1" />
          <button type="button" className={btn} disabled={busy || points.filter((p) => p.enabled).length === 0} onClick={runNow}>今すぐ巡回</button>
        </div>
        {msg && <p className="mt-2 text-sm text-ge-ink-2 dark:text-gedink" role="status">{msg}</p>}
      </section>

      <section className={card}>
        <h2 className="text-sm font-bold">巡回の時刻</h2>
        <p className={sub + ' mt-1'}>時刻は日本時間です。10 分ごとに確かめるので、撮り始めは最長で 10 分ほど後になります。</p>
        <label className="mt-3 flex items-center gap-2 text-sm">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />決めた時刻に巡回する
        </label>
        <div className="mt-3 grid gap-3 md:grid-cols-2">
          <label className={label}>平日の時刻（空白で区切る・24 個まで）
            <input value={times} onChange={(e) => setTimes(e.target.value)} placeholder="09:00 13:00 21:00" className={input + ' mt-1 block w-full font-ge-mono'} />
          </label>
          <label className={label}>休日の時刻
            <input value={holidayTimes} onChange={(e) => setHolidayTimes(e.target.value)} placeholder="00:00 06:00 12:00 18:00" className={input + ' mt-1 block w-full font-ge-mono'} />
          </label>
          <div>
            <span className={label}>休日にする曜日</span>
            <div className="mt-1 flex flex-wrap gap-3 text-sm">
              {WEEKDAYS.map((w, i) => (
                <label key={w} className="flex items-center gap-1">
                  <input type="checkbox" checked={holidayDays.includes(i)}
                    onChange={(e) => setHolidayDays((d) => (e.target.checked ? [...d, i] : d.filter((x) => x !== i)))} />{w}
                </label>
              ))}
            </div>
          </div>
          <label className={label}>休日にする日（祝日・休業日。空白で区切る・120 日まで）
            <textarea value={holidayDates} onChange={(e) => setHolidayDates(e.target.value)} rows={2} placeholder="2027-01-01 2027-01-11"
              className={input + ' mt-1 block w-full font-ge-mono'} />
          </label>
        </div>
        <div className="mt-3">
          <button type="button" className={btn} disabled={busy || !storeId} onClick={saveSchedule}>時刻を保存</button>
        </div>
      </section>

      <section className={card}>
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-sm font-bold">警備ポイント</h2>
          <span className={sub}>{points.length.toLocaleString('ja-JP')} 件（64 件まで）</span>
          <span className="flex-1" />
          <button type="button" className={btn} disabled={busy || !storeId || cameras.length === 0}
            onClick={() => setDraft(emptyDraft((points.at(-1)?.sort ?? 0) + 10))}>ポイントを足す</button>
        </div>
        <p className={sub + ' mt-1'}>
          並び順の小さいものから撮ります。同じカメラのポイントは続けて並べると、向きを変える回数が減ります。
          {cameras.length === 0 && ' この施設には、G・VMS のカメラがまだ登録されていません。'}
        </p>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full border-collapse">
            <thead>
              <tr>
                <th className={th}>並び順</th><th className={th}>名前</th><th className={th}>カメラ</th><th className={th}>プリセット</th>
                <th className={th}>確かめる項目</th><th className={th}>基本画像</th><th className={th}>状態</th><th className={th} />
              </tr>
            </thead>
            <tbody>
              {points.length === 0 && <tr><td className={td + ' text-ge-ink-3 dark:text-gedink2'} colSpan={8}>警備ポイントはまだありません。</td></tr>}
              {points.map((p) => (
                <tr key={p.id}>
                  <td className={td + ' font-ge-mono tabular-nums'}>{p.sort}</td>
                  <td className={td}>{p.name}</td>
                  <td className={td}>{camName(p.camera_id)}</td>
                  <td className={td + ' font-ge-mono text-xs'}>{p.ptz_preset ?? ''}</td>
                  <td className={td + ' text-xs'}>{p.checks.map((c) => <span key={c} className="block">{c}</span>)}</td>
                  <td className={td + ' text-xs'}>昼 {hasBase(p.id, 'day') ? '登録済み' : '未登録'}<span className="block">夜 {hasBase(p.id, 'night') ? '登録済み' : '未登録'}</span></td>
                  <td className={td}>{p.enabled ? '有効' : '止めている'}</td>
                  <td className={td + ' whitespace-nowrap text-right'}>
                    <button type="button" className={btn} onClick={() => setDraft({
                      id: p.id, name: p.name, cameraId: p.camera_id, preset: p.ptz_preset ?? '', checks: p.checks.join('\n'), sort: String(p.sort), enabled: p.enabled,
                    })}>直す</button>
                    <button type="button" className={btn + ' ml-2'} onClick={() => void removePoint(p)}>消す</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {draft && (
          <form className="mt-4 grid gap-3 rounded-md border border-ge-line p-4 md:grid-cols-2 dark:border-gedline"
            onSubmit={(e) => { e.preventDefault(); void savePoint() }}>
            <label className={label}>名前（40 文字まで）
              <input required maxLength={40} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="正面玄関のシャッター" className={input + ' mt-1 block w-full'} />
            </label>
            <label className={label}>カメラ
              <select required value={draft.cameraId} onChange={(e) => setDraft({ ...draft, cameraId: e.target.value })} className={input + ' mt-1 block w-full'}>
                <option value="">選んでください</option>
                {cameras.map((c) => <option key={c.id} value={c.id}>{c.name || `カメラ ${c.channel}`}</option>)}
              </select>
            </label>
            <label className={label}>PTZ のプリセット（固定のカメラは空のまま）
              <input maxLength={64} value={draft.preset} onChange={(e) => setDraft({ ...draft, preset: e.target.value })} placeholder="1" className={input + ' mt-1 block w-full font-ge-mono'} />
            </label>
            <label className={label}>並び順（小さいものから撮る）
              <input type="number" min={0} max={9999} value={draft.sort} onChange={(e) => setDraft({ ...draft, sort: e.target.value })} className={input + ' mt-1 block w-32 font-ge-mono'} />
            </label>
            <label className={label + ' md:col-span-2'}>確かめる項目（1 行に 1 つ・8 つまで・1 つ 60 文字まで）
              <textarea rows={4} value={draft.checks} onChange={(e) => setDraft({ ...draft, checks: e.target.value })}
                placeholder={'シャッターが閉まっている\n人や車が無い'} className={input + ' mt-1 block w-full'} />
            </label>
            <label className="flex items-center gap-2 text-sm md:col-span-2">
              <input type="checkbox" checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} />このポイントを巡回で撮る
            </label>
            <p className={sub + ' md:col-span-2'}>
              回す前の向きを答えない雲台は、撮ったあとに元の向きへ戻せません。そのカメラの最後のポイントに「元の向き」のプリセットを入れてください。
            </p>
            <div className="flex gap-2 md:col-span-2">
              <button type="submit" disabled={busy} className="rounded bg-ge-accent px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50 dark:bg-gedaccent dark:text-gedbg">保存</button>
              <button type="button" className={btn} onClick={() => setDraft(null)}>やめる</button>
            </div>
          </form>
        )}
      </section>
    </>
  )
}
