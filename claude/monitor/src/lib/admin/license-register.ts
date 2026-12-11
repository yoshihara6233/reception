/**
 * ライセンスの台帳への登録（貼ったキー・画面で発行したキーの共通・G・VMS の E-4-10）。
 * サーバだけで使う。
 *
 * 対象（拠点か、拠点の無い行）とテナント・いま有効な行を決め、発行簿と同じ決まりを確かめ、
 * licenses を入れる / 差し替え（版 +1）、発行の履歴 license_issues へ 1 行足し、監査に残す。
 */
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createSupabaseService } from '@/lib/supabase/server'
import { recordAudit, storeIdForEdge } from '@/lib/admin/audit'
import { dbErrorCode } from '@/lib/api/db-error'
import { resolveAdminContext } from '@/lib/tenant/acting'
import { LICENSE_KINDS, checkIssueRules, jstDate, type LicensePayload } from '@/lib/admin/license-rules'

const opt = (max: number) => z.string().max(max).transform((s) => s.trim() || null).nullable().optional()

/** 登録の手続きの項目（キーそのものと中身は別に渡す）。 */
export const RegisterFields = z.object({
  edge_id:        z.string().uuid().nullable().optional(),
  // 拠点の無い行を差し替えるとき、置き換える元の行（licenses.id）
  replace_id:     z.string().uuid().nullable().optional(),
  kind:           z.enum(LICENSE_KINDS),
  reason:         opt(500),
  partner:        opt(200),
  tier:           z.enum(['bronze', 'gold', 'platinum', 'direct']).nullable().optional(),
  site_name:      opt(200),
  plan:           z.enum(['1y', '60m']).nullable().optional(),
  contract_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  billing_ref:    opt(100),
  received_at:    z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/).nullable().optional(),
  approved_by:    opt(100),
  notes:          opt(1000),
})
export type RegisterInput = z.infer<typeof RegisterFields>

export interface RegisterActor { supa: SupabaseClient; userId: string }

interface CurRow { id: string; license_version: number; issued_at: string | null; fingerprint: string | null; license_key_id: string | null }

export interface Target {
  edgeId: string | null
  tenantId: string
  storeId: string | null
  reportedMac: string | null
  cur: CurRow | null
}

type Fail = { ok: false; status: number; body: Record<string, unknown> }

/** 対象（拠点か、拠点の無い行）とテナント・いま有効な行を決める。 */
export async function resolveTarget(actor: RegisterActor, b: RegisterInput): Promise<{ ok: true; target: Target } | Fail> {
  const svc = createSupabaseService()
  const edgeId = b.edge_id ?? null
  if (edgeId) {
    // 認可: 呼び出し管理者からそのエッジ（＝店舗）が見えるか（RLS セッション）→ tenant を得る。
    const { data: edge } = await actor.supa
      .from('edge_devices').select('id, store_id, reported_mac, stores(tenant_id)').eq('id', edgeId).maybeSingle()
    if (!edge) return { ok: false, status: 404, body: { error: 'edge_not_found' } }
    const t = (edge as { stores?: { tenant_id?: string } }).stores?.tenant_id
    if (!t) return { ok: false, status: 400, body: { error: 'edge_has_no_tenant' } }
    const { data } = await svc.from('licenses')
      .select('id, license_version, issued_at, fingerprint, license_key_id').eq('edge_id', edgeId).eq('status', 'active').maybeSingle()
    return { ok: true, target: {
      edgeId, tenantId: t, storeId: (edge.store_id as string | null) ?? null,
      reportedMac: (edge.reported_mac as string | null)?.toLowerCase() ?? null, cur: (data as CurRow | null) ?? null,
    } }
  }
  const ctx = await resolveAdminContext(actor.supa)
  if (!ctx.tenantId) return { ok: false, status: 400, body: { error: 'tenant_required' } }
  let cur: CurRow | null = null
  if (b.replace_id) {
    const { data } = await svc.from('licenses')
      .select('id, license_version, issued_at, fingerprint, license_key_id')
      .eq('id', b.replace_id).eq('tenant_id', ctx.tenantId).is('edge_id', null).eq('status', 'active').maybeSingle()
    if (!data) return { ok: false, status: 404, body: { error: 'replace_not_found' } }
    cur = data as CurRow
  }
  return { ok: true, target: { edgeId: null, tenantId: ctx.tenantId, storeId: null, reportedMac: null, cur } }
}

/** 発行簿と同じ決まり（キーの中身が決まってから確かめる）。 */
export function ruleFailure(p: LicensePayload, fingerprint: string, b: RegisterInput, t: Target): Fail | null {
  const rule = checkIssueRules(p, fingerprint, {
    kind: b.kind, partner: b.partner ?? null, siteName: b.site_name ?? null, hasEdge: !!t.edgeId,
    billingRef: b.billing_ref ?? null, approvedBy: b.approved_by ?? null, reason: b.reason ?? null,
  }, t.cur ? { issuedAt: t.cur.issued_at, fingerprint: t.cur.fingerprint } : null)
  if (!rule) return null
  return { ok: false, status: rule === 'older_license' || rule === 'same_license' || rule === 'replace_kind_required' ? 409 : 400, body: { error: rule } }
}

