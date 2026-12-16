'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { sameTenantName } from '@/lib/admin/tenant-name'

/**
 * テナントの状態。画面で選べるのは「有効 (active)」と「停止 (suspended)」の 2 つだけ
 * (2026-12-11 発注者の指摘)。料金プランと「トライアル」は、表示だけで何にも効いていなかったので
 * 欄ごと外した (lib/tenant/labels.ts)。DB に残る古い trial は、読み込むときに active として扱う。
 */
export type Status = 'active' | 'suspended'

/** 停止したときに止まるものの数 (確認の欄に出す・編集のときだけ)。 */
export interface SuspendImpact {
  users:  number
  stores: number
  edges:  number
}

export interface TenantInitial {
  name:        string
  status:      Status
  slug:        string | null
  opt_patrol:  boolean
  opt_alarm:   boolean
  opt_baggage: boolean
  // 警備の映像の 2 つ（接続仕様 §17.1）
  opt_guard_alarm:  boolean
  opt_guard_patrol: boolean
  // 数量クォータ（null=無制限）
  max_stores:  number | null
  max_patrol:  number | null
  max_alarm:   number | null
  max_baggage: number | null
  max_guard_alarm:  number | null
  max_guard_patrol: number | null
  // 月次レポート作成日（1〜28・null=既定28）
  report_day:  number | null
  // 要望の受付（基本設計 §3.1・GVMS_CLOUD_SPEC §12.1）。既定は受ける
  feedback_enabled: boolean
}

/** 現在の利用数（表示用・任意）。編集時のみ渡す。 */
export interface TenantUsage {
  stores:  number
  patrol:  number
  alarm:   number
  baggage: number
  guard_alarm:  number
  guard_patrol: number
}

const ERR_LABELS: Record<string, string> = {
  confirm_required: '停止するには、確認のためテナント名を入力してください',
  name_mismatch:    'テナント名が一致しません',
  slug_taken:      'そのスラッグは既に使われています',
  super_admin_only: 'テナント操作は全体管理者のみ可能です',
  invalid_body:    '入力内容を確認してください',
}

