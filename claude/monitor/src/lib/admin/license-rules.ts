/**
 * ライセンスの登録の決まり（画面とサーバの両方で使う・node の部品を使わない）。
 * キーの読み取りと署名の確かめは license-key.ts（サーバだけ）。
 */

export interface LicensePayload {
  id: string
  org: string
  edition: 'standard' | 'enterprise' | 'evaluation'
  max_cameras: number
  max_nodes: number
  issued_at: string
  expires_at: string | null
  macs: string[]
  options: string[]
  note: string | null
}

/** 期限（UTC の時刻）を日本時間の日付 YYYY-MM-DD にする（台帳の expires_at 列・画面の表示）。 */
export function jstDate(iso: string): string {
  const d = new Date(Date.parse(iso) + 9 * 3600 * 1000)
  return d.toISOString().slice(0, 10)
}

// ── 期限の計算（G・VMS の nvms-license と同じ・画面とサーバの両方で使う） ──
const JST_MS = 9 * 3600 * 1000

/** 日付 YYYY-MM-DD の日本時間の日の終わり（23:59:59）。nvms-license の expiresEndOfDay と同じ。 */
export function expiresEndOfDay(date: string): Date {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + 1) - JST_MS - 1000)
}

const PLAN_MONTHS: Record<string, number> = { '1y': 12, '60m': 60 }

/** 支払いの期間の終わり（開始日 + 期間 − 1 日 の日本時間の日の終わり）。nvms-license の planExpires と同じ。 */
export function planExpires(start: string, plan: string): Date | null {
  const m = PLAN_MONTHS[plan]
  if (!m) return null
  const [y, mo, d] = start.split('-').map(Number)
  const last = new Date(Date.UTC(y, mo - 1 + m, d - 1))
  return expiresEndOfDay(last.toISOString().slice(0, 10))
}

/** 発行の種別（G・VMS の nvms-license issue -kind と同じ名前）。 */
export const LICENSE_KINDS = ['new', 'renew', 'expand', 'machine', 'revoke', 'eval', 'convert'] as const
export type LicenseKind = (typeof LICENSE_KINDS)[number]
export const KIND_LABEL: Record<LicenseKind | 'ledger_revoke', string> = {
  new: '新規', renew: '延長', expand: '増設', machine: '機器の変更', revoke: '取り消し',
  eval: '評価', convert: '評価から本契約', ledger_revoke: '台帳で失効',
}
/** 置き換える元が要る種別（差し替えでないと意味が無い）。 */
export const KIND_NEEDS_PREV = new Set<LicenseKind>(['renew', 'expand', 'machine', 'revoke', 'convert'])
/** 理由が要る種別。 */
export const KIND_NEEDS_REASON = new Set<LicenseKind>(['machine', 'revoke'])

export interface IssueInput {
  kind: LicenseKind
  partner: string | null
  siteName: string | null
  hasEdge: boolean
  billingRef: string | null
  approvedBy: string | null
  reason: string | null
}

/** 置き換える元（いま有効な行）の要点。 */
export interface CurrentLicense { issuedAt: string | null; fingerprint: string | null }

export type IssueRuleError =
  | 'partner_required' | 'site_required' | 'billing_required' | 'approval_required' | 'reason_required'
  | 'prev_required' | 'replace_kind_required' | 'older_license' | 'same_license'

/**
 * 登録の決まり（G・VMS の nvms-license issue の発行簿と同じ・2026-12-12 決定）を確かめる。
 *  - パートナーは必須（直販は「直販」）。拠点の無い行は現場の名前が必須
 *  - 本契約（評価でも取り消しでもない）は請求番号と承認した人が必須（本契約は発注者の OK の後に署名する）
 *  - 機器の変更・取り消しは理由が必須
 *  - 延長・増設・機器の変更・取り消し・本契約への切り替えは、置き換える元（いま有効な行）が要る
 *  - いま有効な行があるのに新規・評価としては出せない（差し替えの種別を選ぶ）
 *  - いま有効なものより前に発行したキー・同じキーは断る（拠点も巻き戻しを受けない・付録 A.5）
 */
export function checkIssueRules(p: LicensePayload, fp: string, input: IssueInput, current: CurrentLicense | null): IssueRuleError | null {
  if (!input.partner) return 'partner_required'
  if (!input.hasEdge && !input.siteName) return 'site_required'
  const paid = p.edition !== 'evaluation' && input.kind !== 'revoke'
  if (paid && !input.billingRef) return 'billing_required'
  if (paid && !input.approvedBy) return 'approval_required'
  if (KIND_NEEDS_REASON.has(input.kind) && !input.reason) return 'reason_required'
  if (KIND_NEEDS_PREV.has(input.kind) && !current) return 'prev_required'
  if (!KIND_NEEDS_PREV.has(input.kind) && current) return 'replace_kind_required'
  if (current) {
    if (current.fingerprint && current.fingerprint === fp) return 'same_license'
    if (current.issuedAt && Date.parse(p.issued_at) <= Date.parse(current.issuedAt)) return 'older_license'
  }
  return null
}

/** 画面に出す断りの文。 */
export const ISSUE_ERROR_TEXT: Record<string, string> = {
  bad_format: 'ライセンスキーの形が違います（NVMSLIC1. で始まる 1 行を貼ってください）',
  bad_body: 'ライセンスキーの中身を読めません（貼り付けの欠けがないか確かめてください）',
  bad_fields: 'ライセンスキーの項目が足りません',
  bad_signature: '当社の鍵で署名されたキーではありません（別の鍵・書き換えの疑い）',
  too_large: 'ライセンスキーが長すぎます',
  partner_required: 'パートナーを入れてください（直販は「直販」）',
  site_required: '拠点の無いライセンスは、現場の名前を入れてください',
  billing_required: '本契約は請求番号を入れてください（無償は「なし」）',
  approval_required: '本契約は承認した人を入れてください',
  reason_required: '機器の変更・取り消しは理由を入れてください',
  prev_required: '置き換える元のライセンスがありません（新規か評価を選んでください）',
  replace_kind_required: '有効なライセンスが既にあります。延長・増設・機器の変更・取り消し・評価から本契約のどれかを選んでください',
  older_license: 'いま有効なものより前に発行したキーです（拠点も受け付けません）。新しく署名したキーを貼ってください',
  same_license: 'いま有効なものと同じキーです',
  tenant_required: '操作中テナントを選んでください',
  edge_not_found: '拠点が見つかりません',
  replace_not_found: '置き換える元のライセンスが見つかりません',
  // 画面での発行（/api/admin/licenses/issue）
  signing_not_configured: 'クラウドに署名の鍵が設定されていないため、画面では発行できません（当社の発行ツールで作って貼ってください）',
  signing_key_mismatch: 'クラウドの署名の鍵が、拠点に埋め込んだ公開鍵と対になっていません。発行を止めました',
  bad_mac: 'MAC アドレスの形が違います（例 78:55:36:02:3f:10）',
  expires_required: '有効期限を決めてください（支払いを選ぶか、期限の日付を入れるか、無期限にする）',
  expires_in_past: '有効期限が過去になっています',
  id_conflict: '同じ秒に別の発行がありました。もう一度押してください',
  sign_failed: '署名したキーを読み直せませんでした（発行していません）',
  active_license_exists: 'この拠点には有効なライセンスが既にあります',
}
