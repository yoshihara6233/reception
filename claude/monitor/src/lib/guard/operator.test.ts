import { describe, expect, it } from 'vitest'
import { makeFakeDb } from '@/test/fake-db'
import { currentOperator, endOperatorSession, findOperator, startOperatorSession } from './operator'
import type { AuthedStation } from './station'

const T = 't1'
const st = (id: string): AuthedStation => ({ id, tenantId: T, name: id, storeIds: null, options: { alarm: true, patrol: true }, operatorIdleMin: 10, armedAt: null, lastSeenAt: null })
const seed = () => makeFakeDb({
  guard_operators: [
    { id: 'o1', tenant_id: T, employee_no: '10482', name: '山田 太郎', active: true },
    { id: 'o2', tenant_id: T, employee_no: '10517', name: '鈴木 花子', active: true },
    { id: 'o3', tenant_id: T, employee_no: '10233', name: '田中 一郎', active: false },
    { id: 'o9', tenant_id: 'other', employee_no: '99999', name: '別の会社', active: true },
  ],
  guard_operator_sessions: [],
}, { guard_operator_sessions: { guard_operators: 'operator_id' } })
const at = (min: number) => new Date(Date.UTC(2026, 11, 16, 13, min, 0))

describe('findOperator', () => {
  it('席のテナントの、有効な警備員だけを引く', async () => {
    const d = seed()
    expect(await findOperator(d.svc, st('s1'), ' 10482 ')).toEqual({ id: 'o1', name: '山田 太郎', employeeNo: '10482' })
    expect(await findOperator(d.svc, st('s1'), '10233')).toBeNull() // 止めてある
    expect(await findOperator(d.svc, st('s1'), '99999')).toBeNull() // ほかのテナント
    expect(await findOperator(d.svc, st('s1'), "1' or 1=1")).toBeNull()
  })
})

describe('社員番号の効き目', () => {
  it('効かせると、定期の問い合わせでも名前が返る。前の人は「交代」で終わる', async () => {
    const d = seed()
    const o1 = (await findOperator(d.svc, st('s1'), '10482'))!
    const o2 = (await findOperator(d.svc, st('s1'), '10517'))!
    const r1 = await startOperatorSession(d.svc, st('s1'), o1, at(0))
    expect(r1).toMatchObject({ ok: true, alsoActiveElsewhere: false, active: { name: '山田 太郎' } })
    expect((await currentOperator(d.svc, st('s1'), { touch: false, now: at(1) }))?.name).toBe('山田 太郎')
    await startOperatorSession(d.svc, st('s1'), o2, at(2))
    expect((await currentOperator(d.svc, st('s1'), { touch: false, now: at(3) }))?.name).toBe('鈴木 花子')
    const rows = d.tables.guard_operator_sessions
    expect(rows.map((r) => r.end_reason ?? null)).toEqual(['handover', null])
    expect(rows.filter((r) => r.station_id === 's1' && !r.ended_at)).toHaveLength(1)
  })
  it('無操作の時間（10 分）を過ぎると切れる。定期の問い合わせは時間を延ばさない', async () => {
    const d = seed()
    const o1 = (await findOperator(d.svc, st('s1'), '10482'))!
    await startOperatorSession(d.svc, st('s1'), o1, at(0))
    for (const m of [3, 6, 9]) expect(await currentOperator(d.svc, st('s1'), { touch: false, now: at(m) })).not.toBeNull()
    expect(await currentOperator(d.svc, st('s1'), { touch: false, now: at(11) })).toBeNull()
    expect(d.tables.guard_operator_sessions[0].end_reason).toBe('idle')
  })
  it('操作を伴う呼び出しは時間を延ばす', async () => {
    const d = seed()
    const o1 = (await findOperator(d.svc, st('s1'), '10482'))!
    await startOperatorSession(d.svc, st('s1'), o1, at(0))
    expect(await currentOperator(d.svc, st('s1'), { touch: true, now: at(8) })).not.toBeNull()
    expect(await currentOperator(d.svc, st('s1'), { touch: false, now: at(15) })).not.toBeNull()
    expect(await currentOperator(d.svc, st('s1'), { touch: false, now: at(19) })).toBeNull()
  })
  it('警備員を止めると、その場で効き目が切れる', async () => {
    const d = seed()
    const o1 = (await findOperator(d.svc, st('s1'), '10482'))!
    await startOperatorSession(d.svc, st('s1'), o1, at(0))
    d.tables.guard_operators[0].active = false
    expect(await currentOperator(d.svc, st('s1'), { touch: false, now: at(1) })).toBeNull()
    expect(d.tables.guard_operator_sessions[0].end_reason).toBe('revoked')
  })
  it('同じ番号がほかの席でも効いていれば知らせる（どちらも続く）', async () => {
    const d = seed()
    const o1 = (await findOperator(d.svc, st('s1'), '10482'))!
    await startOperatorSession(d.svc, st('s1'), o1, at(0))
    const r = await startOperatorSession(d.svc, st('s2'), o1, at(1))
    expect(r).toMatchObject({ ok: true, alsoActiveElsewhere: true })
    expect((await currentOperator(d.svc, st('s1'), { touch: false, now: at(2) }))?.name).toBe('山田 太郎')
  })
  it('終わらせた後は効いていない。もう一度終わらせても何も起きない', async () => {
    const d = seed()
    const o1 = (await findOperator(d.svc, st('s1'), '10482'))!
    await startOperatorSession(d.svc, st('s1'), o1, at(0))
    await endOperatorSession(d.svc, st('s1'), 'done', at(5))
    await endOperatorSession(d.svc, st('s1'), 'handover', at(6))
    expect(await currentOperator(d.svc, st('s1'), { touch: false, now: at(6) })).toBeNull()
    expect(d.tables.guard_operator_sessions[0]).toMatchObject({ end_reason: 'done', ended_at: at(5).toISOString() })
  })
})
