import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  QUEUE_PRIORITY, QUEUE_TTL_MAX_SEC, claimNextQueued, enqueueEdgeCommand, finishQueued, isMissingQueueTable, pruneQueue,
} from './command-queue'

// 指示の列（接続仕様 §17.5）。表 edge_command_queue を、メモリの上の小さな模擬 DB で確かめる。

type Row = {
  id: string; edge_id: string; priority: number; action: string; command: Record<string, unknown>
  status: string; created_at: string; expires_at: string; sent_at?: string | null; done_at?: string | null; error?: string | null
}
type Cond = { op: 'eq' | 'gt' | 'lt' | 'lte'; col: keyof Row; val: unknown }

/** PostgREST の鎖のうち、この部品が使う分だけをまねる。 */
function fakeDb(opts: { missing?: boolean; loseRaceFor?: string[] } = {}) {
  const rows: Row[] = []
  let seq = 0
  const match = (r: Row, cs: Cond[]) => cs.every((c) => {
    const v = r[c.col] as string | number
    if (c.op === 'eq') return v === c.val
    if (c.op === 'gt') return v > (c.val as string)
    if (c.op === 'lt') return v < (c.val as string)
    return v <= (c.val as string)
  })
  const missingErr = { code: '42P01', message: 'relation does not exist' }
  const from = () => {
    const conds: Cond[] = []
    let mode: 'select' | 'update' | 'delete' = 'select'
    let patch: Partial<Row> = {}
    let orders: Array<keyof Row> = []
    let lim = Infinity
    const run = () => {
      if (opts.missing) return { data: null, error: missingErr }
      if (mode === 'select') {
        const out = rows.filter((r) => match(r, conds))
          .sort((a, b) => { for (const k of orders) { if (a[k]! < b[k]!) return -1; if (a[k]! > b[k]!) return 1 } return 0 })
          .slice(0, lim)
        return { data: out.map((r) => ({ ...r })), error: null }
      }
      if (mode === 'update') {
        const hit = rows.filter((r) => match(r, conds))
        const idCond = conds.find((c) => c.col === 'id')
        // 競り負け: ほかの問い合わせが先に取ったことにする
        if (idCond && opts.loseRaceFor?.includes(idCond.val as string) && patch.status === 'sent') {
          rows.find((r) => r.id === idCond.val)!.status = 'sent'
          return { data: [], error: null }
        }
        hit.forEach((r) => Object.assign(r, patch))
        return { data: hit.map((r) => ({ id: r.id })), error: null }
      }
      for (let i = rows.length - 1; i >= 0; i--) if (match(rows[i], conds)) rows.splice(i, 1)
      return { data: null, error: null }
    }
    const chain: Record<string, unknown> = {
      insert: async (r: Partial<Row>) => {
        if (opts.missing) return { error: missingErr }
        rows.push({ status: 'queued', created_at: new Date(Date.UTC(2026, 11, 16, 0, 0, seq++)).toISOString(), ...r } as Row)
        return { error: null }
      },
      select: () => chain,
      update: (p: Partial<Row>) => { mode = 'update'; patch = p; return chain },
      delete: () => { mode = 'delete'; return chain },
      eq: (col: keyof Row, val: unknown) => { conds.push({ op: 'eq', col, val }); return chain },
      gt: (col: keyof Row, val: unknown) => { conds.push({ op: 'gt', col, val }); return chain },
      lt: (col: keyof Row, val: unknown) => { conds.push({ op: 'lt', col, val }); return chain },
      lte: (col: keyof Row, val: unknown) => { conds.push({ op: 'lte', col, val }); return chain },
      order: (col: keyof Row) => { orders.push(col); return chain },
      limit: (n: number) => { lim = n; return chain },
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
    }
    return chain
  }
  return { svc: { from } as unknown as SupabaseClient, rows }
}

const NOW = new Date('2026-12-16T00:10:00Z')
const E = 'edge-1'

describe('enqueueEdgeCommand', () => {
  it('request_id を決めて入れ、command の action・request_id をその値にそろえる', async () => {
    const { svc, rows } = fakeDb()
    const r = await enqueueEdgeCommand(svc, E, 'guard_ptz_preset', { camera_id: 'c1', preset: '2', request_id: 'x', action: 'y' },
      { priority: QUEUE_PRIORITY.alarm, ttlSec: 30, now: NOW })
    expect('requestId' in r).toBe(true)
    const id = (r as { requestId: string }).requestId
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id, edge_id: E, priority: 10, action: 'guard_ptz_preset',
      command: { camera_id: 'c1', preset: '2', action: 'guard_ptz_preset', request_id: id },
      expires_at: '2026-12-16T00:10:30.000Z' })
  })
  it('名前の形が悪い指示は入れない', async () => {
    const { svc, rows } = fakeDb()
    expect(await enqueueEdgeCommand(svc, E, 'Bad-Action')).toEqual({ error: 'invalid_action' })
    expect(rows).toHaveLength(0)
  })
  it('期限は上限（1 日）で頭打ち', async () => {
    const { svc, rows } = fakeDb()
    await enqueueEdgeCommand(svc, E, 'guard_refresh_config', {}, { ttlSec: QUEUE_TTL_MAX_SEC * 10, now: NOW })
    expect(rows[0].expires_at).toBe('2026-12-17T00:10:00.000Z')
  })
  it('DB の誤りは error で返す', async () => {
    const { svc } = fakeDb({ missing: true })
    expect(await enqueueEdgeCommand(svc, E, 'guard_refresh_config')).toEqual({ error: '42P01' })
  })
})

