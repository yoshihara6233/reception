import { beforeEach, describe, expect, it } from 'vitest'
import {
  STREAM_VIEW_WINDOW_MS, noteStreamViewed, resetStreamViewedThrottle, streamViewedValue,
} from './stream-viewed'

const NOW = Date.parse('2026-12-10T08:00:00Z')

function fakeSvc() {
  const writes: unknown[] = []
  const svc = {
    from: (t: string) => {
      expect(t).toBe('edge_devices')
      return { update: (v: unknown) => ({ eq: async () => { writes.push(v); return { error: null } } }) }
    },
  }
  return { svc: svc as never, writes }
}

beforeEach(() => resetStreamViewedThrottle())

describe('noteStreamViewed（接続仕様 §16.5）', () => {
  it('期限を今 + 90 秒にし、30 秒以内の同じ拠点は書かない', async () => {
    const { svc, writes } = fakeSvc()
    await noteStreamViewed(svc, 'e1', NOW)
    await noteStreamViewed(svc, 'e1', NOW + 2_000)
    await noteStreamViewed(svc, 'e1', NOW + 29_999)
    expect(writes).toEqual([{ stream_viewed_until: new Date(NOW + STREAM_VIEW_WINDOW_MS).toISOString() }])
    await noteStreamViewed(svc, 'e1', NOW + 30_000)
    expect(writes).toHaveLength(2)
  })
  it('拠点ごとに数える', async () => {
    const { svc, writes } = fakeSvc()
    await noteStreamViewed(svc, 'e1', NOW)
    await noteStreamViewed(svc, 'e2', NOW)
    expect(writes).toHaveLength(2)
  })
  it('失敗しても投げない（画像の配信を止めない）', async () => {
    const svc = { from: () => ({ update: () => ({ eq: async () => { throw new Error('down') } }) }) }
    await expect(noteStreamViewed(svc as never, 'e1', NOW)).resolves.toBeUndefined()
  })
})

describe('streamViewedValue', () => {
  it('期限が先なら 1・過去や無しは 0', () => {
    expect(streamViewedValue(new Date(NOW + 1).toISOString(), NOW)).toBe('1')
    expect(streamViewedValue(new Date(NOW - 1).toISOString(), NOW)).toBe('0')
    expect(streamViewedValue(null, NOW)).toBe('0')
    expect(streamViewedValue('x', NOW)).toBe('0')
  })
})