export function TenantForm({ mode, id, initial, usage, impact }: {
  mode: 'create' | 'edit'; id?: string; initial: TenantInitial; usage?: TenantUsage; impact?: SuspendImpact
}) {
  const router = useRouter()
  const [form, setForm] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [err,  setErr]  = useState<string | null>(null)
  const [done, setDone] = useState(false)
  // 停止の確認 (2026-12-11 発注者の指摘)。以前は「停止」を選んで保存するだけで、確認なしに
  // テナントの利用者全員と拠点のつなぎ込みが止まった。有効 → 停止に変えるときだけ、
  // 止まるものを見せてテナント名を打ち込ませる。停止 → 有効は確認しない (止める操作ではない)。
  // サーバ (PUT /api/admin/tenants/[id]) も同じ条件を確かめる
  const [savedStatus, setSavedStatus] = useState<Status>(initial.status)
  const [confirmName, setConfirmName] = useState('')
  const suspending = mode === 'edit' && savedStatus !== 'suspended' && form.status === 'suspended'
  const confirmOk  = !suspending || sameTenantName(confirmName, initial.name)

  async function save(e: React.FormEvent) {
    e.preventDefault()
    if (!confirmOk) {
      setErr('停止するには、確認のためテナント名を入力してください')
      return
    }
    setErr(null); setDone(false); setBusy(true)

    const url    = mode === 'create' ? '/api/admin/tenants' : `/api/admin/tenants/${id}`
    const method = mode === 'create' ? 'POST' : 'PUT'
    const body: Record<string, unknown> = {
      name:        form.name,
      status:      form.status,
      slug:        form.slug?.trim() ? form.slug.trim().toLowerCase() : null,
      opt_patrol:  form.opt_patrol,
      opt_alarm:   form.opt_alarm,
      opt_baggage: form.opt_baggage,
      opt_guard_alarm:  form.opt_guard_alarm,
      opt_guard_patrol: form.opt_guard_patrol,
      max_stores:  form.max_stores,
      max_patrol:  form.max_patrol,
      max_alarm:   form.max_alarm,
      max_baggage: form.max_baggage,
      max_guard_alarm:  form.max_guard_alarm,
      max_guard_patrol: form.max_guard_patrol,
      report_day:  form.report_day,
      feedback_enabled: form.feedback_enabled,
    }
    if (suspending) body.confirm_name = confirmName

    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    setBusy(false)

    if (!res.ok) {
      const j = await res.json().catch(() => ({}))
      setErr(ERR_LABELS[j.error] ?? `${j.error ?? `保存失敗: ${res.status}`}`)
      return
    }
    setDone(true)
    setSavedStatus(form.status)
    setConfirmName('')
    if (mode === 'create') {
      router.push('/admin/tenants')
      router.refresh()
    } else {
      router.refresh()
    }
  }

  return (
    <form onSubmit={save} className="space-y-4 rounded-lg border border-slate-200 bg-white p-5 text-sm">
      <Field label="テナント名 *">
        <input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })}
               className="w-full rounded border border-slate-300 px-2 py-1.5 text-sm" placeholder="例: 株式会社◯◯" />
      </Field>

      {/* 新しいテナントは「有効」で作る。停止は編集の画面からだけ (止まるものを数えて見せるため) */}
      {mode === 'edit' && (
        <Field label="ステータス *">
          <select value={form.status}
                  onChange={(e) => { setForm({ ...form, status: e.target.value as Status }); setConfirmName(''); setErr(null) }}
                  className="w-48 rounded border border-slate-300 px-2 py-1.5 text-sm">
            <option value="active">有効</option>
            <option value="suspended">停止</option>
          </select>
          <p className="mt-1 text-[11px] text-slate-500">
            停止すると、このテナントの利用者はクラウドに入れなくなり、拠点の G・VMS からの受信も止まります。現場の録画は止まりません。データは消えません。
          </p>
        </Field>
      )}

      {suspending && (
        <div role="alert" className="space-y-2 rounded border border-amber-300 bg-amber-50 px-3 py-3 text-xs text-slate-700">
          <p className="font-bold text-amber-800">このテナントを停止します。保存すると、すぐに次のとおりになります。</p>
          <ul className="list-disc space-y-0.5 pl-5">
            <li>利用者 {(impact?.users ?? 0).toLocaleString()} 人がクラウドに入れなくなります（画面も API も使えません）。</li>
            <li>拠点 {(impact?.stores ?? 0).toLocaleString()} か所・エッジ {(impact?.edges ?? 0).toLocaleString()} 台の G・VMS は、クラウドへつなげなくなります（通知・遠隔視聴・自動更新が止まります）。</li>
            <li>現場の録画は止まりません。データも消えません。「有効」に戻して保存すれば元どおりになります。</li>
          </ul>
          <label className="block pt-1">
            <span className="mb-1 block text-[11px] font-bold tracking-wider text-slate-600">
              確認のため、テナント名「{initial.name}」を入力
            </span>
            <input value={confirmName} onChange={(e) => setConfirmName(e.target.value)} autoComplete="off"
                   aria-label="停止するテナントの名前"
                   className="w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-sm" placeholder="ここにテナント名を入力" />
          </label>
        </div>
      )}

      <Field label="スラッグ (任意・英小文字/数字/ハイフン)">
        <input value={form.slug ?? ''} onChange={(e) => setForm({ ...form, slug: e.target.value || null })}
               className="w-full rounded border border-slate-300 px-2 py-1.5 text-sm font-mono" placeholder="例: acme-corp" />
        <p className="mt-1 text-[11px] text-slate-500">URL 等で使う識別子。未入力可。重複不可。</p>
      </Field>

      <Field label="拠点数の上限（空欄＝無制限）">
        <div className="flex items-center gap-2">
          <LimitInput value={form.max_stores} onChange={(v) => setForm({ ...form, max_stores: v })} />
          {mode === 'edit' && usage && (
            <span className={`text-[11px] ${form.max_stores != null && usage.stores > form.max_stores ? 'font-bold text-amber-600' : 'text-slate-500'}`}>
              現在 {usage.stores.toLocaleString()} 拠点
              {form.max_stores != null && usage.stores > form.max_stores && '（上限超過・警告）'}
            </span>
          )}
        </div>
        <p className="mt-1 text-[11px] text-slate-500">上限を超えても拠点は作成できます（超過時は警告を表示）。</p>
      </Field>

      <Field label="月次レポート作成日（毎月・1〜28）">
        <div className="flex items-center gap-2">
          <input type="number" min={1} max={28} value={form.report_day ?? ''} placeholder="28"
            onChange={(e) => {
              const raw = e.target.value.trim()
              if (raw === '') return setForm({ ...form, report_day: null })
              const n = Math.min(28, Math.max(1, Math.trunc(Number(raw))))
              setForm({ ...form, report_day: Number.isFinite(n) ? n : null })
            }}
            className="w-24 rounded border border-slate-300 px-2 py-1.5 text-sm font-mono tabular-nums" />
          <span className="text-[11px] text-slate-500">空欄＝既定28日</span>
        </div>
        <p className="mt-1 text-[11px] text-slate-500">毎月この日に前月分の利用状況レポートを確定・通知します（通知は今後対応）。29〜31日は月により無いため28まで。</p>
      </Field>

      <fieldset className="rounded border border-slate-200 p-3">
        <legend className="px-1 text-[11px] font-bold uppercase tracking-wider text-slate-500">
          オプション機能（有料）
        </legend>
        <p className="mb-2 text-[11px] text-slate-500">
          Monitor + BCP は基本パック（常時有効）。チェックで契約有効化（対応メニュー可視）。
          「ON上限」は、その機能を<b>拠点別にON</b>にできる拠点数の上限（空欄＝無制限）。上限を超えても登録は可能で、超過時は<b className="text-amber-600">警告</b>表示。
        </p>
        <div className="space-y-2.5">
          <OptionRow
            label="巡回（AI警備 / /security）"
            checked={form.opt_patrol}
            onChecked={(c) => setForm({ ...form, opt_patrol: c })}
            max={form.max_patrol}
            onMax={(v) => setForm({ ...form, max_patrol: v })}
            usage={mode === 'edit' ? usage?.patrol : undefined}
          />
          <OptionRow
            label="発報（アラーム / /alarms）"
            checked={form.opt_alarm}
            onChecked={(c) => setForm({ ...form, opt_alarm: c })}
            max={form.max_alarm}
            onMax={(v) => setForm({ ...form, max_alarm: v })}
            usage={mode === 'edit' ? usage?.alarm : undefined}
          />
          <OptionRow
            label="手荷物検査（/baggage・検査設定）"
            checked={form.opt_baggage}
            onChecked={(c) => setForm({ ...form, opt_baggage: c })}
            max={form.max_baggage}
            onMax={(v) => setForm({ ...form, max_baggage: v })}
            usage={mode === 'edit' ? usage?.baggage : undefined}
          />
          <OptionRow
            label="発報の映像（警備システム）"
            checked={form.opt_guard_alarm}
            onChecked={(c) => setForm({ ...form, opt_guard_alarm: c })}
            max={form.max_guard_alarm}
            onMax={(v) => setForm({ ...form, max_guard_alarm: v })}
            usage={mode === 'edit' ? usage?.guard_alarm : undefined}
          />
          <OptionRow
            label="遠隔の巡回（警備システム）"
            checked={form.opt_guard_patrol}
            onChecked={(c) => setForm({ ...form, opt_guard_patrol: c })}
            max={form.max_guard_patrol}
            onMax={(v) => setForm({ ...form, max_guard_patrol: v })}
            usage={mode === 'edit' ? usage?.guard_patrol : undefined}
          />
        </div>
      </fieldset>

      <fieldset className="rounded border border-slate-200 p-3">
        <legend className="px-1 text-[11px] font-bold uppercase tracking-wider text-slate-500">
          要望の収集
        </legend>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={form.feedback_enabled}
                 onChange={(e) => setForm({ ...form, feedback_enabled: e.target.checked })} />
          要望の受付
        </label>
        <p className="mt-1 text-[11px] text-slate-500">
          テナント管理者がクラウドの画面から、拠点の G・VMS の管理者が G・VMS から、要望・困りごとを送れます。
          外すと、クラウドの画面の入口（画面右上の「要望・困りごと」と設定の「要望」）を出さず、拠点の G・VMS から届く要望も受けません
          （拠点は手元に残し、1 時間ごとに送り直します。戻せば 1 時間以内に届きます）。これまでの要望と返事は消えません。
        </p>
      </fieldset>

      {err  && <p className="rounded bg-red-50 px-3 py-2 text-xs text-red-700">{err}</p>}
      {done && <p className="rounded bg-emerald-50 px-3 py-2 text-xs text-emerald-700">保存しました</p>}

      <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
        <Link href="/admin/tenants"
              className="rounded border border-slate-300 bg-white px-4 py-1.5 text-sm text-slate-600 hover:bg-slate-50">
          キャンセル
        </Link>
        <button type="submit" disabled={busy || !confirmOk}
                className="rounded bg-blue-600 px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50">
          {busy ? '保存中…' : mode === 'create' ? '作成' : suspending ? '停止して保存' : '保存'}
        </button>
      </div>
    </form>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-slate-500">{label}</span>
      {children}
    </label>
  )
}

