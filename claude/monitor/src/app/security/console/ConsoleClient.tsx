'use client'

/**
 * 管制の画面の本体（席の端末で開いたままにする）。
 *
 * - 最初に「監視を開始」を押してもらう。ブラウザは、利用者の操作があるまで音を鳴らせないため。
 *   押したときに、通知の許可と、画面を消さない指定（Wake Lock）も取る
 * - サーバへは 2 秒ごとに取りに行く（/api/guard/console/poll）。押し出しは使わない
 * - 映像や所見を扱う前に、担当の警備員が社員番号を入れる（暗証番号は使わない）。
 *   入れた直後に氏名を大きく出し、確かめてから効かせる
 * - 発報が届いたら、音と通知で知らせ、一覧に出す。映像は AlarmViews.tsx の窓で見る
 * - 巡回が撮り終わったら、確認待ちの一覧に出す（音は鳴らさない）。PatrolViews.tsx の窓で、基本画像と並べて確かめる
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { AlarmDialog, AlarmList, type OpenAlarm } from './AlarmViews'
import { PatrolDialog, PatrolList, type OpenPatrol } from './PatrolViews'

interface Operator { name: string; employee_no: string }
interface PollState {
  armed: boolean
  operator: Operator | null
  alarms: { unchecked: number; checking: number; open: OpenAlarm[] }
  patrols: { waiting: number; checking: number; open: OpenPatrol[] }
}
interface Props {
  stationName: string
  options: { alarm: boolean; patrol: boolean }
  initialArmed: boolean
  operatorIdleMin: number
}

const POLL_MS = 2000
/** 問い合わせがこれだけ続けて失敗したら「受信が切れています」と出す。 */
const FAILS_TO_WARN = 3

/** 短い知らせの音（ファイルを持たず、その場で作る）。 */
function beep(ctx: AudioContext, times = 2) {
  for (let i = 0; i < times; i++) {
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.value = 880
    gain.gain.setValueAtTime(0.0001, ctx.currentTime + i * 0.35)
    gain.gain.exponentialRampToValueAtTime(0.3, ctx.currentTime + i * 0.35 + 0.02)
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + i * 0.35 + 0.25)
    osc.connect(gain).connect(ctx.destination)
    osc.start(ctx.currentTime + i * 0.35)
    osc.stop(ctx.currentTime + i * 0.35 + 0.3)
  }
}

