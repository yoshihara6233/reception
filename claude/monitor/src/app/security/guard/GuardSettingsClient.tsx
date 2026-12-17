'use client'

/**
 * 警備システムの設定の本体。席・警備員・設定の 3 つの欄。
 * 読み書きはすべて /api/admin/guard/*。登録コードは、出した直後のこの画面にだけ出る。
 */
import { useCallback, useEffect, useState } from 'react'

interface Station {
  id: string; name: string; store_ids: string[] | null
  enroll_expires_at: string | null; enrolled_at: string | null; armed_at: string | null; last_seen_at: string | null
}
interface Operator { id: string; employee_no: string; name: string; active: boolean; disabled_at: string | null }
interface Settings { operator_idle_min: number; station_ip_allow: string[]; alarm_retention_days?: number }
interface IssuedCode { stationName: string; code: string; expiresAt: string }

const ERR: Record<string, string> = {
  name_taken: '同じ名前の席があります。',
  employee_no_taken: 'この社員番号は、もう登録されています。',
  invalid_body: '入力の形を確かめてください。',
  invalid_ip_entry: '回線の書き方を確かめてください（例 203.0.113.0/28）。',
  station_has_records: 'この席には確認の記録があるため、消せません。止めることはできます。',
  tenant_admin_only: '席の登録コードは、警備会社のテナントの管理者だけが出せます（運営は出せません）。',
  too_many_stations: '席の数が上限に達しています。',
  too_many_operators: '警備員の数が上限に達しています。',
}

async function api(path: string, method: string, body?: unknown): Promise<{ ok: boolean; data: Record<string, unknown>; error: string | null }> {
  try {
    const r = await fetch(path, { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined })
    const data = r.status === 204 ? {} : await r.json().catch(() => ({})) as Record<string, unknown>
    const code = typeof data.error === 'string' ? data.error : ''
    return { ok: r.ok, data, error: r.ok ? null : (ERR[code] ?? '保存できませんでした。しばらくして、もう一度試してください。') }
  } catch {
    return { ok: false, data: {}, error: '送れませんでした。回線を確かめてください。' }
  }
}

/** 席の状態。合図が 1 分以内なら監視中。 */
function stationStatus(s: Station, now: number): { label: string; tone: 'ok' | 'warn' | 'mute' } {
  if (!s.enrolled_at) {
    const waiting = s.enroll_expires_at && new Date(s.enroll_expires_at).getTime() > now
    return waiting ? { label: '登録待ち', tone: 'warn' } : { label: '未登録', tone: 'mute' }
  }
  const seen = s.last_seen_at ? now - new Date(s.last_seen_at).getTime() : Infinity
  if (s.armed_at && seen < 60_000) return { label: '監視中', tone: 'ok' }
  return { label: '待機していない', tone: 'warn' }
}

const TONE = {
  ok: 'bg-[#E5F0E9] text-ge-success dark:bg-[#18271F]',
  warn: 'bg-[#F6EBDA] text-ge-warning dark:bg-[#2B2217]',
  mute: 'border border-ge-line text-ge-ink-3 dark:border-gedline dark:text-gedink2',
}
const card = 'rounded-md border border-ge-line bg-white p-4 dark:border-gedline dark:bg-gedbg2'
const input = 'rounded border border-ge-line bg-white px-2 py-1.5 text-sm text-ge-ink dark:border-gedline dark:bg-gedbg dark:text-gedink'
const btn = 'rounded border border-ge-line px-3 py-1.5 text-sm text-ge-ink disabled:opacity-50 dark:border-gedline dark:text-gedink'
const th = 'border-b border-ge-line bg-ge-paper px-3 py-2 text-left text-xs font-medium text-ge-ink-3 dark:border-gedline dark:bg-gedbg3 dark:text-gedink2'
const td = 'border-b border-ge-line px-3 py-2 text-sm dark:border-gedline'

