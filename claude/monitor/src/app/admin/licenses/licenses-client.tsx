'use client'

import { askConfirm } from '@/components/ConfirmDialog'
import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Trash2, ShieldCheck, Download } from 'lucide-react'
import { ISSUE_ERROR_TEXT, KIND_LABEL, KIND_NEEDS_PREV, KIND_NEEDS_REASON, LICENSE_KINDS, jstDate, type LicenseKind } from '@/lib/admin/license-rules'

/** 拠点が死活報告で伝える、いま効いているライセンス（health.license・LICENSE_SPEC 付録 A.9） */
export interface SiteLicense {
  state: string | null; stale: boolean; id: string | null; edition: string | null
  expiresAt: string | null; maxCameras: number | null; reportedAt: string | null
}
export interface EdgeOpt { id: string; name: string; store: string; mac: string | null; cameras: number; site: SiteLicense | null }
export interface LicRow {
  id: string; edgeId: string | null; edge: string | null; store: string | null; site: string | null
  org: string | null; keyId: string | null; edition: string | null
  maxCameras: number | null; maxNodes: number | null; options: string[]; cameras: number | null
  expiresAt: string | null; issuedAt: string | null; boundMac: string | null; version: number; status: 'active' | 'revoked'
}
export interface HistRow {
  id: string; license_row_id: string | null; kind: string; prev_key_id: string | null; reason: string | null
  license_key_id: string | null; org_name: string | null; site_name: string | null; edition: string | null
  max_cameras: number | null; max_nodes: number | null; options: string[] | null; expires_at: string | null
  partner: string | null; tier: string | null; plan: string | null; contract_start: string | null
  billing_ref: string | null; approved_by: string | null; signature_checked: boolean; created_at: string
}

const NO_EDGE = '__none__'
const SITE_STATE: Record<string, { label: string; tone?: 'warn' | 'danger' }> = {
  valid: { label: '有効' },
  unlicensed: { label: '評価版（カメラ 4 台まで）', tone: 'warn' },
  expired: { label: '期限切れ（増設は止まる）', tone: 'warn' },
  machine_mismatch: { label: '機器の不一致', tone: 'danger' },
}

/** 拠点のライセンスの状態（報告が無い・古いときは「分からない」と言い、推し量らない） */
function SiteState({ s }: { s: SiteLicense | null }) {
  if (!s || !s.state) return <span className="text-slate-400">報告なし</span>
  const def = SITE_STATE[s.state] ?? { label: s.state }
  const color = def.tone === 'danger' ? 'var(--danger)' : def.tone === 'warn' ? 'var(--warn)' : undefined
  return (
    <span>
      <span style={color ? { color } : undefined}>{def.label}</span>
      {s.state !== 'unlicensed' && s.id && (
        <span className="text-slate-500">
          {' '}<span className="font-mono">{s.id}</span>
          {s.maxCameras != null && <>・カメラ {s.maxCameras > 0 ? `${s.maxCameras.toLocaleString()} 台` : '無制限'}</>}
          {s.expiresAt && <>・期限 <span className="font-mono">{jstDate(s.expiresAt)}</span></>}
        </span>
      )}
      {s.stale && <span className="text-slate-400">（報告が 15 分以上前）</span>}
    </span>
  )
}
// 履歴の CSV（受け口から添付ファイルで返る。ページの移動ではないので <a> で開く・/admin/feedback と同じ）
const HISTORY_CSV_HREF = '/api/admin/licenses/history?format=csv'
const EDITION_LABEL: Record<string, string> = { standard: 'スタンダード', enterprise: 'エンタープライズ', evaluation: '評価' }
const WARN_TEXT: Record<string, string> = {
  signature_unchecked: 'クラウドに当社の公開鍵が設定されていないため、署名は確かめていません（拠点では確かめます）',
  unbound: 'このキーは MAC を縛っていません（別の機械にも貼れます）',
  mac_not_reported: 'キーの MAC に、拠点が申告している MAC が含まれていません（クラスタの別ノードの MAC なら問題ありません）',
}

