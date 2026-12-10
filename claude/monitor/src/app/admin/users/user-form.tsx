'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { generateInitialPassword, INITIAL_PASSWORD_TTL_HOURS } from '@/lib/auth/initial-password'

export type Role = 'super_admin' | 'tenant_admin' | 'store_manager' | 'baggage_manager' | 'viewer'

export interface FormInitial {
  email:        string
  display_name: string
  role:         Role
  tenant_id:    string | null
  store_ids:    string[]
}

export interface TenantOpt { id: string; name: string }
export interface StoreOpt  { id: string; name: string; tenant_id: string | null }

interface Props {
  mode:     'create' | 'edit'
  id?:      string                // edit only
  initial:  FormInitial
  tenants:  TenantOpt[]
  stores:   StoreOpt[]
  canCreateSuperAdmin: boolean    // false for tenant_admin
}

// 画面には内部名を出さない (2026-11-04・シナリオ試験 S-4 の所見)
const ROLE_LABELS: Record<Role, string> = {
  super_admin:     '全体管理者',
  tenant_admin:    'テナント管理者',
  store_manager:   '拠点管理者',
  baggage_manager: '手荷物検査店長',
  viewer:          '閲覧者',
}

export function UserForm({ mode, id, initial, tenants, stores, canCreateSuperAdmin }: Props) {
  const router = useRouter()
  const [form, setForm] = useState(initial)
  const [password, setPassword] = useState('')
  // 「自動で作る」で作ったときは、本人へ渡せるよう見える形で出す
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err,  setErr]  = useState<string | null>(null)
  const [done, setDone] = useState(false)

  // テナント未選択時は「全店舗」ではなく空にする（他テナントの店舗を担当に
  // 割り当てられる誤操作を防ぐ）。テナントを選ぶとその店舗だけが候補に出る。
  const filteredStores = form.tenant_id
    ? stores.filter((s) => s.tenant_id === form.tenant_id)
    : []

  const showStorePicker = form.role === 'store_manager' || form.role === 'baggage_manager' || form.role === 'viewer'

  async function save(e: React.FormEvent) {
    e.preventDefault()
    setErr(null); setDone(false); setBusy(true)

    const url = mode === 'create' ? '/api/admin/users' : `/api/admin/users/${id}`
    const method = mode === 'create' ? 'POST' : 'PUT'

    const body: Record<string, unknown> = {
      display_name: form.display_name,
      role:         form.role,
      tenant_id:    form.tenant_id,
      store_ids:    showStorePicker ? form.store_ids : [],
    }
    if (mode === 'create') {
      body.email    = form.email
      body.password = password
    } else if (password) {
      body.password = password
    }

    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    setBusy(false)

    if (!res.ok) {
      const j = await res.json().catch(() => ({}))
      // パスワードの決まりに合わないときは、理由の文だけを出す (ASVS 6.2.11)。
      // ほかは日本語の文にする (2026-12-11・内部の英語の名前をそのまま出さない)
      setErr(j.error === 'password_policy' && j.message ? j.message
        : USER_ERRORS[j.error as string] ?? `保存できませんでした（${j.error ?? res.status}）`)
      return
    }
    setDone(true)
    if (mode === 'create') {
      router.push('/admin/users')
      router.refresh()
    } else {
      router.refresh()
    }
  }

  function toggleStore(id: string) {
    setForm((f) => ({
      ...f,
      store_ids: f.store_ids.includes(id)
        ? f.store_ids.filter((x) => x !== id)
        : [...f.store_ids, id],
    }))
  }

  return (
    <form
      onSubmit={save}
      autoComplete="off"
      // Chrome は autoComplete="off" を無視するので、ダミー隠しフィールドで
      // パスワードマネージャを"先に消費"させてから本物のフィールドを置く
      className="space-y-4 rounded-lg border border-slate-200 bg-white p-5 text-sm"
    >
      {/* Chrome オートフィル誘導用ダミー (display:none では効かないため off-screen) */}
      <input type="text"     name="fakeusernameremembered"  autoComplete="username"     style={{ position: 'absolute', left: -9999, width: 1, height: 1, opacity: 0 }} tabIndex={-1} aria-hidden="true" />
      <input type="password" name="fakepasswordremembered"  autoComplete="new-password" style={{ position: 'absolute', left: -9999, width: 1, height: 1, opacity: 0 }} tabIndex={-1} aria-hidden="true" />

      <Field label="メールアドレス *">
        <input
          type="email"
          required
          disabled={mode === 'edit'}
          value={form.email}
          onChange={(e) => setForm({ ...form, email: e.target.value })}
          autoComplete="off"
          // ブラウザに「これはログインフォームではない」と伝える
          name="new_user_email_field"
          className="w-full rounded border border-slate-300 px-2 py-1.5 text-sm disabled:bg-slate-50 disabled:text-slate-500"
        />
        {mode === 'edit' && (
          <p className="mt-1 text-[11px] text-slate-500">メールは変更できません</p>
        )}
      </Field>

      <Field label={mode === 'create' ? '仮のパスワード * (8文字以上)' : 'パスワードの再発行 (空欄なら変更しない)'}>
        <div className="flex gap-2">
          <input
            type={showPassword ? 'text' : 'password'}
            required={mode === 'create'}
            minLength={8}
            value={password}
            onChange={(e) => { setPassword(e.target.value); setShowPassword(false) }}
            autoComplete="new-password"
            name="new_user_password_field"
            className="w-full rounded border border-slate-300 px-2 py-1.5 text-sm font-mono"
            placeholder={mode === 'edit' ? '••••••••' : ''}
          />
          <button
            type="button"
            onClick={() => { setPassword(generateInitialPassword()); setShowPassword(true) }}
            className="shrink-0 rounded border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
          >
            自動で作る
          </button>
        </div>
        {/* 管理者が決めたパスワードは仮 (ASVS 6.4.1・lib/auth/initial-password.ts) */}
        <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
          {mode === 'create'
            ? `本人は初回のログインで、ご自身のパスワードに変更します。仮のパスワードは ${INITIAL_PASSWORD_TTL_HOURS} 時間で使えなくなります。`
            : `入れると仮のパスワードになり、本人は次のログインで変更します（${INITIAL_PASSWORD_TTL_HOURS} 時間で使えなくなります）。ご自身のパスワードを変えたときは仮になりません。`}
        </p>
      </Field>

      <Field label="表示名 *">
        <input
          required
          value={form.display_name}
          onChange={(e) => setForm({ ...form, display_name: e.target.value })}
          className="w-full rounded border border-slate-300 px-2 py-1.5 text-sm"
        />
      </Field>

      <div className="grid grid-cols-2 gap-3">
        <Field label="ロール *">
          <select
            value={form.role}
            onChange={(e) => setForm({ ...form, role: e.target.value as Role })}
            className="w-full rounded border border-slate-300 px-2 py-1.5 text-sm"
          >
            {(canCreateSuperAdmin ? (['super_admin','tenant_admin','store_manager','baggage_manager','viewer'] as Role[]) :
              (['tenant_admin','store_manager','baggage_manager','viewer'] as Role[])).map((r) => (
              <option key={r} value={r}>{ROLE_LABELS[r]}</option>
            ))}
          </select>
        </Field>

        <Field label="テナント">
          <select
            value={form.tenant_id ?? ''}
            onChange={(e) => setForm({ ...form, tenant_id: e.target.value || null, store_ids: [] })}
            className="w-full rounded border border-slate-300 px-2 py-1.5 text-sm"
          >
            <option value="">— 指定なし —</option>
            {tenants.map((t) => (
              <option key={t.id} value={t.id}>{t.name}</option>
            ))}
            {/* 保存されている値が選択肢に無いときも、その値を出す。以前は「指定なし」と表示され、
                テナントが外れたように見えた (2026-11-04・シナリオ試験の所見) */}
            {form.tenant_id && !tenants.some((t) => t.id === form.tenant_id) && (
              <option value={form.tenant_id}>現在のテナント（一覧に無い）</option>
            )}
          </select>
        </Field>
      </div>

      {showStorePicker && (
        <Field label={`担当拠点 (${form.store_ids.length} 件選択中)`}>
          <div className="max-h-48 overflow-y-auto rounded border border-slate-200 p-2">
            {filteredStores.length === 0 ? (
              <p className="text-xs text-slate-400">テナントを選択すると拠点が表示されます</p>
            ) : (
              <ul className="space-y-1">
                {filteredStores.map((s) => (
                  <li key={s.id}>
                    <label className="flex items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        checked={form.store_ids.includes(s.id)}
                        onChange={() => toggleStore(s.id)}
                      />
                      <span>{s.name}</span>
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Field>
      )}

      {err  && <p className="rounded bg-red-50 px-3 py-2 text-xs text-red-700">{err}</p>}
      {done && <p className="rounded bg-emerald-50 px-3 py-2 text-xs text-emerald-700">保存しました</p>}

      <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
        <Link
          href="/admin/users"
          className="rounded border border-slate-300 bg-white px-4 py-1.5 text-sm text-slate-600 hover:bg-slate-50"
        >
          キャンセル
        </Link>
        <button
          type="submit"
          disabled={busy}
          className="rounded bg-blue-600 px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50"
        >
          {busy ? '保存中…' : mode === 'create' ? '作成' : '保存'}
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

/** 受け口のエラーの名前 → 画面の文 (users の POST・PUT)。 */
const USER_ERRORS: Record<string, string> = {
  email_exists:               'このメールアドレスは、すでに登録されています。別のアドレスを使うか、一覧からその利用者を編集してください（削除した利用者の場合も、同じアドレスは使えません）。',
  auth_create_failed:         'アカウントを作れませんでした。時間をおいてやり直してください。',
  profile_insert_failed:      '利用者の登録に失敗しました。時間をおいてやり直してください。',
  update_failed:              '保存に失敗しました。時間をおいてやり直してください。',
  password_update_failed:     'パスワードを変えられませんでした。時間をおいてやり直してください。',
  invalid_body:               '入力内容を確かめてください。',
  tenant_required:            'テナントを選んでください。',
  cross_tenant_forbidden:     'ほかのテナントの利用者は操作できません。',
  store_ids_cross_tenant:     'ほかのテナントの拠点は選べません。',
  insufficient_role:          'この操作をする権限がありません。',
  cannot_create_super_admin:  'スーパー管理者はここでは作れません。',
  cannot_promote_super_admin: 'スーパー管理者には変えられません。',
  not_found:                  '利用者が見つかりません（すでに削除された可能性があります）。',
}

