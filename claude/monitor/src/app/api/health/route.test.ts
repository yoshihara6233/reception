import { beforeEach, describe, expect, it, vi } from 'vitest'

/** 外からの死活監視の口。DB に届けば 200、届かなければ 503。失敗の理由は返さない。 */
const h = vi.hoisted(() => ({ error: null as { message: string } | null, throws: false }))
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseService: () => {
    if (h.throws) throw new Error('missing env SECRET-ish')
    const b = {
      select() { return b },
      limit() { return Promise.resolve({ data: [], error: h.error }) },
    }
    return { from: () => b }
  },
}))

import { GET } from './route'

beforeEach(() => { h.error = null; h.throws = false })

describe('GET /api/health', () => {
  it('DB に届けば 200 ok', async () => {
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, db: 'ok' })
    expect(res.headers.get('cache-control')).toContain('no-store')
  })
  it('DB の失敗は 503 で、理由を返さない', async () => {
    h.error = { message: 'relation "x" does not exist / password=...' }
    const res = await GET()
    expect(res.status).toBe(503)
    const body = await res.json()
    expect(body).toEqual({ ok: false, db: 'down' })
    expect(JSON.stringify(body)).not.toContain('password')
  })
  it('接続の準備で落ちても 503', async () => {
    h.throws = true
    const res = await GET()
    expect(res.status).toBe(503)
  })
})
