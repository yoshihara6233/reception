/**
 * 試験用の、メモリの上の小さな模擬 DB（PostgREST の鎖のうち、よく使う分だけをまねる）。
 * 警備システムの部品（lib/guard）の試験で、複数の表にまたがる動きを確かめるために使う。
 * 本物の制約・RLS はまねない（それは schema-meta と authz の試験の役目）。
 */
import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'

type Row = Record<string, unknown>
type Cond = (r: Row) => boolean

export interface FakeDb {
  svc: SupabaseClient
  tables: Record<string, Row[]>
  /** 表 → 埋め込み（select の `rel(...)`）の解決。例: { guard_operator_sessions: { guard_operators: 'operator_id' } } */
  rels: Record<string, Record<string, string>>
}

export function makeFakeDb(seed: Record<string, Row[]> = {}, rels: FakeDb['rels'] = {}): FakeDb {
  const tables: Record<string, Row[]> = {}
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }))
  const from = (name: string) => {
    const rows = (tables[name] ??= [])
    const conds: Cond[] = []
    let mode: 'select' | 'update' | 'delete' | 'insert' = 'select'
    let patch: Row = {}
    let inserted: Row[] = []
    let head = false
    let wantCount = false
    let orderBy: string[] = []
    let lim = Infinity
    const embed = (r: Row): Row => {
      const out = { ...r }
      for (const [rel, fk] of Object.entries(rels[name] ?? {})) {
        out[rel] = (tables[rel] ?? []).find((x) => x.id === r[fk]) ?? null
      }
      return out
    }
    const run = (): { data: unknown; error: null; count?: number } => {
      if (mode === 'insert') return { data: inserted.map(embed), error: null }
      const hit = rows.filter((r) => conds.every((c) => c(r)))
      if (mode === 'update') { hit.forEach((r) => Object.assign(r, patch)); return { data: hit.map(embed), error: null } }
      if (mode === 'delete') {
        for (const r of hit) rows.splice(rows.indexOf(r), 1)
        return { data: hit, error: null }
      }
      const sorted = [...hit].sort((a, b) => {
        for (const k of orderBy) { if ((a[k] as string) < (b[k] as string)) return -1; if ((a[k] as string) > (b[k] as string)) return 1 }
        return 0
      }).slice(0, lim)
      return { data: head ? null : sorted.map(embed), error: null, ...(wantCount ? { count: hit.length } : {}) }
    }
    const one = (strict: boolean) => async () => {
      const r = run()
      const arr = (r.data as Row[] | null) ?? []
      if (arr.length === 0) return { data: null, error: strict ? { code: 'PGRST116', message: 'no rows' } : null }
      return { data: arr[0], error: null }
    }
    const chain: Record<string, unknown> = {
      select: (_cols?: string, o?: { count?: string; head?: boolean }) => { head = !!o?.head; wantCount = !!o?.count; return chain },
      insert: (r: Row | Row[]) => {
        mode = 'insert'
        inserted = (Array.isArray(r) ? r : [r]).map((x) => ({ id: randomUUID(), ...x }))
        rows.push(...inserted)
        return chain
      },
      upsert: (r: Row, o?: { onConflict?: string }) => {
        mode = 'insert'
        const key = o?.onConflict ?? 'id'
        const cur = rows.find((x) => x[key] === r[key])
        if (cur) { Object.assign(cur, r); inserted = [cur] } else { const n = { ...r }; rows.push(n); inserted = [n] }
        return chain
      },
      update: (p: Row) => { mode = 'update'; patch = p; return chain },
      delete: () => { mode = 'delete'; return chain },
      eq: (c: string, v: unknown) => { conds.push((r) => r[c] === v); return chain },
      neq: (c: string, v: unknown) => { conds.push((r) => r[c] !== v); return chain },
      is: (c: string, v: unknown) => { conds.push((r) => (r[c] ?? null) === v); return chain },
      in: (c: string, v: unknown[]) => { conds.push((r) => v.includes(r[c])); return chain },
      gt: (c: string, v: string) => { conds.push((r) => (r[c] as string) > v); return chain },
      lt: (c: string, v: string) => { conds.push((r) => (r[c] as string) < v); return chain },
      lte: (c: string, v: string) => { conds.push((r) => (r[c] as string) <= v); return chain },
      order: (c: string) => { orderBy.push(c); return chain },
      limit: (n: number) => { lim = n; return chain },
      maybeSingle: one(false),
      single: one(true),
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(run()).then(res, rej),
    }
    return chain
  }
  const svc = { from, rpc: async () => ({ data: true, error: null }) } as unknown as SupabaseClient
  return { svc, tables, rels }
}
