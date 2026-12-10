import Link from 'next/link'
import { redirect } from 'next/navigation'
import { AdminShell } from '@/components/AdminShell'
import { PageHeader, LinkBtn } from '@/components/admin/PageHeader'
import { AdminDenied } from '@/components/admin/AdminDenied'
import { requireSuperAdmin } from '@/lib/admin/guard'
import { getT } from '@/lib/i18n/server'
import { runningAheadOfDesired } from '@/lib/ota/version-order'

interface Row {
  id: string
  name: string
  status: string
  agent_version: string | null
  desired_agent_version: string | null
  ota_mode: 'onsite' | 'auto' | null
  last_seen_at: string | null
  stores: { id: string; name: string; area_code: string | null } | null
  recorders: { id: string }[]
}

/** 目標版が設定済みで未到達なら「更新待ち」（OTA_SPEC §6 の成否観測）。
 *  現地更新モードはクラウドから配らないので、目標版が残っていても待ちではない。 */
function otaPending(e: Row): boolean {
  if (!e.desired_agent_version || e.ota_mode !== 'auto') return false
  const running = (e.agent_version ?? '').replace(/^nvmsd\//, '')
  // 目標より新しい版で動いていれば、自動更新は何もしない (古い版へは戻さない)。待ちと出さない
  if (runningAheadOfDesired(running, e.desired_agent_version)) return false
  return running !== e.desired_agent_version
}

const STATUS_STYLE: Record<string, string> = {
  online:  'bg-emerald-100 text-emerald-700',
  idle:    'bg-emerald-100 text-emerald-700',
  grid:    'bg-blue-100 text-blue-700',
  live:    'bg-violet-100 text-violet-700',
  vod:     'bg-orange-100 text-orange-700',
  error:   'bg-red-100 text-red-700',
  offline: 'bg-slate-200 text-slate-600',
}

export default async function EdgesAdmin({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; q?: string }>
}) {
  const { status, q } = await searchParams
  // ②運営管理＝super_admin 専用（メニューでも非表示。直URL到達をここで遮断）。
  const guard = await requireSuperAdmin()
  if (!guard.ok) { if (guard.status === 401) redirect('/login'); return <AdminDenied pathname="/admin/edges" /> }
  const supa = guard.supa
  const t = await getT()
  const te = t.adminEdges

  let query = supa
    .from('edge_devices')
    .select(`
      id, name, status, agent_version, desired_agent_version, ota_mode, last_seen_at,
      stores ( id, name, area_code ),
      recorders ( id )
    `)
    .order('name')
    .limit(500)
  if (status) query = query.eq('status', status)
  if (q)      query = query.ilike('name', `%${q}%`)

  const { data } = await query
  const rows = (data ?? []) as never as Row[]

  return (
    <AdminShell pathname="/admin/edges" section="admin">
      <PageHeader
        title={te.title}
        crumb={[{ href: '/admin', label: t.breadcrumb.admin }, { href: '/admin/edges', label: t.adminNav.edges }]}
        actions={<LinkBtn href="/admin/edges/new" variant="primary">{te.addBtn}</LinkBtn>}
      />

      <form className="flex gap-2 border-b border-slate-200 bg-white px-5 py-3 text-xs">
        <input name="q" defaultValue={q ?? ''} placeholder={te.searchPlaceholder}
               className="rounded border border-slate-200 px-2 py-1" />
        <select name="status" defaultValue={status ?? ''}
                className="rounded border border-slate-200 px-2 py-1">
          <option value="">{te.allStatuses}</option>
          <option value="online">online</option>
          <option value="idle">idle</option>
          <option value="grid">grid</option>
          <option value="live">live</option>
          <option value="vod">vod</option>
          <option value="error">error</option>
          <option value="offline">offline</option>
        </select>
        <button className="rounded bg-slate-700 px-3 py-1 text-white">{te.filterBtn}</button>
      </form>

      <div className="px-5 py-4">
        <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 text-[11px] font-bold uppercase tracking-wider text-slate-500">
              <tr>
                <th className="px-3 py-2 text-left">{te.colName}</th>
                <th className="px-3 py-2 text-left">{te.colStore}</th>
                <th className="px-3 py-2 text-left">{te.colArea}</th>
                <th className="px-3 py-2 text-left">{te.colStatus}</th>
                <th className="px-3 py-2 text-left">{te.colVersion}</th>
                <th className="px-3 py-2 text-left">{te.colRecorders}</th>
                <th className="px-3 py-2 text-left">{te.colLastSeen}</th>
                <th className="px-3 py-2"></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e) => (
                <tr key={e.id} className="border-t border-slate-100">
                  <td className="px-3 py-2 font-medium">{e.name}</td>
                  <td className="px-3 py-2">{e.stores?.name ?? t.common.dash}</td>
                  <td className="px-3 py-2">{e.stores?.area_code ?? t.common.dash}</td>
                  <td className="px-3 py-2">
                    <span className={'inline-block rounded px-2 py-0.5 text-[11px] font-semibold ' + (STATUS_STYLE[e.status] ?? 'bg-slate-200 text-slate-600')}>
                      {e.status}
                    </span>
                  </td>
                  <td className="px-3 py-2 font-mono">
                    {e.agent_version ?? t.common.dash}
                    {otaPending(e) && (
                      <span className="ml-1.5 rounded bg-amber-100 px-1.5 py-0.5 font-sans text-[10px] font-semibold text-amber-700">
                        更新待ち → {e.desired_agent_version}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2">{e.recorders?.length ?? 0}</td>
                  <td className="px-3 py-2 text-slate-500">
                    {e.last_seen_at ? new Date(e.last_seen_at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }) : t.common.dash}
                  </td>
                  <td className="px-3 py-2 text-right">
                    <Link href={`/admin/edges/${e.id}`} className="text-blue-600 hover:underline">{te.editLink}</Link>
                  </td>
                </tr>
              ))}
              {rows.length === 0 && (
                <tr><td colSpan={8} className="px-3 py-6 text-center text-slate-400">{te.empty}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </AdminShell>
  )
}
