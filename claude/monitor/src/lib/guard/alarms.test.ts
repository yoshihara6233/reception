import { describe, expect, it } from 'vitest'
import { framePath, shotAllowed, validSourceKey, MAX_FRAMES_PER_VIEW } from './alarms'
import { checkInput, type AlarmInputRow, type InputFieldsT, type SiteCamera } from './alarm-inputs'

describe('validSourceKey（入力の識別の形）', () => {
  it('外部の警報は、空白の無い印字できる字', () => {
    expect(validSourceKey('external', 'zone-3')).toBe(true)
    expect(validSourceKey('external', 'zone 3')).toBe(false)
    expect(validSourceKey('external', '')).toBe(false)
    expect(validSourceKey('external', 'あ')).toBe(false)
  })
  it('接点入力は正の整数', () => {
    expect(validSourceKey('contact', '7')).toBe(true)
    expect(validSourceKey('contact', '0')).toBe(false)
    expect(validSourceKey('contact', '07')).toBe(false)
    expect(validSourceKey('contact', 'abc')).toBe(false)
  })
  it('カメラは <番号>/<種類> で、種類は決まったものだけ', () => {
    expect(validSourceKey('camera', '12/intrusion_detected')).toBe(true)
    expect(validSourceKey('camera', '12/camera_offline')).toBe(false)
    expect(validSourceKey('camera', 'x/intrusion_detected')).toBe(false)
    expect(validSourceKey('camera', '12')).toBe(false)
  })
})

describe('shotAllowed（受けてよい静止画）', () => {
  const view = { camera_ids: ['c1', 'c2'], pre_sec: 5, post_sec: 10, interval_ms: 2000 }
  it('設定のカメラ・前後の秒数・間隔に合うものだけ', () => {
    expect(shotAllowed(view, { camera_id: 'c1', offset_ms: 0 })).toBe(true)
    expect(shotAllowed(view, { camera_id: 'c2', offset_ms: -4000 })).toBe(true)
    expect(shotAllowed(view, { camera_id: 'c1', offset_ms: 10000 })).toBe(true)
    expect(shotAllowed(view, { camera_id: 'c3', offset_ms: 0 })).toBe(false)      // 設定に無いカメラ
    expect(shotAllowed(view, { camera_id: 'c1', offset_ms: -6000 })).toBe(false)  // 前の秒数の外
    expect(shotAllowed(view, { camera_id: 'c1', offset_ms: 12000 })).toBe(false)  // 後の秒数の外
    expect(shotAllowed(view, { camera_id: 'c1', offset_ms: 1000 })).toBe(false)   // 間隔に合わない
    expect(shotAllowed(view, { camera_id: 'c1', offset_ms: 0.5 })).toBe(false)
  })
  it('上限は 4 台 ×（前 30 + 0 秒 + 後 60）= 364 枚', () => {
    expect(4 * (30 + 1 + 60)).toBe(MAX_FRAMES_PER_VIEW)
  })
})

describe('framePath（置き場のキー）', () => {
  it('テナントを頭に置き、同じ宛先は同じキーになる', () => {
    expect(framePath('t', 'v', 'c', -5000)).toBe('t/v/c/-5000.jpg')
    expect(framePath('t', 'v', 'c', 0)).toBe(framePath('t', 'v', 'c', 0))
  })
})

describe('checkInput（保存の前の検査）', () => {
  const cams: SiteCamera[] = Array.from({ length: 20 }, (_, i) => ({ id: `cam-${i + 1}`, name: `C${i + 1}`, channel: i + 1 }))
  const base: InputFieldsT = {
    name: '通用口', source: 'contact', source_key: '3', kind: 'intrusion', camera_ids: ['cam-1'], ptz: {},
    pre_sec: 5, post_sec: 10, interval_ms: 1000, enabled: true,
  }
  const row = (over: Partial<AlarmInputRow>): AlarmInputRow => ({
    id: 'x', store_id: 's', name: 'n', source: 'contact', source_key: '9', kind: 'intrusion',
    camera_ids: ['cam-2'], pre_sec: 0, post_sec: 0, interval_ms: 1000, enabled: true, ...over,
  })
  it('通る形', () => {
    expect(checkInput(base, cams, [])).toBeNull()
    expect(checkInput({ ...base, source: 'camera', source_key: '5/intrusion_detected' }, cams, [])).toBeNull()
  })
  it('この施設に無いカメラは断る', () => {
    expect(checkInput({ ...base, camera_ids: ['other'] }, cams, [])).toBe('unknown_camera')
    expect(checkInput({ ...base, source: 'camera', source_key: '99/intrusion_detected' }, cams, [])).toBe('unknown_camera')
  })
  it('同じ入力の二重の登録は断る', () => {
    expect(checkInput(base, cams, [row({ source_key: '3' })])).toBe('source_taken')
    expect(checkInput(base, cams, [row({ source: 'external', source_key: '3' })])).toBeNull()
  })
  it('対象のカメラは、有効な入力を合わせて 16 台まで', () => {
    const others = [0, 1, 2, 3].map((n) => row({ id: `o${n}`, source_key: String(20 + n), camera_ids: [1, 2, 3, 4].map((k) => `cam-${n * 4 + k}`) }))
    expect(checkInput({ ...base, camera_ids: ['cam-1'] }, cams, others)).toBeNull()                 // 16 台の中のカメラ
    expect(checkInput({ ...base, camera_ids: ['cam-17'] }, cams, others)).toBe('too_many_cameras')  // 17 台目
    expect(checkInput({ ...base, camera_ids: ['cam-17'], enabled: false }, cams, others)).toBeNull() // 止めている入力は数えない
    expect(checkInput({ ...base, camera_ids: ['cam-17'] }, cams, others.map((o, i) => (i === 0 ? { ...o, enabled: false } : o)))).toBeNull()
  })
  it('入力は 64 件まで', () => {
    const many = Array.from({ length: 64 }, (_, i) => row({ id: `m${i}`, source_key: String(100 + i), enabled: false }))
    expect(checkInput(base, cams, many)).toBe('too_many_inputs')
  })
})
