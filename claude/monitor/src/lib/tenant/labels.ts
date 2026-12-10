/**
 * テナントの状態の表示名 (2026-11-04・シナリオ試験の所見)。
 *
 * 一覧とフォームで同じ表を使う。運営管理の画面 (日本語だけ) で使うので、i18n には載せていない。
 * 知らない値はそのまま返す。
 *
 * 2026-12-11 (発注者の指摘): 料金プラン (starter など) と「トライアル」は、表示だけで
 * 機能・上限・請求のどれにも効いていなかった (料金はサーバごとの月額で、プランの区分が無い)。
 * 画面からプランの欄を外し、状態は「有効」と「停止」の 2 つにした。DB の列と CHECK 制約は
 * そのまま (本番の migration を伴わない)。古い行に残る trial は「有効」と表示し、次に
 * 保存したときに active になる。止める効き目があるのは suspended だけ
 * (middleware の suspendedBlock・lib/edge/device-auth.ts の storeTenantSuspended)。
 */
export const TENANT_STATUS_LABELS: Record<string, string> = {
  active:    '有効',
  trial:     '有効',
  suspended: '停止',
}

export function tenantStatusLabel(s: string): string {
  return TENANT_STATUS_LABELS[s] ?? s
}
