import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// GET /api/edge/commands/next が返事に次の問い合わせまでの間を載せる（接続仕様 §16・D-2-25）。

const h = vi.hoisted(() => ({
  row: { pending_command: null, poll_fast_until: null } as Record<string, unknown>,
  video: { command: null as unknown, active: false },
  queued: null as unknown,
  runs: [] as unknown[],
  missingColumn: false,
  selects: [] as string[],
}))

vi.mock('@/lib/edge/device-auth', () => ({
  authenticateEdge: async () => ({ id: 'edge-1', store_id: 'store-1' }),
}))
vi.mock('@/lib/video/dispatch', () => ({
  pollVideoCommand: async () => h.video,
}))
vi.mock('@/lib/edge/command-queue', () => ({
  claimNextQueued: async () => h.queued,
}))
vi.mock('@/lib/supabase/server', () => {
  const chain: Record<string, unknown> = {}
  let cols = ''
  chain.select = (c: string) => { cols = c; h.selects.push(c); return chain }
  chain.eq = () => chain
  chain.single = async () =>
    h.missingColumn && cols.includes('poll_fast_until')
      ? { data: null, error: { code: '42703', message: 'column does not exist' } }
      : { data: h.row, error: null }
  chain.insert = async (row: unknown) => { h.runs.push(row); return { error: null } }
  chain.update = () => chain
  chain.then = undefined
  return { createSupabaseService: () => ({ from: () => chain }) }
})

import { GET } from './route'

const get = () => GET(new NextRequest('http://localhost/api/edge/commands/next', { headers: { authorization: 'Bearer t' } }))
const soon = () => new Date(Date.now() + 60_000).toISOString()

beforeEach(() => {
  h.row = { pending_command: null, poll_fast_until: null }
  h.video = { command: null, active: false }
  h.queued = null
  h.runs = []
  h.missingColumn = false
  h.selects = []
})

describe('X-GVMS-Poll-Interval', () => {
  it('普段は 204 に 10000', async () => {
    const res = await get()
    expect(res.status).toBe(204)
    expect(res.headers.get('x-gvms-poll-interval')).toBe('10000')
  })
  it('急ぎの期限の内は 1000', async () => {
    h.row.poll_fast_until = soon()
    expect((await get()).headers.get('x-gvms-poll-interval')).toBe('1000')
  })
  it('遠隔視聴中は 1000', async () => {
    h.video = { command: null, active: true }
    expect((await get()).headers.get('x-gvms-poll-interval')).toBe('1000')
  })
  it('遠隔視聴の指示を渡すときは 1000', async () => {
    h.video = { command: { action: 'refresh_video', request_id: 'r1', session_id: 's1' }, active: true }
    const res = await get()
    expect(res.status).toBe(200)
    expect(res.headers.get('x-gvms-poll-interval')).toBe('1000')
  })
  it('保留の指示を渡すときは 1000', async () => {
    h.row.pending_command = { action: 'start_live', request_id: 'r2', camera_id: 'c' }
    const res = await get()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ action: 'start_live' })
    expect(res.headers.get('x-gvms-poll-interval')).toBe('1000')
  })
  it('列の migration より先に配備されても、指示は取れて普段の 10000 を返す', async () => {
    h.missingColumn = true
    h.row = { pending_command: { action: 'start_live', request_id: 'r3', camera_id: 'c' } }
    const res = await get()
    expect(res.status).toBe(200)
    expect(h.selects).toEqual(['pending_command, poll_fast_until, stream_viewed_until', 'pending_command'])
    expect(res.headers.get('x-gvms-stream-viewed')).toBeNull() // 列が無ければ見られているかは付けない (G・VMS は止めない)
    h.row = { pending_command: null }
    expect((await get()).headers.get('x-gvms-poll-interval')).toBe('10000')
  })
  it('グリッドが見られている期限の内は X-GVMS-Stream-Viewed: 1・過ぎたら 0', async () => {
    h.row = { pending_command: null, poll_fast_until: null, stream_viewed_until: soon() }
    expect((await get()).headers.get('x-gvms-stream-viewed')).toBe('1')
    h.row = { pending_command: null, poll_fast_until: null, stream_viewed_until: new Date(Date.now() - 1000).toISOString() }
    expect((await get()).headers.get('x-gvms-stream-viewed')).toBe('0')
    h.row = { pending_command: null, poll_fast_until: null, stream_viewed_until: null }
    expect((await get()).headers.get('x-gvms-stream-viewed')).toBe('0')
  })
})

// 指示の列（接続仕様 §17.5）。渡す順は 1 枠 → 列 → 遠隔視聴
describe('指示の列', () => {
  const queued = { action: 'guard_refresh_config', request_id: '11111111-1111-4111-8111-111111111111' }
  it('枠が空で列に待ちがあれば、それを渡して受領を記録し、次は 1000', async () => {
    h.queued = queued
    const res = await get()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(queued)
    expect(res.headers.get('x-gvms-poll-interval')).toBe('1000')
    expect(h.runs).toEqual([{ request_id: queued.request_id, edge_id: 'edge-1', action: 'guard_refresh_config' }])
  })
  it('1 枠の指示が先。列の指示は次の問い合わせに回る', async () => {
    h.row.pending_command = { action: 'start_live', request_id: 'r9', camera_id: 'c' }
    h.queued = queued
    expect(await (await get()).json()).toMatchObject({ action: 'start_live' })
  })
  it('列の指示は遠隔視聴の指示より先', async () => {
    h.queued = queued
    h.video = { command: { action: 'refresh_video', request_id: 'r1', session_id: 's1' }, active: true }
    expect(await (await get()).json()).toEqual(queued)
  })
  it('列が空なら今までどおり遠隔視聴 → 204', async () => {
    expect((await get()).status).toBe(204)
  })
})
