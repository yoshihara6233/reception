import { describe, expect, it } from 'vitest'
import { makeFakeDb } from '@/test/fake-db'
import { authenticateStation, newEnrollCode, newStationKey, normalizeEnrollCode, sha256Hex, stationCoversStore, ENROLL_CODE_LEN } from './station'

const T = '11111111-1111-4111-8111-111111111111'
const S = '22222222-2222-4222-8222-222222222222'

function db(over: { tenant?: Record<string, unknown>; station?: Record<string, unknown>; settings?: Record<string, unknown> | null } = {}) {
  const key = newStationKey(S)
  const f = makeFakeDb({
    tenants: [{ id: T, status: 'active', opt_guard_alarm: true, opt_guard_patrol: false, ...over.tenant }],
    guard_stations: [{ id: S, tenant_id: T, name: '席 1', store_ids: null, key_hash: key.hash, ...over.station }],
    guard_settings: over.settings === null ? [] : [{ tenant_id: T, operator_idle_min: 15, station_ip_allow: [], ...over.settings }],
  })
  return { ...f, cookie: key.cookieValue }
}

describe('登録コードと席の鍵', () => {
  it('コードは読み違えにくい 10 字で、入力のゆれをそろえて照合できる', () => {
    const { code, hash } = newEnrollCode()
    expect(code).toMatch(new RegExp(`^[A-HJKMNP-Z2-9]{${ENROLL_CODE_LEN}}$`))
    expect(sha256Hex(normalizeEnrollCode(` ${code.slice(0, 5).toLowerCase()}-${code.slice(5)} `))).toBe(hash)
  })
  it('鍵は毎回ちがい、Cookie の値は「席の ID.鍵」', () => {
    const a = newStationKey(S), b = newStationKey(S)
    expect(a.cookieValue.startsWith(S + '.')).toBe(true)
    expect(a.hash).not.toBe(b.hash)
    expect(sha256Hex(a.cookieValue.slice(S.length + 1))).toBe(a.hash)
  })
})

describe('authenticateStation', () => {
  it('正しい鍵なら席を返す（設定の時間と受け持ちも）', async () => {
    const d = db({ station: { store_ids: ['a'] } })
    const r = await authenticateStation(d.svc, d.cookie, '203.0.113.1')
    expect(r).toMatchObject({ ok: true, station: { id: S, tenantId: T, name: '席 1', storeIds: ['a'], operatorIdleMin: 15, options: { alarm: true, patrol: false } } })
  })
  it('設定の行が無ければ既定（10 分・絞らない）', async () => {
    const d = db({ settings: null })
    const r = await authenticateStation(d.svc, d.cookie, null)
    expect(r).toMatchObject({ ok: true, station: { operatorIdleMin: 10 } })
  })
  it('Cookie が無い・形が悪い・鍵がちがう・止めた席は通さない', async () => {
    const d = db()
    expect(await authenticateStation(d.svc, undefined, null)).toEqual({ ok: false, reason: 'no_key' })
    expect(await authenticateStation(d.svc, 'x.y', null)).toEqual({ ok: false, reason: 'bad_key' })
    expect(await authenticateStation(d.svc, newStationKey(S).cookieValue, null)).toEqual({ ok: false, reason: 'bad_key' })
    d.tables.guard_stations[0].key_hash = null
    expect(await authenticateStation(d.svc, d.cookie, null)).toEqual({ ok: false, reason: 'bad_key' })
  })
  it('オプションが両方とも閉じている・テナントが停止している・列が無いときは通さない', async () => {
    for (const tenant of [{ opt_guard_alarm: false }, { status: 'suspended' }, { opt_guard_alarm: undefined, opt_guard_patrol: undefined }]) {
      const d = db({ tenant })
      expect(await authenticateStation(d.svc, d.cookie, null)).toEqual({ ok: false, reason: 'option_off' })
    }
  })
  it('接続元を絞っているとき、外からは通さない', async () => {
    const d = db({ settings: { station_ip_allow: ['203.0.113.0/28'] } })
    expect((await authenticateStation(d.svc, d.cookie, '203.0.113.5')).ok).toBe(true)
    expect(await authenticateStation(d.svc, d.cookie, '198.51.100.1')).toEqual({ ok: false, reason: 'ip_not_allowed' })
    expect(await authenticateStation(d.svc, d.cookie, null)).toEqual({ ok: false, reason: 'ip_not_allowed' })
  })
  it('受け持ちの施設', () => {
    const base = { id: S, tenantId: T, name: 'x', options: { alarm: true, patrol: true }, operatorIdleMin: 10, armedAt: null, lastSeenAt: null }
    expect(stationCoversStore({ ...base, storeIds: null }, 'a')).toBe(true)
    expect(stationCoversStore({ ...base, storeIds: ['a'] }, 'a')).toBe(true)
    expect(stationCoversStore({ ...base, storeIds: ['a'] }, 'b')).toBe(false)
  })
})
