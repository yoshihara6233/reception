/**
 * 警備システムの警備員（一覧・登録）。テナントの管理者と運営（操作中テナント）だけ。
 * 警備員はサインインする利用者を持たず、氏名と社員番号だけを登録する（暗証番号なし）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { dbErrorCode } from '@/lib/api/db-error'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardAdmin } from '@/lib/guard/admin'
import { EMPLOYEE_NO_RE } from '@/lib/guard/operator'

export const dynamic = 'force-dynamic'

const COLS = 'id, employee_no, name, active, disabled_at, created_at'
const MAX_OPERATORS = 2000

export async function GET() {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  const { data, error } = await g.svc.from('guard_operators').select(COLS).eq('tenant_id', g.tenantId).order('employee_no')
  if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/guard/operators') }, { status: 500 })
  return NextResponse.json({ operators: data ?? [] })
}

const Body = z.object({
  employee_no: z.string().trim().regex(EMPLOYEE_NO_RE),
  name: z.string().trim().min(1).max(40),
})

export async function POST(req: NextRequest) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' }, g.userId)
  const { count } = await g.svc.from('guard_operators').select('id', { count: 'exact', head: true }).eq('tenant_id', g.tenantId)
  if ((count ?? 0) >= MAX_OPERATORS) return NextResponse.json({ error: 'too_many_operators' }, { status: 409 })
  const { data, error } = await g.svc
    .from('guard_operators')
    .insert({ tenant_id: g.tenantId, employee_no: parsed.data.employee_no, name: parsed.data.name })
    .select(COLS)
    .single()
  if (error?.code === '23505') return NextResponse.json({ error: 'employee_no_taken' }, { status: 409 })
  if (error || !data) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/guard/operators') }, { status: 500 })
  await recordAudit(g.svc, { actorUserId: g.userId, action: 'guard.operator.create', targetType: 'guard_operator', targetId: (data as { id: string }).id, storeId: null, changes: { employee_no: parsed.data.employee_no } })
  return NextResponse.json({ operator: data }, { status: 201 })
}