export function ConsoleClient({ stationName, options, initialArmed, operatorIdleMin }: Props) {
  const [armed, setArmed] = useState(initialArmed)
  const [state, setState] = useState<PollState | null>(null)
  const [fails, setFails] = useState(0)
  const [gone, setGone] = useState<string | null>(null) // 席の鍵が通らなくなった理由
  const [dialog, setDialog] = useState(false)
  const [clock, setClock] = useState('')
  const [openId, setOpenId] = useState<string | null>(null)
  const [openPatrolId, setOpenPatrolId] = useState<string | null>(null)
  // 社員番号を入れたあとに開く発報（「担当を入力して開く」を押したとき）
  const [pendingId, setPendingId] = useState<string | null>(null)
  const [pendingPatrolId, setPendingPatrolId] = useState<string | null>(null)
  // もう知らせた発報。最初の返事の分は鳴らさない（画面を開いた時点で残っていたもの）
  const known = useRef<Set<string> | null>(null)
  const audio = useRef<AudioContext | null>(null)
  const wake = useRef<{ release: () => Promise<void> } | null>(null)

  // 画面を消さない指定。タブが見える状態に戻るたびに取り直す（ブラウザは隠れると外す）
  const holdWake = useCallback(async () => {
    try {
      const nav = navigator as Navigator & { wakeLock?: { request: (t: 'screen') => Promise<{ release: () => Promise<void> }> } }
      if (nav.wakeLock && document.visibilityState === 'visible') wake.current = await nav.wakeLock.request('screen')
    } catch { /* 対応していない端末では、端末の設定に任せる */ }
  }, [])

  const arm = useCallback(async () => {
    try {
      const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      audio.current = new Ctx()
      await audio.current.resume()
      beep(audio.current, 1)
    } catch { /* 音を出せない端末でも続ける（画面には出る） */ }
    try { if ('Notification' in window && Notification.permission === 'default') await Notification.requestPermission() } catch { /* 許可が無くても続ける */ }
    await holdWake()
    setArmed(true)
    void fetch('/api/guard/station/state', { method: 'POST' }).catch(() => {})
  }, [holdWake])

  useEffect(() => {
    if (!armed) return
    const onVis = () => { if (document.visibilityState === 'visible') void holdWake() }
    document.addEventListener('visibilitychange', onVis)
    return () => { document.removeEventListener('visibilitychange', onVis); void wake.current?.release().catch(() => {}) }
  }, [armed, holdWake])

  // 2 秒ごとの問い合わせ。前の返事を待ってから次を出す（遅い回線で重ねない）
  useEffect(() => {
    if (!armed || gone) return
    let alive = true
    let timer: ReturnType<typeof setTimeout>
    const tick = async () => {
      try {
        const r = await fetch('/api/guard/console/poll', { cache: 'no-store' })
        if (!alive) return
        if (r.status === 401) { setGone(((await r.json().catch(() => ({}))) as { error?: string }).error ?? 'station_bad_key'); return }
        if (!r.ok) throw new Error(String(r.status))
        const next = await r.json() as PollState
        setState(next)
        setFails(0)
        // 新しく届いた発報を、音と通知で知らせる
        const ids = next.alarms.open.map((a) => a.id)
        const fresh = known.current ? next.alarms.open.filter((a) => !known.current!.has(a.id)) : []
        known.current = new Set(ids)
        if (fresh.length > 0) {
          if (audio.current) beep(audio.current, 3)
          try {
            if ('Notification' in window && Notification.permission === 'granted') {
              new Notification('発報', { body: `${fresh[0].store_name} · ${fresh[0].input_name}`, tag: fresh[0].id })
            }
          } catch { /* 通知を出せない端末でも、画面と音で知らせる */ }
        }
      } catch {
        if (alive) setFails((n) => n + 1)
      }
      if (alive) timer = setTimeout(tick, POLL_MS)
    }
    void tick()
    return () => { alive = false; clearTimeout(timer) }
  }, [armed, gone])

  useEffect(() => {
    const f = () => setClock(new Date().toLocaleString('ja-JP', { hour12: false }))
    f()
    const id = setInterval(f, 1000)
    return () => clearInterval(id)
  }, [])

  const endOperator = useCallback(async () => {
    await fetch('/api/guard/station/operator', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'end', reason: 'handover' }) }).catch(() => {})
    setState((s) => (s ? { ...s, operator: null } : s))
    setDialog(true)
  }, [])

  const operator = state?.operator ?? null
  const cut = fails >= FAILS_TO_WARN
  const openAlarm = (id: string) => {
    if (operator) { setOpenId(id); return }
    setPendingId(id)
    setDialog(true)
  }
  const openPatrol = (id: string) => {
    if (operator) { setOpenPatrolId(id); return }
    setPendingPatrolId(id)
    setDialog(true)
  }

  if (gone) {
    return (
      <Centered>
        <h1 className="text-xl font-bold text-ge-ink dark:text-gedink">この席は使えなくなりました</h1>
        <p className="mt-2 text-sm text-ge-ink-3 dark:text-gedink2">
          席が止められたか、契約か回線の設定が変わりました。管理者に確かめてください。
        </p>
        <button type="button" onClick={() => location.reload()}
          className="mt-5 rounded border border-ge-line px-4 py-2 text-sm text-ge-ink dark:border-gedline dark:text-gedink">読み直す</button>
      </Centered>
    )
  }

  if (!armed) {
    return (
      <Centered>
        <p className="font-ge-mono text-xs tracking-wide text-ge-ink-3 dark:text-gedink2">G・VMS-Cloud 警備システム · {stationName}</p>
        <h1 className="mt-2 text-xl font-bold text-ge-ink dark:text-gedink">この席は、まだ監視を始めていません</h1>
        <p className="mt-2 text-sm text-ge-ink-3 dark:text-gedink2">発報の音と通知を出すために、最初に 1 回押してください。</p>
        <button type="button" onClick={arm}
          className="mt-5 rounded bg-ge-accent px-5 py-2.5 text-sm font-medium text-white dark:bg-gedaccent dark:text-gedbg">監視を開始</button>
      </Centered>
    )
  }

  return (
    <div className="flex min-h-screen flex-col bg-ge-paper text-ge-ink dark:bg-gedbg dark:text-gedink">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-ge-line bg-white px-4 py-2.5 text-sm dark:border-gedline dark:bg-gedbg2">
        <span className="font-ge-display font-semibold">G・VMS-Cloud</span>
        <span className="font-bold">警備システム</span>
        <span className="flex-1" />
        <span className="font-ge-mono text-xs tabular-nums text-ge-ink-3 dark:text-gedink2">{clock}</span>
        <span className="rounded border border-ge-line px-2 py-0.5 text-xs text-ge-ink-3 dark:border-gedline dark:text-gedink2">{stationName}</span>
        {operator ? (
          <>
            <span>担当 <b>{operator.name}</b></span>
            <button type="button" onClick={endOperator}
              className="rounded border border-ge-line px-3 py-1 text-sm dark:border-gedline">交代</button>
          </>
        ) : (
          <button type="button" onClick={() => setDialog(true)}
            className="rounded bg-ge-accent px-3 py-1 text-sm font-medium text-white dark:bg-gedaccent dark:text-gedbg">担当を入力</button>
        )}
      </header>

      <div className="flex flex-wrap items-center gap-3 border-b border-ge-line bg-ge-paper-2 px-4 py-1.5 text-xs dark:border-gedline dark:bg-gedbg3">
        <span className="font-bold">管制</span>
        {options.alarm && <span className="text-ge-ink-3 dark:text-gedink2">発報の映像</span>}
        {options.patrol && <span className="text-ge-ink-3 dark:text-gedink2">巡回</span>}
        <span className="flex-1" />
        {cut ? (
          <span className="rounded bg-[#F6EBDA] px-2 py-0.5 font-medium text-ge-warning dark:bg-[#2B2217]">受信が切れています（つなぎ直しています）</span>
        ) : (
          <span className="rounded bg-[#E5F0E9] px-2 py-0.5 font-medium text-ge-success dark:bg-[#18271F]">監視中</span>
        )}
        <button type="button" onClick={() => audio.current && beep(audio.current)}
          className="rounded border border-ge-line px-2 py-0.5 dark:border-gedline">音を試す</button>
      </div>

      <main className="grid flex-1 gap-4 p-4 md:grid-cols-2">
        {options.alarm && (
          <AlarmList alarms={state?.alarms.open ?? []} total={(state?.alarms.unchecked ?? 0) + (state?.alarms.checking ?? 0)}
            hasOperator={!!operator} onOpen={openAlarm} />
        )}
        {options.patrol && (
          <PatrolList patrols={state?.patrols.open ?? []} total={(state?.patrols.waiting ?? 0) + (state?.patrols.checking ?? 0)}
            hasOperator={!!operator} onOpen={openPatrol} />
        )}
        {!operator && (
          <p className="text-sm text-ge-ink-3 md:col-span-2 dark:text-gedink2">
            映像を開く前に、担当の警備員の社員番号を入れてください。操作が {operatorIdleMin} 分無いと切れます。
          </p>
        )}
      </main>

      {openId && (
        <AlarmDialog id={openId} onClose={() => setOpenId(null)}
          onOperatorLost={() => { setPendingId(openId); setOpenId(null); setState((s) => (s ? { ...s, operator: null } : s)); setDialog(true) }} />
      )}
      {openPatrolId && (
        <PatrolDialog id={openPatrolId} onClose={() => setOpenPatrolId(null)}
          onOperatorLost={() => { setPendingPatrolId(openPatrolId); setOpenPatrolId(null); setState((s) => (s ? { ...s, operator: null } : s)); setDialog(true) }} />
      )}
      {dialog && (
        <OperatorDialog
          onClose={() => { setDialog(false); setPendingId(null); setPendingPatrolId(null) }}
          onStarted={(op) => {
            setState((s) => (s ? { ...s, operator: op } : s)); setDialog(false)
            if (pendingId) { setOpenId(pendingId); setPendingId(null) }
            else if (pendingPatrolId) { setOpenPatrolId(pendingPatrolId); setPendingPatrolId(null) }
          }}
          idleMin={operatorIdleMin}
        />
      )}
    </div>
  )
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-ge-paper px-4 dark:bg-gedbg">
      <div className="w-full max-w-md rounded-[10px] border border-ge-line bg-white p-6 text-center dark:border-gedline dark:bg-gedbg2">{children}</div>
    </main>
  )
}

