import { redirect } from 'next/navigation'
import { AdminShell } from '@/components/AdminShell'
import { PageHeader } from '@/components/admin/PageHeader'
import { GvmsTabs } from '@/components/admin/GvmsTabs'
import { AdminDenied } from '@/components/admin/AdminDenied'
import { requireAdmin } from '@/lib/admin/guard'
import { createSupabaseService } from '@/lib/supabase/server'
import { resolveAdminContext } from '@/lib/tenant/acting'
import { getT } from '@/lib/i18n/server'
import { LicensesClient, type LicRow, type EdgeOpt, type HistRow, type SiteLicense } from './licenses-client'

// 死活報告がこれより古ければ、拠点の状態は「分からない」とする（/admin/fleet と同じ 15 分）
const STALE_MS = 15 * 60_000
const isStale = (at: string | null) => !at || Date.now() - new Date(at).getTime() > STALE_MS

/**
 * ライセンスのクラウド管理（LICENSE_SPEC.md・第1弾 A4）。
 * 発行・差し替え・失効は運営（super_admin）だけ（2026-11-16 発注者の決定・ライセンスは当社が発行する）。
 * テナント管理者・拠点管理者は自分の範囲の一覧を見るだけ。super_admin は横断。スコープは操作中テナント＋ RLS で担保（/admin/provisioning と同型）。
 * 2026-12-12（G・VMS の E-4-10）: 見出しはキーから読み取った値・拠点の無い行（閉域・評価）・
 * 台帳に無い拠点（MAC を申告していて台帳に有効な行が無い・拠点が報告する状態つき）・発行の履歴（運営だけ）を足した。
 * パートナー・請求番号は履歴にだけあり、テナント管理者（パートナー）には出さない。
 */
export const dynamic = 'force-dynamic'