function expiryState(d: string | null): { cls: string; label: string } {
  if (!d) return { cls: '', label: '無期限' }
  const days = Math.floor((new Date(d + 'T23:59:59+09:00').getTime() - Date.now()) / 86400000)
  if (days < 0) return { cls: 'ex', label: `期限切れ（${d}）` }
  if (days <= 60) return { cls: 'soon', label: `${d}（あと ${days} 日）` }
  return { cls: '', label: d }
}

/** 既定の開始日: 翌月 1 日（日本時間・2026-12-12 発注者の決定）。 */
function nextMonthFirst(): string {
  const n = new Date(Date.now() + 9 * 3600 * 1000)
  const y = n.getUTCMonth() === 11 ? n.getUTCFullYear() + 1 : n.getUTCFullYear()
  const m = (n.getUTCMonth() + 1) % 12 + 1
  return `${y}-${String(m).padStart(2, '0')}-01`
}

interface Preview {
  id: string; org: string; edition: string; max_cameras: number; max_nodes: number
  issued_at: string; expires_at: string | null; macs: string[]; options: string[]
}

/** 貼ったキーの中身を画面で見せる（署名の確かめはサーバと拠点が行う。ここは読むだけ）。 */
function decodeKey(s: string): Preview | null {
  const parts = s.replace(/\s+/g, '').split('.')
  if (parts.length !== 3 || parts[0] !== 'NVMSLIC1') return null
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
    const j = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))))
    const exp = typeof j.expires_at === 'string' && !j.expires_at.startsWith('0001-01-01') ? j.expires_at : null
    return {
      id: String(j.id ?? ''), org: String(j.org ?? ''), edition: String(j.edition ?? ''),
      max_cameras: Number(j.max_cameras ?? 0), max_nodes: Number(j.max_nodes ?? 0),
      issued_at: String(j.issued_at ?? ''), expires_at: exp,
      macs: Array.isArray(j.macs) ? j.macs : [], options: Array.isArray(j.options) ? j.options : [],
    }
  } catch { return null }
}

const limit = (n: number | null) => (n == null ? '—' : n <= 0 ? '無制限' : n.toLocaleString())
const fmtTime = (iso: string) => new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })

const inputCls = 'w-full rounded border border-slate-300 px-2 py-1 text-xs'