describe('claimNextQueued', () => {
  it('優先度の小さい順・同じなら古い順に 1 件ずつ渡し、渡した印を付ける', async () => {
    const { svc, rows } = fakeDb()
    await enqueueEdgeCommand(svc, E, 'guard_patrol_capture', { run_id: 'r' }, { priority: QUEUE_PRIORITY.patrol, now: NOW })
    await enqueueEdgeCommand(svc, E, 'guard_refresh_config', {}, { priority: QUEUE_PRIORITY.alarm, now: NOW })
    await enqueueEdgeCommand(svc, E, 'guard_ptz_preset', { preset: '1' }, { priority: QUEUE_PRIORITY.alarm, now: NOW })
    const got = [await claimNextQueued(svc, E, NOW), await claimNextQueued(svc, E, NOW), await claimNextQueued(svc, E, NOW), await claimNextQueued(svc, E, NOW)]
    expect(got.map((g) => g?.action ?? null)).toEqual(['guard_refresh_config', 'guard_ptz_preset', 'guard_patrol_capture', null])
    expect(got[0]).toEqual({ action: 'guard_refresh_config', request_id: rows[1].id })
    expect(rows.every((r) => r.status === 'sent' && r.sent_at === NOW.toISOString())).toBe(true)
  })
  it('ほかの拠点の指示・期限を過ぎた指示は渡さない', async () => {
    const { svc, rows } = fakeDb()
    await enqueueEdgeCommand(svc, 'edge-2', 'guard_refresh_config', {}, { now: NOW })
    await enqueueEdgeCommand(svc, E, 'guard_refresh_config', {}, { ttlSec: 5, now: new Date(NOW.getTime() - 60_000) })
    expect(await claimNextQueued(svc, E, NOW)).toBeNull()
    expect(rows.map((r) => r.status)).toEqual(['queued', 'queued'])
  })
  it('同時の問い合わせに先を越されたら、その指示は渡さず次の候補へ進む', async () => {
    const { svc, rows } = fakeDb()
    await enqueueEdgeCommand(svc, E, 'guard_refresh_config', {}, { now: NOW })
    await enqueueEdgeCommand(svc, E, 'guard_ptz_preset', {}, { now: NOW })
    const racy = fakeDb({ loseRaceFor: [rows[0].id] })
    racy.rows.push(...rows)
    const got = await claimNextQueued(racy.svc, E, NOW)
    expect(got?.action).toBe('guard_ptz_preset')
  })
  it('command の中身が食い違っていても、表の列（action・id）で渡す', async () => {
    const { svc, rows } = fakeDb()
    await enqueueEdgeCommand(svc, E, 'guard_refresh_config', {}, { now: NOW })
    rows[0].command = { action: 'reboot', request_id: 'forged', extra: 1 }
    expect(await claimNextQueued(svc, E, NOW)).toEqual({ action: 'guard_refresh_config', request_id: rows[0].id, extra: 1 })
  })
  it('表が無い（migration より先に配備された）ときは null を返し、受け渡しを止めない', async () => {
    const { svc } = fakeDb({ missing: true })
    expect(await claimNextQueued(svc, E, NOW)).toBeNull()
    expect(isMissingQueueTable({ code: 'PGRST205' })).toBe(true)
    expect(isMissingQueueTable({ code: '42703' })).toBe(false)
  })
})

describe('finishQueued', () => {
  it('渡した指示の結果を写す。ほかの拠点・待ちのままの指示には触らない', async () => {
    const { svc, rows } = fakeDb()
    await enqueueEdgeCommand(svc, E, 'guard_ptz_preset', {}, { now: NOW })
    await enqueueEdgeCommand(svc, E, 'guard_refresh_config', {}, { now: NOW })
    const first = await claimNextQueued(svc, E, NOW)
    await finishQueued(svc, 'edge-2', first!.request_id, true, null, NOW)
    expect(rows[0].status).toBe('sent')
    await finishQueued(svc, E, first!.request_id, false, 'ptz_failed', NOW)
    expect(rows[0]).toMatchObject({ status: 'failed', error: 'ptz_failed', done_at: NOW.toISOString() })
    await finishQueued(svc, E, rows[1].id, true, null, NOW)
    expect(rows[1].status).toBe('queued')
  })
})

describe('pruneQueue', () => {
  it('期限を過ぎた待ちを expired にし、14 日より古い行を消す', async () => {
    const { svc, rows } = fakeDb()
    await enqueueEdgeCommand(svc, E, 'guard_refresh_config', {}, { ttlSec: 5, now: new Date(NOW.getTime() - 60_000) })
    await enqueueEdgeCommand(svc, E, 'guard_refresh_config', {}, { now: NOW })
    await enqueueEdgeCommand(svc, E, 'guard_refresh_config', {}, { now: NOW })
    rows[2].created_at = '2026-11-01T00:00:00.000Z'
    await pruneQueue(svc, 14, NOW)
    expect(rows.map((r) => r.status)).toEqual(['expired', 'queued'])
  })
})
