/**
 * Supabase Auth のエラーの見分け (2026-12-11)。route.ts からは関数を export できないので、ここに置く。
 */

/** Supabase Auth の「そのメールはもう使われている」(code email_exists / 422 / 原文) を見分ける。 */
export function isEmailExists(err: { code?: string; status?: number; message?: string } | null | undefined): boolean {
  if (!err) return false
  if (err.code === 'email_exists' || err.code === 'user_already_exists') return true
  return /already (been )?registered|already exists/i.test(err.message ?? '')
}

