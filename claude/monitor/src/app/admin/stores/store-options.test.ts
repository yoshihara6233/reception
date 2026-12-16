import { describe, expect, it } from 'vitest'
import { STORE_OPTION_ROWS, visibleStoreOptionRows, storeOptionPayload, type StoreOptionsAvail, type StoreOptionState } from './store-options'

/**
 * 店舗の画面のオプションの行。警備の映像の 2 つ (発報の映像・遠隔の巡回) は、
 * テナントが契約しているときだけ出す・送る。契約していないテナントの店舗の画面と
 * 送る中身は、この 2 つを足す前と同じ。
 */
const a = (contracted: boolean) => ({ contracted, limit: null, onCount: 0 })
const avail = (guardAlarm: boolean, guardPatrol: boolean): StoreOptionsAvail => ({
  patrol: a(true), alarm: a(false), baggage: a(false),
  guard_alarm: a(guardAlarm), guard_patrol: a(guardPatrol),
})
const state: StoreOptionState = {
  opt_patrol: true, opt_alarm: false, opt_baggage: false, opt_guard_alarm: true, opt_guard_patrol: true,
}

describe('店舗のオプションの行', () => {
  it('表示名', () => {
    const label = (k: string) => STORE_OPTION_ROWS.find((r) => r.key === k)?.label
    expect(label('opt_guard_alarm')).toBe('発報の映像（警備システム）')
    expect(label('opt_guard_patrol')).toBe('遠隔の巡回（警備システム）')
  })
  it('契約していないテナントでは、今ある 3 つだけを今の順と文字で出す (未契約でも出す)', () => {
    expect(visibleStoreOptionRows(avail(false, false)).map((r) => [r.key, r.label])).toEqual([
      ['opt_patrol', '巡回（AI警備 / /security）'],
      ['opt_alarm', '発報（アラーム / /alarms）'],
      ['opt_baggage', '手荷物検査（/baggage）'],
    ])
  })
  it('契約しているものだけ足す', () => {
    expect(visibleStoreOptionRows(avail(true, false)).map((r) => r.key)).toEqual(['opt_patrol', 'opt_alarm', 'opt_baggage', 'opt_guard_alarm'])
    expect(visibleStoreOptionRows(avail(true, true)).map((r) => r.key)).toEqual(['opt_patrol', 'opt_alarm', 'opt_baggage', 'opt_guard_alarm', 'opt_guard_patrol'])
  })
  it('利用可否に新しい 2 つが無い (古い形) ときも出さない', () => {
    const { patrol, alarm, baggage } = avail(true, true)
    expect(visibleStoreOptionRows({ patrol, alarm, baggage }).map((r) => r.key)).toEqual(['opt_patrol', 'opt_alarm', 'opt_baggage'])
  })
  it('送る中身: 契約していないテナントでは今ある 3 つだけ (新しい列の名前を送らない)', () => {
    expect(storeOptionPayload(state, avail(false, false))).toEqual({ opt_patrol: true, opt_alarm: false, opt_baggage: false })
    expect(Object.keys(storeOptionPayload(state, avail(false, false)))).toEqual(['opt_patrol', 'opt_alarm', 'opt_baggage'])
  })
  it('送る中身: 契約しているものだけ足す', () => {
    expect(storeOptionPayload(state, avail(false, true))).toEqual({ opt_patrol: true, opt_alarm: false, opt_baggage: false, opt_guard_patrol: true })
  })
})