export function GuardSettingsClient({ options }: { options: { alarm: boolean; patrol: boolean } }) {
  const [stations, setStations] = useState<Station[]>([])
  const [operators, setOperators] = useState<Operator[]>([])
  const [settings, setSettings] = useState<Settings>({ operator_idle_min: 10, station_ip_allow: [] })
  const [issued, setIssued] = useState<IssuedCode | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [stName, setStName] = useState('')
  const [opNo, setOpNo] = useState('')
  const [opName, setOpName] = useState('')
  const [idle, setIdle] = useState('10')
  const [keep, setKeep] = useState('90')
  const [allow, setAllow] = useState('')

  const load = useCallback(async () => {
    const [s, o, c] = await Promise.all([api('/api/admin/guard/stations', 'GET'), api('/api/admin/guard/operators', 'GET'), api('/api/admin/guard/settings', 'GET')])
    if (s.ok) setStations((s.data.stations as Station[]) ?? [])
    if (o.ok) setOperators((o.data.operators as Operator[]) ?? [])
    if (c.ok && c.data.settings) {
      const v = c.data.settings as Settings
      setSettings(v); setIdle(String(v.operator_idle_min)); setKeep(String(v.alarm_retention_days ?? 90)); setAllow(v.station_ip_allow.join('\n'))
    }
    setNow(Date.now())
  }, [])
  // 最初の読み込みと、席の状態（監視中・待機していない）を見るための 30 秒ごとの取り直し
  useEffect(() => {
    const first = setTimeout(() => void load(), 0)
    const id = setInterval(() => void load(), 30_000)
    return () => { clearTimeout(first); clearInterval(id) }
  }, [load])

  const done = async (r: { ok: boolean; error: string | null }) => { setMsg(r.error); if (r.ok) await load(); return r.ok }

  const addStation = async (e: React.FormEvent) => {
    e.preventDefault()
    const r = await api('/api/admin/guard/stations', 'POST', { name: stName })
    if (await done(r)) {
      setIssued({ stationName: stName, code: String(r.data.enroll_code), expiresAt: String(r.data.enroll_expires_at) })
      setStName('')
    }
  }
  const stationAction = async (s: Station, action: 'reissue' | 'revoke') => {
    const text = action === 'reissue'
      ? `「${s.name}」の登録コードを出し直します。いまの端末の席の鍵は止まります。`
      : `「${s.name}」を止めます。この席の端末では、警備システムを使えなくなります。`
    if (!window.confirm(text)) return
    const r = await api(`/api/admin/guard/stations/${s.id}`, 'PATCH', { action })
    if (await done(r) && action === 'reissue') setIssued({ stationName: s.name, code: String(r.data.enroll_code), expiresAt: String(r.data.enroll_expires_at) })
  }
  const deleteStation = async (s: Station) => {
    if (!window.confirm(`「${s.name}」を消します。`)) return
    await done(await api(`/api/admin/guard/stations/${s.id}`, 'DELETE'))
  }
  const addOperator = async (e: React.FormEvent) => {
    e.preventDefault()
    if (await done(await api('/api/admin/guard/operators', 'POST', { employee_no: opNo, name: opName }))) { setOpNo(''); setOpName('') }
  }
  const toggleOperator = async (o: Operator) => {
    if (o.active && !window.confirm(`${o.name} さん（${o.employee_no}）を止めます。効いている席があれば、その場で切れます。`)) return
    await done(await api(`/api/admin/guard/operators/${o.id}`, 'PATCH', { active: !o.active }))
  }
  const saveSettings = async (e: React.FormEvent) => {
    e.preventDefault()
    const list = allow.split(/[\n,]/).map((x) => x.trim()).filter(Boolean)
    await done(await api('/api/admin/guard/settings', 'PUT', { operator_idle_min: Number(idle), station_ip_allow: list, ...(options.alarm ? { alarm_retention_days: Number(keep) } : {}) }))
  }

  return (
    <>
      <p className="text-xs text-ge-ink-3 dark:text-gedink2">
        開いているオプション: {[options.alarm && '発報の映像', options.patrol && '遠隔の巡回'].filter(Boolean).join('・')}
      </p>
      {msg && <p role="alert" className="rounded-md border border-ge-danger/40 bg-[#F5E4E2] px-4 py-2 text-sm text-ge-danger dark:bg-[#2E1B19]">{msg}</p>}

      {issued && (
        <div className={`${card} border-ge-accent`}>
          <h2 className="text-sm font-bold">「{issued.stationName}」の登録コード</h2>
          <p className="mt-2 font-ge-mono text-[32px] tracking-[0.15em]">{issued.code.slice(0, 5)}-{issued.code.slice(5)}</p>
          <p className="mt-1 text-xs text-ge-ink-3 dark:text-gedink2">
            席にする端末で <span className="font-ge-mono">/security/station/enroll</span> を開き、このコードを入れてください。
            {new Date(issued.expiresAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', hour12: false })} まで・1 回かぎりです。この画面を閉じると、コードはもう表示できません。
          </p>
          <button type="button" className={`${btn} mt-3`} onClick={() => setIssued(null)}>閉じる</button>
        </div>
      )}

      <section className={card}>
        <h2 className="text-sm font-bold">管制の席</h2>
        <p className="mt-1 text-xs text-ge-ink-3 dark:text-gedink2">席は、サインインせずに開いたままにする端末です。登録コードで、その端末に席の鍵を置きます。</p>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full border-collapse">
            <thead><tr><th className={th}>席</th><th className={th}>状態</th><th className={th}>最後の合図</th><th className={th} /></tr></thead>
            <tbody>
              {stations.length === 0 && <tr><td className={td} colSpan={4}>席はまだありません。</td></tr>}
              {stations.map((s) => {
                const st = stationStatus(s, now)
                return (
                  <tr key={s.id}>
                    <td className={td}>{s.name}</td>
                    <td className={td}><span className={`rounded px-2 py-0.5 text-xs ${TONE[st.tone]}`}>{st.label}</span></td>
                    <td className={`${td} font-ge-mono text-xs tabular-nums`}>{s.last_seen_at ? new Date(s.last_seen_at).toLocaleString('ja-JP', { hour12: false }) : '—'}</td>
                    <td className={`${td} space-x-2 whitespace-nowrap text-right`}>
                      <button type="button" className={btn} onClick={() => stationAction(s, 'reissue')}>コードを出し直す</button>
                      {s.enrolled_at && <button type="button" className={btn} onClick={() => stationAction(s, 'revoke')}>止める</button>}
                      {!s.enrolled_at && <button type="button" className={btn} onClick={() => deleteStation(s)}>消す</button>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <form onSubmit={addStation} className="mt-3 flex flex-wrap items-end gap-2">
          <label className="text-xs text-ge-ink-3 dark:text-gedink2">席の名前
            <input className={`${input} mt-1 block w-48`} value={stName} maxLength={40} onChange={(e) => setStName(e.target.value)} placeholder="席 1" />
          </label>
          <button type="submit" disabled={!stName.trim()} className="rounded bg-ge-accent px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50 dark:bg-gedaccent dark:text-gedbg">席を足す</button>
        </form>
      </section>

      <section className={card}>
        <h2 className="text-sm font-bold">警備員</h2>
        <p className="mt-1 text-xs text-ge-ink-3 dark:text-gedink2">警備員はサインインしません。席で社員番号を入れると、確認の記録にその名前が残ります。退職・異動のときは止めてください（過去の記録の名前は残ります）。</p>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full border-collapse">
            <thead><tr><th className={th}>社員番号</th><th className={th}>氏名</th><th className={th}>状態</th><th className={th} /></tr></thead>
            <tbody>
              {operators.length === 0 && <tr><td className={td} colSpan={4}>警備員はまだ登録されていません。</td></tr>}
              {operators.map((o) => (
                <tr key={o.id}>
                  <td className={`${td} font-ge-mono tabular-nums`}>{o.employee_no}</td>
                  <td className={td}>{o.name}</td>
                  <td className={td}><span className={`rounded px-2 py-0.5 text-xs ${o.active ? TONE.ok : TONE.mute}`}>{o.active ? '有効' : '停止'}</span></td>
                  <td className={`${td} text-right`}><button type="button" className={btn} onClick={() => toggleOperator(o)}>{o.active ? '止める' : '戻す'}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <form onSubmit={addOperator} className="mt-3 flex flex-wrap items-end gap-2">
          <label className="text-xs text-ge-ink-3 dark:text-gedink2">社員番号
            <input className={`${input} mt-1 block w-36 font-ge-mono`} value={opNo} maxLength={20} onChange={(e) => setOpNo(e.target.value)} placeholder="10482" />
          </label>
          <label className="text-xs text-ge-ink-3 dark:text-gedink2">氏名
            <input className={`${input} mt-1 block w-48`} value={opName} maxLength={40} onChange={(e) => setOpName(e.target.value)} placeholder="山田 太郎" />
          </label>
          <button type="submit" disabled={!opNo.trim() || !opName.trim()} className={btn}>警備員を足す</button>
        </form>
      </section>

      <section className={card}>
        <h2 className="text-sm font-bold">社員番号の効き目と、席を使える回線</h2>
        <form onSubmit={saveSettings} className="mt-3 grid gap-4 md:grid-cols-2">
          <label className="text-xs text-ge-ink-3 dark:text-gedink2">操作が無いとき、社員番号の効き目が切れるまで（分・1〜120）
            <input type="number" min={1} max={120} className={`${input} mt-1 block w-24 font-ge-mono`} value={idle} onChange={(e) => setIdle(e.target.value)} />
          </label>
          {options.alarm && (
            <label className="text-xs text-ge-ink-3 dark:text-gedink2">発報と巡回の静止画を持つ日数（30〜400）。過ぎると静止画を消します（確認の記録は残ります）
              <input type="number" min={30} max={400} className={`${input} mt-1 block w-24 font-ge-mono`} value={keep} onChange={(e) => setKeep(e.target.value)} />
            </label>
          )}
          <label className="text-xs text-ge-ink-3 dark:text-gedink2">席を使える回線（1 行に 1 つ・空なら絞りません）
            <textarea rows={3} className={`${input} mt-1 block w-full font-ge-mono`} value={allow} onChange={(e) => setAllow(e.target.value)} placeholder="203.0.113.0/28" />
          </label>
          <div className="md:col-span-2">
            <p className="text-xs text-ge-ink-3 dark:text-gedink2">
              社員番号は暗証番号ではないため、席を使える回線を管制の部屋の回線に絞ることを勧めます。いまの設定: {settings.station_ip_allow.length === 0 ? '絞っていません' : `${settings.station_ip_allow.length} 件`}
            </p>
            <button type="submit" className={`${btn} mt-2`}>保存</button>
          </div>
        </form>
      </section>
    </>
  )
}