/** 数量上限の入力。空欄=無制限(null)。 */
function LimitInput({ value, onChange }: { value: number | null; onChange: (v: number | null) => void }) {
  return (
    <input
      type="number"
      min={0}
      max={100000}
      value={value ?? ''}
      placeholder="無制限"
      onChange={(e) => {
        const raw = e.target.value.trim()
        if (raw === '') return onChange(null)
        const n = Math.max(0, Math.trunc(Number(raw)))
        onChange(Number.isFinite(n) ? n : null)
      }}
      className="w-28 rounded border border-slate-300 px-2 py-1.5 text-sm font-mono tabular-nums"
    />
  )
}

/** オプション1行: ON/OFF（契約）＋ ON上限（店舗数）＋ 現在ON数。 */
function OptionRow({
  label, checked, onChecked, max, onMax, usage,
}: {
  label: string
  checked: boolean
  onChecked: (c: boolean) => void
  max: number | null
  onMax: (v: number | null) => void
  usage?: number
}) {
  const over = usage != null && max != null && usage > max
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-slate-100 pb-2 last:border-b-0 last:pb-0">
      <label className="flex min-w-[16rem] items-center gap-2 text-sm">
        <input type="checkbox" checked={checked} onChange={(e) => onChecked(e.target.checked)} />
        {label}
      </label>
      <span className="flex items-center gap-1.5 text-[11px] text-slate-500">
        ON上限
        <LimitInput value={max} onChange={onMax} />
      </span>
      {usage != null && (
        <span className={`text-[11px] tabular-nums ${over ? 'font-bold text-amber-600' : 'text-slate-500'}`}>
          現在ON {usage.toLocaleString()}{max != null ? ` / ${max.toLocaleString()}` : ''} 拠点
          {over && '（上限超過・警告）'}
        </span>
      )}
    </div>
  )
}
