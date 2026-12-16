/**
 * 店舗別オプションの行の定義と、画面に出す行・送る中身の決まり（副作用なし）。
 * 画面（StoreOptionsFieldset・店舗の新規/編集フォーム）から使う。
 *
 * 警備の映像の 2 つ（発報の映像・遠隔の巡回・接続仕様 §17.1）は、**テナントが契約している
 * ときだけ**行を出し、値を送る。契約していないテナントの店舗の画面と送る中身は、
 * この 2 つを足す前とまったく同じにする（未契約の行を「テナント未契約」と出すこともしない）。
 */
export interface OptAvail {
  contracted: boolean
  limit:      number | null
  onCount:    number
}
export interface StoreOptionsAvail {
  patrol:  OptAvail
  alarm:   OptAvail
  baggage: OptAvail
  guard_alarm:  OptAvail
  guard_patrol: OptAvail
}
export interface StoreOptionState {
  opt_patrol:  boolean
  opt_alarm:   boolean
  opt_baggage: boolean
  opt_guard_alarm:  boolean
  opt_guard_patrol: boolean
}

export interface StoreOptionRow {
  key: keyof StoreOptionState
  avail: keyof StoreOptionsAvail
  label: string
  /** true の行は、テナントが契約しているときだけ出す・送る */
  contractedOnly?: boolean
}

export const STORE_OPTION_ROWS: StoreOptionRow[] = [
  { key: 'opt_patrol',  avail: 'patrol',  label: '巡回（AI警備 / /security）' },
  { key: 'opt_alarm',   avail: 'alarm',   label: '発報（アラーム / /alarms）' },
  { key: 'opt_baggage', avail: 'baggage', label: '手荷物検査（/baggage）' },
  { key: 'opt_guard_alarm',  avail: 'guard_alarm',  label: '発報の映像（警備システム）', contractedOnly: true },
  { key: 'opt_guard_patrol', avail: 'guard_patrol', label: '遠隔の巡回（警備システム）', contractedOnly: true },
]

/** 画面に出す行。契約のときだけ出す行は、契約が無ければ（値が欠けていても）出さない。 */
export function visibleStoreOptionRows(avail: Partial<StoreOptionsAvail>): StoreOptionRow[] {
  return STORE_OPTION_ROWS.filter((r) => !r.contractedOnly || avail[r.avail]?.contracted === true)
}

/** 受け口へ送る opt_* の中身。画面に出していない行の値は送らない。 */
export function storeOptionPayload(
  value: StoreOptionState,
  avail: Partial<StoreOptionsAvail>,
): Partial<StoreOptionState> {
  const out: Partial<StoreOptionState> = {}
  for (const r of visibleStoreOptionRows(avail)) out[r.key] = value[r.key]
  return out
}