/** 社員番号の入力。番号 → 氏名を大きく出す → 「この名前で始める」で効く。 */
function OperatorDialog({ onClose, onStarted, idleMin }: { onClose: () => void; onStarted: (op: Operator) => void; idleMin: number }) {
  const [no, setNo] = useState('')
  const [found, setFound] = useState<Operator | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [warn, setWarn] = useState(false)

  const call = async (action: 'lookup' | 'start') => {
    setBusy(true); setErr(null)
    try {
      const r = await fetch('/api/guard/station/operator', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, employee_no: no.trim() }),
      })
      const j = await r.json().catch(() => ({})) as { operator?: Operator; also_active_elsewhere?: boolean }
      if (r.status === 404) { setErr('この社員番号は登録されていません。'); return }
      if (r.status === 429) { setErr('入力が続いたため、しばらく受け付けません。5 分ほど待ってください。'); return }
      if (!r.ok || !j.operator) { setErr('確かめられませんでした。番号の形と回線を確かめてください。'); return }
      if (action === 'lookup') { setFound(j.operator); return }
      if (j.also_active_elsewhere) { setWarn(true); setFound(j.operator); return }
      onStarted(j.operator)
    } catch {
      setErr('確かめられませんでした。回線を確かめてください。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div role="dialog" aria-modal="true" aria-label="担当の警備員" className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4">
      <div className="w-full max-w-sm rounded-[10px] border border-ge-line bg-white p-5 shadow-xl dark:border-gedline dark:bg-gedbg2">
        {warn && found ? (
          <>
            <h2 className="text-base font-bold">ほかの席でも、同じ番号が使われています</h2>
            <p className="mt-2 text-sm text-ge-ink-3 dark:text-gedink2">{found.name} さんの番号が、別の席でも効いています。管理者に知らされます。</p>
            <div className="mt-4 flex justify-end">
              <button type="button" onClick={() => onStarted(found)} className="rounded bg-ge-accent px-4 py-2 text-sm font-medium text-white dark:bg-gedaccent dark:text-gedbg">続ける</button>
            </div>
          </>
        ) : found ? (
          <>
            <h2 className="text-base font-bold">この名前で始めます</h2>
            <p className="mt-3 text-[32px] font-bold leading-tight">{found.name}</p>
            <p className="mt-1 font-ge-mono text-xs text-ge-ink-3 dark:text-gedink2">社員番号 {found.employee_no}</p>
            <p className="mt-2 text-xs text-ge-ink-3 dark:text-gedink2">操作が {idleMin} 分無いとき・巡回を終えたとき・「交代」を押したときに切れます。</p>
            {err && <p className="mt-2 text-sm text-ge-danger">{err}</p>}
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" onClick={() => { setFound(null); setErr(null) }} className="rounded border border-ge-line px-4 py-2 text-sm dark:border-gedline">入れ直す</button>
              <button type="button" disabled={busy} onClick={() => call('start')} className="rounded bg-ge-accent px-4 py-2 text-sm font-medium text-white disabled:opacity-50 dark:bg-gedaccent dark:text-gedbg">この名前で始める</button>
            </div>
          </>
        ) : (
          <form onSubmit={(e) => { e.preventDefault(); if (no.trim()) void call('lookup') }}>
            <h2 className="text-base font-bold">担当の警備員</h2>
            <label className="mt-3 block text-xs text-ge-ink-3 dark:text-gedink2" htmlFor="guard-employee-no">社員番号</label>
            <input id="guard-employee-no" autoFocus inputMode="numeric" autoComplete="off" value={no} maxLength={20}
              onChange={(e) => setNo(e.target.value)}
              className="mt-1 w-full rounded border border-ge-line bg-white px-3 py-2 font-ge-mono text-xl tracking-wider dark:border-gedline dark:bg-gedbg" />
            {err && <p className="mt-2 text-sm text-ge-danger">{err}</p>}
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" onClick={onClose} className="rounded border border-ge-line px-4 py-2 text-sm dark:border-gedline">やめる</button>
              <button type="submit" disabled={busy || !no.trim()} className="rounded bg-ge-accent px-4 py-2 text-sm font-medium text-white disabled:opacity-50 dark:bg-gedaccent dark:text-gedbg">確かめる</button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}