export default async function LicensesPage() {
  const guard = await requireAdmin()
  if (!guard.ok) { if (guard.status === 401) redirect('/login'); return <AdminDenied pathname="/admin/licenses" /> }
  const t = await getT()
  const ctx = await resolveAdminContext(guard.supa)

  // 見える店舗（操作中テナント＋RLS）。以降はこの store_id 群で絞る。
  let storeQuery = guard.supa.from('stores').select('id, name, area_code').order('name').limit(1000)
  if (ctx.storeIds) storeQuery = storeQuery.in('id', ctx.storeIds)
  else if (ctx.tenantId) storeQuery = storeQuery.eq('tenant_id', ctx.tenantId)
  const { data: storeRows } = await storeQuery
  const stores = (storeRows ?? []) as { id: string; name: string; area_code: string | null }[]
  const storeName = new Map(stores.map((s) => [s.id, s.name]))
  const allowedIds = stores.map((s) => s.id)
  const isSuper = guard.profile.role === 'super_admin'
  const canIssue = isSuper && (!!ctx.tenantId || !!ctx.storeIds)

  const edges: EdgeOpt[] = []
  const rows: LicRow[] = []
  const history: HistRow[] = []
  const svc = createSupabaseService()
  const LIC_COLS = 'id, edge_id, store_id, org_name, max_cameras, max_nodes, edition, options, license_key_id, site_name, expires_at, bound_mac, issued_at, license_version, status, updated_at'
  const camByEdge = new Map<string, number>()
  const siteByEdge = new Map<string, SiteLicense>()
  if (allowedIds.length > 0) {
    // nvms アップリンクのエッジ（発行対象）。MAC・現在カメラ台数も出す。
    const { data: ed } = await svc
      .from('edge_devices')
      .select('id, name, store_id, agent_version, reported_mac')
      .in('store_id', allowedIds)
      .like('agent_version', 'nvmsd/%')
      .order('name')
      .limit(500)
    const edgeIds = (ed ?? []).map((e) => e.id as string)

    // エッジごとの現在カメラ台数（nvms レコーダの recorder_cameras 数）。G・VMS で削除したカメラ
    // (removed_at あり) は数えない — 証跡の参照のため行は残っているが、ライセンスの台数ではない。
    if (edgeIds.length > 0) {
      const { data: recs } = await svc.from('recorders').select('id, edge_id, health, health_at').eq('vendor', 'nvms').in('edge_id', edgeIds)
      const recEdge = new Map((recs ?? []).map((r) => [r.id as string, r.edge_id as string]))
      // 拠点が死活報告で伝えるいま効いているライセンス（health.license・LICENSE_SPEC 付録 A.9）。
      // 台帳に行が無くても、拠点の画面で手で入れたキーで動いていることがある（2026-12-12 の本番で
      // カメラ 122 台の拠点を「評価版で動いている」と出してしまった）。台帳より現地が正。
      for (const r of recs ?? []) {
        const at = (r.health_at as string | null) ?? null
        const h = r.health as Record<string, unknown> | null
        const hl = h && typeof h.license === 'object' && h.license ? h.license as Record<string, unknown> : null
        const str = (v: unknown) => (typeof v === 'string' && v ? v : null)
        siteByEdge.set(r.edge_id as string, {
          state: str(hl?.state),
          stale: isStale(at),
          id: str(hl?.id), edition: str(hl?.edition), expiresAt: str(hl?.expires_at),
          maxCameras: typeof hl?.max_cameras === 'number' ? hl.max_cameras : null,
          reportedAt: at,
          // 拠点がいま当てているキーが届いた配送の版（付録 E）と、直近に受けられなかった理由
          appliedVersion: typeof hl?.applied_version === 'number' ? hl.applied_version : null,
          rejected: str((hl?.last_rejected as { reason?: unknown } | undefined)?.reason)?.slice(0, 200) ?? null,
        })
      }
      const recIds = (recs ?? []).map((r) => r.id as string)
      if (recIds.length > 0) {
        const { data: cams } = await svc.from('recorder_cameras').select('recorder_id').in('recorder_id', recIds).is('removed_at', null).limit(200000)
        for (const c of cams ?? []) {
          const e = recEdge.get(c.recorder_id as string); if (!e) continue
          camByEdge.set(e, (camByEdge.get(e) ?? 0) + 1)
        }
      }
    }
    for (const e of ed ?? []) {
      edges.push({ id: e.id as string, name: (e.name as string) ?? '(無名)', store: storeName.get(e.store_id as string) ?? '—',
        mac: (e.reported_mac as string | null) ?? null, cameras: camByEdge.get(e.id as string) ?? 0,
        site: siteByEdge.get(e.id as string) ?? null })
    }
  }

  // 台帳: 見える店舗の行 ＋ 操作中テナントの拠点の無い行（閉域・評価）
  const licRows: Record<string, unknown>[] = []
  if (allowedIds.length > 0) {
    const { data } = await svc.from('licenses').select(LIC_COLS).in('store_id', allowedIds).order('created_at', { ascending: false }).limit(500)
    licRows.push(...(data ?? []))
  }
  if (ctx.tenantId && !ctx.storeIds) {
    const { data } = await svc.from('licenses').select(LIC_COLS).eq('tenant_id', ctx.tenantId).is('edge_id', null).order('created_at', { ascending: false }).limit(500)
    licRows.push(...(data ?? []))
  }
  const edgeName = new Map(edges.map((e) => [e.id, e.name]))
  for (const l of licRows) {
    const edgeId = (l.edge_id as string | null) ?? null
    rows.push({
      id: l.id as string, edgeId,
      edge: edgeId ? (edgeName.get(edgeId) ?? '(不明)') : null,
      store: l.store_id ? (storeName.get(l.store_id as string) ?? '—') : null,
      site: (l.site_name as string | null) ?? null,
      org: (l.org_name as string | null) ?? null,
      keyId: (l.license_key_id as string | null) ?? null,
      edition: (l.edition as string | null) ?? null,
      maxCameras: (l.max_cameras as number | null) ?? null,
      maxNodes: (l.max_nodes as number | null) ?? null,
      options: (l.options as string[] | null) ?? [],
      cameras: edgeId ? (camByEdge.get(edgeId) ?? 0) : null,
      expiresAt: (l.expires_at as string | null) ?? null,
      issuedAt: (l.issued_at as string | null) ?? null,
      boundMac: (l.bound_mac as string | null) ?? null,
      siteLic: edgeId ? (siteByEdge.get(edgeId) ?? null) : null,
      version: l.license_version as number,
      status: l.status as 'active' | 'revoked',
    })
  }

  // 発行の履歴（運営だけ・パートナーと請求番号を含む）。操作中テナントがあればそのテナントだけ
  if (isSuper) {
    let hq = svc.from('license_issues')
      .select('id, license_row_id, kind, prev_key_id, reason, license_key_id, org_name, site_name, edition, max_cameras, max_nodes, options, expires_at, partner, tier, plan, contract_start, billing_ref, approved_by, signature_checked, signed_in_cloud, created_at')
      .order('created_at', { ascending: false }).limit(200)
    if (ctx.tenantId) hq = hq.eq('tenant_id', ctx.tenantId)
    const { data } = await hq
    for (const h of data ?? []) history.push(h as unknown as HistRow)
  }

  return (
    <AdminShell pathname="/admin/licenses" section="admin">
      <PageHeader title="ライセンス"
        crumb={[{ href: '/admin', label: t.breadcrumb.admin }, { href: '/admin/fleet', label: '拠点の G・VMS' }, { href: '/admin/licenses', label: 'ライセンス' }]} />
      <GvmsTabs current="/admin/licenses" />
      <div className="p-5">
        <LicensesClient edges={edges} rows={rows} history={history} canIssue={canIssue} isSuper={isSuper}
          canSign={isSuper && !!process.env.NVMS_LICENSE_SIGNING_KEY} />
      </div>
    </AdminShell>
  )
}
