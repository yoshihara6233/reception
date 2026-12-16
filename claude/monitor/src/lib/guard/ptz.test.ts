import { describe, expect, it } from 'vitest'
import { normalizePtz, ptzAllowed, PtzField, readPtz } from './ptz'

const C1 = '11111111-1111-4111-8111-111111111111'
const C2 = '22222222-2222-4222-8222-222222222222'

describe('席が回してよいプリセット', () => {
  it('設定に載せたプリセットだけ回せる。載せていないカメラ・プリセットは回せない', () => {
    const ptz = { [C1]: { presets: ['1', '2'], home: '1' } }
    expect(ptzAllowed(ptz, C1, '2')).toBe(true)
    expect(ptzAllowed(ptz, C1, '9')).toBe(false)
    expect(ptzAllowed(ptz, C2, '1')).toBe(false)
    expect(ptzAllowed({}, C1, '1')).toBe(false)
  })
  it('戻す先は、回してよいプリセットに載せていなければ、席からは回せない', () => {
    expect(ptzAllowed({ [C1]: { presets: ['2'], home: '1' } }, C1, '1')).toBe(false)
  })
  it('保存の形: 重なりを除き、何も無いカメラは載せない', () => {
    expect(normalizePtz({ [C1]: { presets: ['1', '1', '2'], home: null }, [C2]: { presets: [], home: null } }, [C1, C2]))
      .toEqual({ [C1]: { presets: ['1', '2'], home: null } })
    expect(normalizePtz({ [C1]: { presets: [], home: '3' } }, [C1])).toEqual({ [C1]: { presets: [], home: '3' } })
  })
  it('映像を出さないカメラのぶんが入っていたら受けない', () => {
    expect(normalizePtz({ [C2]: { presets: ['1'], home: null } }, [C1])).toBeNull()
  })
  it('形の検査: 1 台 8 つまで・空の名前は受けない・カメラは uuid', () => {
    expect(PtzField.safeParse({ [C1]: { presets: Array.from({ length: 9 }, (_, i) => String(i + 1)), home: null } }).success).toBe(false)
    expect(PtzField.safeParse({ [C1]: { presets: [''], home: null } }).success).toBe(false)
    expect(PtzField.safeParse({ cam: { presets: ['1'], home: null } }).success).toBe(false)
    expect(PtzField.safeParse({ [C1]: { presets: ['1'], home: '1' } }).success).toBe(true)
  })
  it('DB の値が形に合わなければ、回せるカメラなしとして読む', () => {
    expect(readPtz(null)).toEqual({})
    expect(readPtz('x')).toEqual({})
    expect(readPtz({ [C1]: { presets: 'all' } })).toEqual({})
    expect(readPtz({ [C1]: { presets: ['1'], home: null } })).toEqual({ [C1]: { presets: ['1'], home: null } })
  })
})
