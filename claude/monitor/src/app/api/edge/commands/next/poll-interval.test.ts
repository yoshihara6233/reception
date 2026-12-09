import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// GET /api/edge/commands/next が返事に次の問い合わせまでの間を載せる（接続仕様 §16・D-2-25）。

const h = vi.hoisted(() => ({
  row: { pending_command: null, poll_fast_until: null } as Record<string, unknown>,
  video: { command: null as unknown, active: false },
  missingColumn: false,
  selects: [] as string[],
}))

vi.mock('@/lib/edge/device-auth', () => ({
  authenticateEdge: async () => ({ id: 'edge-1', store_id: 'store-1' }),
}))
vi.mock('@/lib/video/dispatch', () => ({
  pollVideoCommand: async () => h.video,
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
  chain.insert = async () => ({ error: null })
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
