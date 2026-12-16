/**
 * 試験用: 警備の映像の列 (opt_guard_*・max_guard_*) がまだ無い DB の真似。
 *
 * 20261216130000_guard_options.sql より先にアプリが配備されたときの動きを確かめるために、
 * 偽の Supabase (fake-supabase) の入口を包み、新しい列に触る問い合わせだけ PostgREST と
 * 同じ誤りにする (読み取りは 42703・書き込みは PGRST204)。ほかはそのまま通す。
 */
type AnyClient = { from: (table: string) => unknown } & Record<string, unknown>
type Q = Record<string, (...a: unknown[]) => unknown>

const GUARD = /(opt|max)_guard_/

function dead(code: string) {
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'neq', 'in', 'is', 'order', 'limit', 'single', 'maybeSingle']) q[m] = () => q
  q.then = (ok: (v: unknown) => unknown) =>
    Promise.resolve({ data: null, error: { code, message: 'column does not exist' }, count: null }).then(ok)
  return q
}

/** `on()` が真の間だけ、新しい列に触る問い合わせを誤りにする。 */
export function withMissingGuardColumns<T extends AnyClient>(client: T, on: () => boolean = () => true): T {
  return {
    ...client,
    from: (table: string) => {
      const q = client.from(table) as Q
      if (!on()) return q
      const hasGuardKey = (p: unknown) =>
        (Array.isArray(p) ? p : [p]).some((r) => Object.keys((r ?? {}) as object).some((k) => GUARD.test(k)))
      return {
        select: (cols?: string, o?: unknown) => (GUARD.test(cols ?? '') ? dead('42703') : q.select(cols, o)),
        insert: (p: unknown) => (hasGuardKey(p) ? dead('PGRST204') : q.insert(p)),
        update: (p: unknown) => (hasGuardKey(p) ? dead('PGRST204') : q.update(p)),
        upsert: (p: unknown, o?: unknown) => (hasGuardKey(p) ? dead('PGRST204') : q.upsert(p, o)),
        delete: () => q.delete(),
      }
    },
  }
}
