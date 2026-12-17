'use client'

/**
 * 運営（当社）の閲覧の承認（警備システムの設定の画面の 1 欄）。
 *
 * 警備システムの静止画は、警備会社が契約先から預かった映像。運営は、ふだんは見られない。
 * 不具合の調査などで見せる必要があるとき、警備会社の管理者が、理由と時間（最長 24 時間）を決めて承認する。
 * 承認の間に運営が見た・書き出したことは、閲覧の記録に「承認のもとで閲覧」と残る。
 */
import { useCallback, useEffect, useState } from 'react'

interface Grant { id: string; reason: string; starts_at: string; ends_at: string; revoked_at: string | null }

const card = 'rounded-md border border-ge-line bg-white p-4 dark:border-gedline dark:bg-gedbg2'
const input = 'rounded border border-ge-line bg-white px-2 py-1.5 text-sm text-ge-ink dark:border-gedline dark:bg-gedbg dark:text-gedink'
const btn = 'rounded border border-ge-line px-3 py-1.5 text-sm text-ge-ink disabled:opacity-50 dark:border-gedline dark:text-gedink'
const dim = 'text-xs text-ge-ink-3 dark:text-gedink2'
const dt = (iso: string) => new Date(iso).toLocaleString('ja-JP', { hour12: false })

export function SupportGrantSection() {
  const [grants, setGrants] = useState<Grant[]>([])
  const [canGrant, setCanGrant] = useState(false)
  const [now, setNow] = useState<string>('')
  const [reason, setReason] = useState('')
  const [hours, setHours] = useState('4')
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/admin/guard/support-grants', { cache: 'no-store' })
      if (!r.ok) return
      const j = await r.json() as { grants: Grant[]; can_grant: boolean; now: string }
      setGrants(j.grants); setCanGrant(j.can_grant); setNow(j.now)
    } catch { /* 読めないときは、欄を空のままにする */ }
  }, [])
  useEffect(() => {
    const t = setTimeout(() => { void load() }, 0)
    return () => clearTimeout(t)
  }, [load])

  const active = grants.find((g) => !g.revoked_at && g.starts_at <= now && g.ends_at > now) ?? null

  const grant = async () => {
    if (!window.confirm(`運営（当社）が、警備システムの静止画を ${hours} 時間のあいだ見られるようにします。`)) return
    setBusy(true); setMsg(null)
    try {
      const r = await fetch('/api/admin/guard/support-grants', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: reason.trim(), hours: Number(hours) }),
      })
      setMsg(r.ok ? '承認しました。' : '承認できませんでした。理由と時間を確かめてください。')
      if (r.ok) { setReason(''); void load() }
    } catch { setMsg('送れませんでした。回線を確かめてください。') } finally { setBusy(false) }
  }
  const revoke = async (g: Grant) => {
    if (!window.confirm('承認を取り消します。運営は、その場で静止画を見られなくなります。')) return
    setBusy(true); setMsg(null)
    try {
      const r = await fetch(`/api/admin/guard/support-grants/${g.id}`, { method: 'DELETE' })
      setMsg(r.ok ? '取り消しました。' : '取り消せませんでした。')
      void load()
    } catch { setMsg('送れませんでした。回線を確かめてください。') } finally { setBusy(false) }
  }

  return (
    <section className={card}>
      <h2 className="text-sm font-bold">運営（当社）の閲覧の承認</h2>
      <p className={'mt-1 ' + dim}>
        警備システムの静止画（発報・巡回・基本画像）と、確認票・巡回レポートは、ふだんは運営には見えません。
        不具合の調査などで見せるときだけ、理由と時間を決めて承認してください（最長 24 時間）。承認の間に運営が見たことは、閲覧の記録に残ります。
      </p>
      <p className="mt-2 text-sm">
        いまの状態: {active
          ? <><b>承認中</b>（{dt(active.ends_at)} まで・{active.reason}）</>
          : <b>承認していません</b>}
        {active && canGrant && <button type="button" className={btn + ' ml-3'} disabled={busy} onClick={() => void revoke(active)}>取り消す</button>}
      </p>
      {canGrant ? (
        <form className="mt-3 flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); void grant() }}>
          <label className={dim + ' min-w-[16rem] flex-1'}>理由（200 文字まで）
            <input required maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="例 巡回の静止画が届かない件の調査" className={input + ' mt-1 block w-full'} />
          </label>
          <label className={dim}>時間（1〜24）
            <input type="number" min={1} max={24} value={hours} onChange={(e) => setHours(e.target.value)} className={input + ' mt-1 block w-20 font-ge-mono'} />
          </label>
          <button type="submit" className={btn} disabled={busy || !reason.trim()}>承認する</button>
        </form>
      ) : (
        <p className={'mt-2 ' + dim}>承認は、警備会社のテナントの管理者が行います。運営は承認できません。</p>
      )}
      {msg && <p className={'mt-2 ' + dim} role="status">{msg}</p>}
      {grants.length > 0 && (
        <ul className={'mt-3 space-y-0.5 ' + dim}>
          {grants.slice(0, 5).map((g) => (
            <li key={g.id}>
              <span className="font-ge-mono tabular-nums">{dt(g.starts_at)} 〜 {dt(g.revoked_at ?? g.ends_at)}</span>
              {g.revoked_at ? '（取り消し）' : ''} · {g.reason}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