/**
 * 台帳へ書く（licenses の入れる / 差し替え・発行の履歴・監査）。
 * 先に resolveTarget と ruleFailure を通しておくこと。
 */
export async function writeLicense(
  actor: RegisterActor, b: RegisterInput, t: Target,
  lic: { key: string; payload: LicensePayload; fingerprint: string; signatureChecked: boolean },
  opts: { signedInCloud: boolean },
): Promise<{ ok: true; body: Record<string, unknown> } | Fail> {
  const svc = createSupabaseService()
  const p = lic.payload
  const warnings: string[] = []
  if (!lic.signatureChecked) warnings.push('signature_unchecked')
  if (p.macs.length === 0) warnings.push('unbound')
  // クラスタでは窓口ノードの MAC だけが申告される（付録 A.4）。合わなくても止めず、知らせるだけ
  if (t.reportedMac && p.macs.length > 0 && !p.macs.includes(t.reportedMac)) warnings.push('mac_not_reported')

  const meta = {
    org_name: p.org,
    max_cameras: p.max_cameras,
    max_nodes: p.max_nodes,
    edition: p.edition,
    options: p.options,
    license_key_id: p.id,
    issued_at: p.issued_at,
    expires_at: p.expires_at ? jstDate(p.expires_at) : null,
    bound_mac: p.macs.length > 0 ? p.macs.join(',') : null,
    fingerprint: lic.fingerprint,
    site_name: b.site_name ?? null,
    notes: b.notes ?? null,
  }

  let rowId: string
  let version: number
  if (t.cur) {
    version = t.cur.license_version + 1
    const { error } = await svc.from('licenses').update({
      ...meta, license_blob: lic.key, license_version: version, updated_at: new Date().toISOString(),
    }).eq('id', t.cur.id)
    if (error) return { ok: false, status: 500, body: { error: dbErrorCode(error, '/api/admin/licenses') } }
    rowId = t.cur.id
  } else {
    version = 1
    const { data, error } = await svc.from('licenses').insert({
      edge_id: t.edgeId, store_id: t.storeId, tenant_id: t.tenantId, ...meta, license_blob: lic.key,
      created_by: actor.userId,
    }).select('id').single()
    if (error) {
      const dup = error.code === '23505'
      return { ok: false, status: dup ? 409 : 500, body: { error: dup ? 'active_license_exists' : dbErrorCode(error, '/api/admin/licenses') } }
    }
    rowId = data.id
  }

  // 発行の履歴（書き換えない）。キーそのものは置かず指紋だけ
  const { error: histErr } = await svc.from('license_issues').insert({
    license_row_id: rowId, tenant_id: t.tenantId, edge_id: t.edgeId, store_id: t.storeId,
    kind: b.kind, prev_key_id: t.cur?.license_key_id ?? null, reason: b.reason ?? null,
    license_key_id: p.id, org_name: p.org, edition: p.edition, max_cameras: p.max_cameras, max_nodes: p.max_nodes,
    options: p.options, macs: p.macs, issued_at: p.issued_at, expires_at: p.expires_at,
    fingerprint: lic.fingerprint, license_version: version,
    site_name: b.site_name ?? null, partner: b.partner ?? null, tier: b.tier ?? null, plan: b.plan ?? null,
    contract_start: b.contract_start ?? null, billing_ref: b.billing_ref ?? null,
    received_at: b.received_at ? new Date(b.received_at.length === 10 ? `${b.received_at}T00:00:00+09:00` : `${b.received_at}:00+09:00`).toISOString() : null,
    approved_by: b.approved_by ?? null, notes: b.notes ?? null,
    signature_checked: lic.signatureChecked, signed_in_cloud: opts.signedInCloud, created_by: actor.userId,
  })
  if (histErr) {
    // 台帳の行は書けたが履歴が書けなかった。黙って成功にしない（運営がやり直せるように知らせる）
    return { ok: false, status: 500, body: { error: dbErrorCode(histErr, '/api/admin/licenses#history'), id: rowId, ledger_written: true } }
  }

  await recordAudit(actor.supa, {
    actorUserId: actor.userId,
    action: opts.signedInCloud ? 'license.sign' : t.cur ? 'license.reissue' : 'license.issue',
    targetType: t.edgeId ? 'edge' : 'license',
    targetId: t.edgeId ?? rowId,
    storeId: t.edgeId ? await storeIdForEdge(actor.supa, t.edgeId) : null,
    changes: {
      kind: b.kind, license_key_id: p.id, org_name: p.org, max_cameras: p.max_cameras, max_nodes: p.max_nodes,
      expires_at: meta.expires_at, options: p.options, macs: p.macs, signature_checked: lic.signatureChecked,
      signed_in_cloud: opts.signedInCloud, replaced: t.cur?.license_key_id ?? null,
    },
  })
  return { ok: true, body: { ok: true, id: rowId, version, license_key_id: p.id, signature_checked: lic.signatureChecked, warnings } }
}