export function LicensesClient({ edges, rows, history, canIssue, isSuper }: { edges: EdgeOpt[]; rows: LicRow[]; history: HistRow[]; canIssue: boolean; isSuper: boolean }) {
  const router = useRouter()
  const [target, setTarget] = useState('')
  const [replaceId, setReplaceId] = useState('')
  const [site, setSite] = useState('')
  const [kind, setKind] = useState<LicenseKind>('new')
  const [blob, setBlob] = useState('')
  const [partner, setPartner] = useState('')
  const [tier, setTier] = useState('bronze')
  const [plan, setPlan] = useState('1y')
  const [start, setStart] = useState(nextMonthFirst())
  const [billing, setBilling] = useState('')
  const [approvedBy, setApprovedBy] = useState('')
  const [received, setReceived] = useState('')
  const [reason, setReason] = useState('')
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [warns, setWarns] = useState<string[]>([])
  const [err, setErr] = useState<string | null>(null)

  const noEdge = target === NO_EDGE
  const sel = edges.find((e) => e.id === target)
  const preview = useMemo(() => (blob.trim() ? decodeKey(blob) : null), [blob])
  const activeByEdge = useMemo(() => new Map(rows.filter((r) => r.status === 'active' && r.edgeId).map((r) => [r.edgeId as string, r])), [rows])
  const noEdgeActive = rows.filter((r) => r.status === 'active' && !r.edgeId)
  const current = sel ? activeByEdge.get(sel.id) : noEdge && replaceId ? rows.find((r) => r.id === replaceId) : undefined
  // 台帳に無い拠点: MAC を申告していて、台帳に有効な行が無い拠点（拠点で手で入れたキーで動いていることもある）
  const waiting = edges.filter((e) => e.mac && !activeByEdge.has(e.id))
  const isEval = preview?.edition === 'evaluation'
  const paid = !!preview && !isEval && kind !== 'revoke'

  function pickTarget(v: string) {
    setTarget(v); setReplaceId('')
    const has = v !== NO_EDGE && activeByEdge.has(v)
    setKind(has ? 'renew' : 'new')
  }

  async function submit() {
    if (!target || !blob.trim()) return
    setBusy(true); setMsg(null); setErr(null); setWarns([])
    try {
      const res = await fetch('/api/admin/licenses', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          edge_id: noEdge ? null : target,
          replace_id: noEdge && replaceId ? replaceId : null,
          site_name: site, license_blob: blob.trim(), kind,
          reason, partner, tier: tier || null, plan: plan || null,
          contract_start: plan ? start || null : null,
          billing_ref: billing, approved_by: approvedBy, received_at: received || null, notes,
        }),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(ISSUE_ERROR_TEXT[j.error as string] ?? (j.error ?? `登録できませんでした: ${res.status}`))
      setMsg(noEdge ? `登録しました（${j.license_key_id}・拠点の無い行は配送しません）` : `登録しました（${j.license_key_id}・版 ${j.version}・10 分以内に拠点が取りに来ます）`)
      setWarns(Array.isArray(j.warnings) ? j.warnings : [])
      setBlob(''); setNotes(''); setReason(''); setBilling('')
      router.refresh()
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) }
  }

  async function revoke(r: LicRow) {
    if (!(await askConfirm(
      `${r.org ?? r.site ?? r.edge} のライセンスを台帳上で失効にしますか？\n\n`
      + 'これは台帳の記録だけです。拠点の G・VMS は署名の無い取り下げでは権利を外しません（クラウド侵害で全拠点を一斉に外せないため）。\n'
      + '拠点に効かせるには、期限を切ったキーを新しい発行日で署名し、種別「取り消し」で差し替えてください。', { confirmLabel: '失効にする', danger: true }))) return
    const res = await fetch(`/api/admin/licenses/${r.id}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    const j = await res.json().catch(() => ({}))
    if (!res.ok) { alert(j.error ?? `失効できませんでした: ${res.status}`); return }
    router.refresh()
  }

  return (
    <div className="space-y-5" style={{ ['--ok' as string]: '#2F7A4F', ['--warn' as string]: '#B5761A', ['--danger' as string]: '#A3332B' }}>
      {/* 台帳に無い拠点 */}
      {waiting.length > 0 && (
        <section className="rounded-lg border border-slate-200 bg-white text-sm">
          <h2 className="border-b border-slate-100 px-5 py-3 font-bold text-slate-900">台帳に無い拠点（{waiting.length.toLocaleString()} 拠点）</h2>
          <p className="px-5 pt-3 text-xs text-slate-500">MAC を申告していて、クラウドの台帳に有効なライセンスが無い拠点です。「拠点の状態」は拠点の死活報告から出しています。「有効」なら、拠点の画面で手で入れたキーで動いています（台帳へ書き写してください）。</p>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 text-[11px] font-bold text-slate-500">
                <tr><th className="px-4 py-2 text-left">拠点</th><th className="px-4 py-2 text-left">MAC</th><th className="px-4 py-2 text-right">カメラ</th><th className="px-4 py-2 text-left">拠点の状態</th><th className="px-4 py-2"></th></tr>
              </thead>
              <tbody>
                {waiting.map((e) => (
                  <tr key={e.id} className="border-t border-slate-100">
                    <td className="px-4 py-2">{e.store} / {e.name}</td>
                    <td className="px-4 py-2 font-mono">{e.mac}</td>
                    <td className="px-4 py-2 text-right font-mono tabular-nums">{e.cameras.toLocaleString()} 台</td>
                    <td className="px-4 py-2"><SiteState s={e.site} /></td>
                    <td className="px-4 py-2 text-right">
                      {canIssue && <button onClick={() => pickTarget(e.id)} className="rounded border border-slate-300 px-2 py-0.5 text-[11px] text-slate-700 hover:bg-slate-50">この拠点で登録</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* 登録・差し替え */}
      <section className="rounded-lg border border-slate-200 bg-white p-5 text-sm">
        <h2 className="mb-1 font-bold text-slate-900">ライセンスの登録・差し替え</h2>
        <p className="mb-3 text-xs text-slate-500">
          当社の発行ツール（nvms-license）で<b>署名したキー</b>を貼ってください。組織・台数・期限・MAC・オプションは<b>キーから読み取ります</b>。
          正当性は拠点の G・VMS が埋め込みの公開鍵で確かめます。
        </p>
        <ul className="mb-3 list-disc space-y-0.5 pl-5 text-[11px] text-slate-500">
          <li>延長・増設・機器の変更・<b>取り消し</b>は、どれも<b>新しい発行日</b>で署名したキーの差し替えで行います（取り消し＝期限を切ったキー）。</li>
          <li>拠点は、いま効いているものより<b>古い発行日</b>のキーを受け付けません。台帳も断ります。</li>
          <li>拠点の無い行（閉域・評価）は台帳の記録だけで、配送はしません。キーはメールで送ります。</li>
        </ul>
        {!isSuper && (
          <p className="mb-3 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
            ライセンスの発行・差し替え・失効は、運営（当社）が行います。ご依頼は当社の窓口へお送りください。
          </p>
        )}
        {isSuper && !canIssue && (
          <p className="mb-3 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
            操作中テナントを選択すると登録できます（上部の「切替」から）。
          </p>
        )}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <label className="block text-xs">
            <span className="mb-1 block font-medium text-slate-600">対象</span>
            <select value={target} onChange={(e) => pickTarget(e.target.value)} disabled={!canIssue} className={inputCls}>
              <option value="">— 選択 —</option>
              {edges.map((e) => <option key={e.id} value={e.id}>{e.store} / {e.name}</option>)}
              <option value={NO_EDGE}>拠点なし（閉域・評価）</option>
            </select>
            {sel && (
              <p className="mt-1 text-[10px] text-slate-500">
                現在カメラ {sel.cameras.toLocaleString()} 台・MAC <span className="font-mono">{sel.mac ?? '未申告'}</span>
                {current && <> ・有効: <span className="font-mono">{current.keyId ?? `版 ${current.version}`}</span></>}
                <br />拠点の状態: <SiteState s={sel.site} />
              </p>
            )}
          </label>
          {noEdge && (
            <>
              <label className="block text-xs"><span className="mb-1 block font-medium text-slate-600">現場の名前</span>
                <input value={site} onChange={(e) => setSite(e.target.value)} className={inputCls} placeholder="例: 本社 1 階" /></label>
              <label className="block text-xs"><span className="mb-1 block font-medium text-slate-600">置き換える元（差し替えのとき）</span>
                <select value={replaceId} onChange={(e) => { setReplaceId(e.target.value); setKind(e.target.value ? 'renew' : 'new') }} className={inputCls}>
                  <option value="">— なし（新しく登録）—</option>
                  {noEdgeActive.map((r) => <option key={r.id} value={r.id}>{r.site ?? r.org} / {r.keyId}</option>)}
                </select></label>
            </>
          )}
          <label className="block text-xs"><span className="mb-1 block font-medium text-slate-600">種別</span>
            <select value={kind} onChange={(e) => setKind(e.target.value as LicenseKind)} disabled={!canIssue} className={inputCls}>
              {LICENSE_KINDS.map((k) => <option key={k} value={k} disabled={current ? !KIND_NEEDS_PREV.has(k) : KIND_NEEDS_PREV.has(k)}>{KIND_LABEL[k]}</option>)}
            </select></label>
        </div>

        <label className="mt-3 block text-xs">
          <span className="mb-1 block font-medium text-slate-600">ライセンスキー（署名済みの 1 行をそのまま）</span>
          <textarea value={blob} onChange={(e) => setBlob(e.target.value)} disabled={!canIssue} rows={3}
                    className="w-full rounded border border-slate-300 px-2 py-1.5 font-mono text-[11px]" placeholder="NVMSLIC1.…" />
        </label>
        {blob.trim() && !preview && <p className="mt-1 text-[11px] text-red-700">{ISSUE_ERROR_TEXT.bad_format}</p>}
        {preview && (
          <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 rounded border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] md:grid-cols-4">
            <div><dt className="text-slate-500">発行番号</dt><dd className="font-mono">{preview.id}</dd></div>
            <div><dt className="text-slate-500">発行先</dt><dd>{preview.org}</dd></div>
            <div><dt className="text-slate-500">エディション</dt><dd>{EDITION_LABEL[preview.edition] ?? preview.edition}{preview.options.includes('ai') ? '・AI' : ''}</dd></div>
            <div><dt className="text-slate-500">台数</dt><dd className="font-mono tabular-nums">カメラ {limit(preview.max_cameras)}・サーバ {limit(preview.max_nodes)}</dd></div>
            <div><dt className="text-slate-500">発行日時</dt><dd className="font-mono">{preview.issued_at ? fmtTime(preview.issued_at) : '—'}</dd></div>
            <div><dt className="text-slate-500">有効期限</dt><dd className="font-mono">{preview.expires_at ? jstDate(preview.expires_at) : '無期限'}</dd></div>
            <div className="col-span-2"><dt className="text-slate-500">MAC</dt><dd className="font-mono">{preview.macs.length ? preview.macs.join(', ') : '縛りなし'}</dd></div>
          </dl>
        )}

        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-4">
          <label className="block text-xs"><span className="mb-1 block font-medium text-slate-600">パートナー</span>
            <input value={partner} onChange={(e) => setPartner(e.target.value)} disabled={!canIssue} className={inputCls} placeholder="直販は「直販」" /></label>
          <label className="block text-xs"><span className="mb-1 block font-medium text-slate-600">区分</span>
            <select value={tier} onChange={(e) => setTier(e.target.value)} disabled={!canIssue} className={inputCls}>
              <option value="bronze">ブロンズ</option><option value="gold">ゴールド</option><option value="platinum">プラチナ</option><option value="direct">直販</option><option value="">—</option>
            </select></label>
          <label className="block text-xs"><span className="mb-1 block font-medium text-slate-600">支払い</span>
            <select value={plan} onChange={(e) => setPlan(e.target.value)} disabled={!canIssue} className={inputCls}>
              <option value="1y">1 年単位</option><option value="60m">60 か月の前払い</option><option value="">—（評価・無償）</option>
            </select></label>
          <label className="block text-xs"><span className="mb-1 block font-medium text-slate-600">契約の開始日</span>
            <input type="date" value={start} onChange={(e) => setStart(e.target.value)} disabled={!canIssue || !plan} className={inputCls + ' font-mono'} /></label>
          <label className="block text-xs"><span className="mb-1 block font-medium text-slate-600">請求番号{paid && ' *'}</span>
            <input value={billing} onChange={(e) => setBilling(e.target.value)} disabled={!canIssue} className={inputCls + ' font-mono'} placeholder="無償は「なし」" /></label>
          <label className="block text-xs"><span className="mb-1 block font-medium text-slate-600">承認した人{paid && ' *'}</span>
            <input value={approvedBy} onChange={(e) => setApprovedBy(e.target.value)} disabled={!canIssue} className={inputCls} /></label>
          <label className="block text-xs"><span className="mb-1 block font-medium text-slate-600">受け付けた日時</span>
            <input type="datetime-local" value={received} onChange={(e) => setReceived(e.target.value)} disabled={!canIssue} className={inputCls + ' font-mono'} /></label>
          <label className="block text-xs"><span className="mb-1 block font-medium text-slate-600">理由{KIND_NEEDS_REASON.has(kind) && ' *'}</span>
            <input value={reason} onChange={(e) => setReason(e.target.value)} disabled={!canIssue} className={inputCls} placeholder="例: NIC の交換" /></label>
          <label className="block text-xs md:col-span-4"><span className="mb-1 block font-medium text-slate-600">メモ（任意）</span>
            <input value={notes} onChange={(e) => setNotes(e.target.value)} disabled={!canIssue} className={inputCls} /></label>
        </div>
        <p className="mt-2 text-[11px] text-slate-500">キーの期限は署名のときに決まります（既定は開始日から支払いの期間の終わりまで）。ここで入れる支払い・開始日は履歴の記録です。</p>
        <div className="mt-3 flex items-center justify-end gap-3">
          {err && <span className="mr-auto text-xs text-red-700">{err}</span>}
          {msg && !err && <span className="mr-auto text-xs text-emerald-700">{msg}</span>}
          <button onClick={submit} disabled={busy || !canIssue || !target || !preview}
                  className="inline-flex items-center gap-1 rounded bg-blue-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50">
            <ShieldCheck size={14} strokeWidth={1.5} aria-hidden /> {busy ? '登録中…' : '登録 / 差し替え'}
          </button>
        </div>
        {warns.length > 0 && (
          <ul className="mt-2 list-disc space-y-0.5 rounded border border-amber-200 bg-amber-50 py-2 pl-7 pr-3 text-[11px] text-amber-800">
            {warns.map((w) => <li key={w}>{WARN_TEXT[w] ?? w}</li>)}
          </ul>
        )}
      </section>

      {/* 台帳 */}
      <section className="rounded-lg border border-slate-200 bg-white text-sm">
        <h2 className="border-b border-slate-100 px-5 py-3 font-bold text-slate-900">ライセンス台帳</h2>
        {rows.length === 0 ? (
          <p className="px-5 py-6 text-center text-xs text-slate-400">まだありません。上で登録してください。</p>
        ) : (
          <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 text-[11px] font-bold text-slate-500">
              <tr>
                <th className="px-4 py-2 text-left">発行先 / 拠点</th>
                <th className="px-4 py-2 text-left">発行番号</th>
                <th className="px-4 py-2 text-left">エディション</th>
                <th className="px-4 py-2 text-right">カメラ（現在/上限）</th>
                <th className="px-4 py-2 text-right">サーバ</th>
                <th className="px-4 py-2 text-left">有効期限</th>
                <th className="px-4 py-2 text-left">版/状態</th>
                <th className="px-4 py-2"></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const ex = expiryState(r.expiresAt)
                const over = r.maxCameras != null && r.maxCameras > 0 && r.cameras != null && r.cameras > r.maxCameras
                return (
                  <tr key={r.id} className="border-t border-slate-100 align-top">
                    <td className="px-4 py-2.5"><div className="font-medium text-slate-900">{r.org ?? '（組織未設定）'}</div>
                      <div className="text-slate-400">{r.edgeId ? `${r.store} / ${r.edge}` : `${r.site ?? '—'}（拠点なし）`}</div></td>
                    <td className="px-4 py-2.5 font-mono">{r.keyId ?? '—'}</td>
                    <td className="px-4 py-2.5">{r.edition ? (EDITION_LABEL[r.edition] ?? r.edition) : '—'}{r.options.includes('ai') ? '・AI' : ''}</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                      <span className={over ? 'font-bold text-red-700' : ''}>{r.cameras != null ? r.cameras.toLocaleString() : '—'}</span> / {limit(r.maxCameras)}
                      {over && <div className="text-[10px] text-red-700">上限超過</div>}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">{limit(r.maxNodes)}</td>
                    <td className={'px-4 py-2.5 ' + (ex.cls === 'ex' ? 'text-red-700 font-semibold' : ex.cls === 'soon' ? 'text-amber-700' : 'text-slate-600')}>{ex.label}</td>
                    <td className="px-4 py-2.5">
                      <span className="font-mono">v{r.version}</span>{' '}
                      <span className={'ml-1 rounded px-2 py-0.5 text-[11px] font-semibold ' + (r.status === 'active' ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-500')}>
                        {r.status === 'active' ? '有効' : '失効'}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {r.status === 'active' && isSuper && (
                        <button onClick={() => revoke(r)} className="inline-flex items-center gap-1 rounded border border-red-200 px-2 py-0.5 text-[11px] text-red-700 hover:bg-red-50">
                          <Trash2 size={12} strokeWidth={1.5} aria-hidden /> 台帳で失効
                        </button>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          </div>
        )}
      </section>

      {/* 発行の履歴（運営だけ） */}
      {isSuper && (
        <section className="rounded-lg border border-slate-200 bg-white text-sm">
          <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3">
            <h2 className="font-bold text-slate-900">発行の履歴</h2>
            <a href={HISTORY_CSV_HREF} className="inline-flex items-center gap-1 rounded border border-slate-300 px-2 py-0.5 text-[11px] text-slate-700 hover:bg-slate-50">
              <Download size={12} strokeWidth={1.5} aria-hidden /> CSV
            </a>
          </div>
          {history.length === 0 ? (
            <p className="px-5 py-6 text-center text-xs text-slate-400">まだありません。</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 text-[11px] font-bold text-slate-500">
                  <tr>
                    <th className="px-4 py-2 text-left">記録日時</th><th className="px-4 py-2 text-left">種別</th>
                    <th className="px-4 py-2 text-left">発行番号</th><th className="px-4 py-2 text-left">発行先 / 現場</th>
                    <th className="px-4 py-2 text-left">パートナー</th><th className="px-4 py-2 text-right">カメラ / サーバ</th>
                    <th className="px-4 py-2 text-left">期限</th><th className="px-4 py-2 text-left">支払い</th>
                    <th className="px-4 py-2 text-left">請求番号</th><th className="px-4 py-2 text-left">理由・承認</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((h) => (
                    <tr key={h.id} className="border-t border-slate-100 align-top">
                      <td className="px-4 py-2 font-mono whitespace-nowrap">{fmtTime(h.created_at)}</td>
                      <td className="px-4 py-2 whitespace-nowrap">{KIND_LABEL[h.kind as LicenseKind] ?? h.kind}</td>
                      <td className="px-4 py-2 font-mono">{h.license_key_id ?? '—'}{h.prev_key_id && h.prev_key_id !== h.license_key_id && <div className="text-[10px] text-slate-400">元 {h.prev_key_id}</div>}</td>
                      <td className="px-4 py-2">{h.org_name ?? '—'}{h.site_name && <div className="text-slate-400">{h.site_name}</div>}</td>
                      <td className="px-4 py-2">{h.partner ?? '—'}</td>
                      <td className="px-4 py-2 text-right font-mono tabular-nums">{limit(h.max_cameras)} / {limit(h.max_nodes)}</td>
                      <td className="px-4 py-2 font-mono">{h.expires_at ? jstDate(h.expires_at) : '—'}</td>
                      <td className="px-4 py-2 whitespace-nowrap">{h.plan === '1y' ? '1 年' : h.plan === '60m' ? '60 か月' : '—'}{h.contract_start && <div className="font-mono text-[10px] text-slate-400">{h.contract_start} から</div>}</td>
                      <td className="px-4 py-2 font-mono">{h.billing_ref ?? '—'}</td>
                      <td className="px-4 py-2">{h.reason ?? ''}{h.approved_by && <div className="text-slate-400">承認 {h.approved_by}</div>}{!h.signature_checked && h.kind !== 'ledger_revoke' && <div className="text-[10px] text-amber-700">署名は未確認</div>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
      <p className="text-[11px] text-slate-400">
        期限切れでも録画・閲覧・通知は止まりません。止まるのはカメラの増設です。クラウドに繋がらない間も、拠点は直近のライセンスで期限まで動きます。
      </p>
    </div>
  )
}
