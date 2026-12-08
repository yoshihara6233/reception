import { describe, expect, it } from 'vitest'
import {
  POLL_FAST_MS, POLL_IDLE_MS, POLL_FAST_WINDOW_MS, POLL_INTERVAL_HEADER,
  extendPollFast, pollIntervalHeaders, pollIntervalMs,
} from './poll-interval'

const NOW = Date.parse('2026-12-08T12:00:00Z')

describe('pollIntervalMs（接続仕様 §16.1）', () => {
  it('期限が無ければ普段の 10 秒', () => {
    expect(pollIntervalMs(null, false, NOW)).toBe(POLL_IDLE_MS)
    expect(pollIntervalMs(undefined, false, NOW)).toBe(10_000)
  })
  it('期限が先なら 1 秒・過ぎたら 10 秒', () => {
    expect(pollIntervalMs('2026-12-08T12:00:30Z', false, NOW)).toBe(POLL_FAST_MS)
    expect(pollIntervalMs('2026-12-08T11:59:59Z', false, NOW)).toBe(POLL_IDLE_MS)
  })
  it('遠隔視聴中は期限に関係なく 1 秒', () => {
    expect(pollIntervalMs(null, true, NOW)).toBe(1_000)
  })
  it('読めない期限は普段扱い', () => {
    expect(pollIntervalMs('not-a-date', false, NOW)).toBe(POLL_IDLE_MS)
  })
  it('見出しはミリ秒の整数で、キャッシュさせない', () => {
    expect(pollIntervalHeaders(10_000)).toEqual({ [POLL_INTERVAL_HEADER]: '10000', 'Cache-Control': 'no-store' })
  })
})

describe('extendPollFast', () => {
  it('期限を今 + 90 秒にし、すでに先なら縮めない条件を付ける', async () => {
    const calls: { update?: unknown; eq?: unknown[]; or?: string } = {}
    const svc = {
      from: (table: string) => {
        expect(table).toBe('edge_devices')
        return {
          update: (v: unknown) => {
            calls.update = v
            return {
              eq: (...a: unknown[]) => {
                calls.eq = a
                return { or: async (f: string) => { calls.or = f; return { error: null } } }
              },
            }
          },
        }
      },
    }
    await extendPollFast(svc as never, 'edge-1', NOW)
    const until = new Date(NOW + POLL_FAST_WINDOW_MS).toISOString()
    expect(calls.update).toEqual({ poll_fast_until: until })
    expect(calls.eq).toEqual(['id', 'edge-1'])
    expect(calls.or).toBe(`poll_fast_until.is.null,poll_fast_until.lt.${until}`)
  })
  it('失敗しても投げない（指示そのものは次の問い合わせで届く）', async () => {
    const svc = { from: () => ({ update: () => ({ eq: () => ({ or: async () => ({ error: { message: 'x' } }) }) }) }) }
    await expect(extendPollFast(svc as never, 'edge-1', NOW)).resolves.toBeUndefined()
  })
})
