'use client'

import { useState } from 'react'

export function EnrollForm() {
  const [code, setCode] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true); setErr(null)
    try {
      const r = await fetch('/api/guard/station/enroll', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }),
      })
      if (r.ok) { location.assign('/security/console'); return }
      setErr(r.status === 429
        ? '入力が続いたため、しばらく受け付けません。15 分ほど待ってください。'
        : 'コードが違うか、期限が切れています。管理者に出し直しを頼んでください。')
    } catch {
      setErr('送れませんでした。回線を確かめてください。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={submit} className="mt-4">
      <label className="block text-xs text-ge-ink-3 dark:text-gedink2" htmlFor="guard-enroll-code">登録コード</label>
      <input id="guard-enroll-code" autoFocus autoComplete="off" autoCapitalize="characters" spellCheck={false} value={code} maxLength={20}
        onChange={(e) => setCode(e.target.value.toUpperCase())}
        className="mt-1 w-full rounded border border-ge-line bg-white px-3 py-2 font-ge-mono text-xl tracking-[0.2em] text-ge-ink dark:border-gedline dark:bg-gedbg dark:text-gedink" />
      {err && <p className="mt-2 text-sm text-ge-danger">{err}</p>}
      <button type="submit" disabled={busy || code.replace(/[\s-]/g, '').length < 10}
        className="mt-4 rounded bg-ge-accent px-4 py-2 text-sm font-medium text-white disabled:opacity-50 dark:bg-gedaccent dark:text-gedbg">
        この端末を席にする
      </button>
    </form>
  )
}
