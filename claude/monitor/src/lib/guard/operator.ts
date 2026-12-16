/**
 * 警備員の社員番号と、その効き目（G・VMS の WBS D-2-28・基本設計 08・09）。
 *
 * 警備員はサインインしない。巡回や発報の確認を始めるときに社員番号を入れ、氏名を確かめてから
 * 効かせる（暗証番号は使わない・発注者の判断）。効き目は「1 つの席に 1 人」で、
 * 無操作の時間が過ぎたとき・巡回を終えたとき・交代のときに切れる。
 * だれが確認したかの記録（閲覧・所見）は、ここの効き目の行を根拠にする。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AuthedStation } from './station'

export const EMPLOYEE_NO_RE = /^[0-9A-Za-z-]{1,20}$/
/** 最後に操作した時刻を DB に書く間隔。問い合わせ（2 秒ごと）のたびには書かない。 */
export const ACTIVE_TOUCH_SEC = 30

export interface OperatorRef { id: string; name: string; employeeNo: string }
export interface ActiveOperator extends OperatorRef { sessionId: string; startedAt: string }
export type EndReason = 'done' | 'idle' | 'handover' | 'revoked'

/** 社員番号から警備員を引く（有効な人だけ）。席のテナントの中だけを見る。 */
export async function findOperator(svc: SupabaseClient, station: AuthedStation, employeeNo: string): Promise<OperatorRef | null> {
  const no = employeeNo.trim()
  if (!EMPLOYEE_NO_RE.test(no)) return null
  const { data } = await svc
    .from('guard_operators')
    .select('id, name, employee_no, active')
    .eq('tenant_id', station.tenantId)
    .eq('employee_no', no)
    .maybeSingle()
  const r = data as { id: string; name: string; employee_no: string; active: boolean } | null
  if (!r || !r.active) return null
  return { id: r.id, name: r.name, employeeNo: r.employee_no }
}

/** 効き目を終わらせる。もう終わっていれば何もしない。 */
export async function endOperatorSession(
  svc: SupabaseClient, station: AuthedStation, reason: EndReason, now: Date = new Date(),
): Promise<void> {
  await svc
    .from('guard_operator_sessions')
    .update({ ended_at: now.toISOString(), end_reason: reason })
    .eq('station_id', station.id)
    .is('ended_at', null)
}

/**
 * 社員番号を効かせる。前の人の効き目が残っていれば、先に「交代」で終わらせる。
 * 返り値の alsoActiveElsewhere は、同じ番号がほかの席でも効いているか（管理者への知らせに使う）。
 */
export async function startOperatorSession(
  svc: SupabaseClient, station: AuthedStation, operator: OperatorRef, now: Date = new Date(),
): Promise<{ ok: true; active: ActiveOperator; alsoActiveElsewhere: boolean } | { ok: false; error: string }> {
  await endOperatorSession(svc, station, 'handover', now)
  const nowIso = now.toISOString()
  const { data, error } = await svc
    .from('guard_operator_sessions')
    .insert({ tenant_id: station.tenantId, station_id: station.id, operator_id: operator.id, started_at: nowIso, last_active_at: nowIso })
    .select('id')
    .single()
  if (error || !data) return { ok: false, error: error?.code ?? 'db_error' }
  const { count } = await svc
    .from('guard_operator_sessions')
    .select('id', { count: 'exact', head: true })
    .eq('operator_id', operator.id)
    .is('ended_at', null)
    .neq('station_id', station.id)
  return {
    ok: true,
    active: { ...operator, sessionId: (data as { id: string }).id, startedAt: nowIso },
    alsoActiveElsewhere: (count ?? 0) > 0,
  }
}

/**
 * いま効いている警備員。無操作の時間が過ぎていれば、効き目を終わらせて null を返す。
 *
 * touch が true のとき（利用者の操作を伴う呼び出し）だけ、最後に操作した時刻を進める。
 * 画面の定期の問い合わせでは false にする — そうしないと、だれも操作していないのに効き目が続く。
 */
export async function currentOperator(
  svc: SupabaseClient, station: AuthedStation, opts: { touch: boolean; now?: Date },
): Promise<ActiveOperator | null> {
  const now = opts.now ?? new Date()
  const { data } = await svc
    .from('guard_operator_sessions')
    .select('id, started_at, last_active_at, guard_operators(id, name, employee_no, active)')
    .eq('station_id', station.id)
    .is('ended_at', null)
    .maybeSingle()
  const row = data as { id: string; started_at: string; last_active_at: string; guard_operators: unknown } | null
  if (!row) return null
  const rel = Array.isArray(row.guard_operators) ? row.guard_operators[0] : row.guard_operators
  const op = rel as { id: string; name: string; employee_no: string; active: boolean } | null
  // 警備員を止めたら、その場で効き目も切る
  if (!op || !op.active) { await endOperatorSession(svc, station, 'revoked', now); return null }
  const idleMs = now.getTime() - new Date(row.last_active_at).getTime()
  if (idleMs > station.operatorIdleMin * 60_000) { await endOperatorSession(svc, station, 'idle', now); return null }
  if (opts.touch && idleMs > ACTIVE_TOUCH_SEC * 1000) {
    await svc.from('guard_operator_sessions').update({ last_active_at: now.toISOString() }).eq('id', row.id).is('ended_at', null)
  }
  return { id: op.id, name: op.name, employeeNo: op.employee_no, sessionId: row.id, startedAt: row.started_at }
}
