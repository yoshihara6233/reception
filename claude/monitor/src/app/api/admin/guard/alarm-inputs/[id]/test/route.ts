/**
 * POST /api/admin/guard/alarm-inputs/{id}/test — 試しに発報する。テナントの管理者と運営（操作中テナント）だけ。
 *
 * 施設の G・VMS へ指示（guard_test_alarm）を出す。G・VMS は、本物の発報と同じ道で知らせてくる
 * （発報の瞬間の 1 枚 → 前後の静止画）ので、入力の設定から管制の席までを通して確かめられる。
 * 届いた記録には「試験」の印が付く。現場の G・VMS のイベントの一覧・通知・連動は動かない。
 *
 * 指示を出すだけで、届くのは待たない（管制の席か、発報の映像の記録で確かめる。10 秒ほど）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardAdmin } from '@/lib/guard/admin'
import { enqueueEdgeCommand, QUEUE_PRIORITY } from '@/lib/edge/command-queue'
import { pickPrimaryEdge } from '@/lib/edge/primary-edge'
import { hasCapability } from '@/lib/edge/capabilities'
import { extendPollFast } from '@/lib/edge/poll-interval'
import { rateLimitAllows } from '@/lib/rate-limit'

export const dynamic = 'force-dynamic'
/** 試しの発報の指示の待ちの期限（秒）。 */
const TEST_TTL_SEC = 60

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  if (!g.options.alarm) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) return invalidInput(req, { error: 'invalid_id' }, g.userId)

  const { data } = await g.svc.from('guard_alarm_inputs').select('id, store_id, name, enabled').eq('id', id).eq('tenant_id', g.tenantId).maybeSingle()
  const input = data as { id: string; store_id: string; name: string; enabled: boolean } | null
  if (!input) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  // 止めている入力は G・VMS へ配っていないので、試せない
  if (!input.enabled) return NextResponse.json({ error: 'input_disabled' }, { status: 409 })

  const { data: store } = await g.svc.from('stores').select('opt_guard_alarm').eq('id', input.store_id).eq('tenant_id', g.tenantId).maybeSingle()
  if ((store as { opt_guard_alarm?: boolean } | null)?.opt_guard_alarm !== true) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })

  const { data: edges } = await g.svc.from('edge_devices').select('id, last_seen_at, agent_version, capabilities').eq('store_id', input.store_id)
  const able = ((edges ?? []) as Array<{ id: string; last_seen_at: string | null; agent_version: string | null; capabilities: string[] | null }>)
    .filter((e) => hasCapability(e, 'guard_alarm'))
  const edge = pickPrimaryEdge(able)
  if (!edge?.id) return NextResponse.json({ error: 'not_supported' }, { status: 409 })
  // 押し続けて、管制の席を試しの発報で埋めない（1 つの入力につき 60 秒に 3 回）
  if (!(await rateLimitAllows(g.svc, `guard-test-alarm:${input.id}`, 3, 60))) {
    return NextResponse.json({ error: 'too_many_requests' }, { status: 429, headers: { 'retry-after': '60' } })
  }
  const sent = await enqueueEdgeCommand(g.svc, edge.id, 'guard_test_alarm', { input_id: input.id }, { priority: QUEUE_PRIORITY.alarm, ttlSec: TEST_TTL_SEC })
  if ('error' in sent) return NextResponse.json({ error: 'command_failed' }, { status: 500 })
  await extendPollFast(g.svc, edge.id)
  await recordAudit(g.svc, { actorUserId: g.userId, action: 'guard.alarm_input.test', targetType: 'guard_alarm_input', targetId: input.id, storeId: input.store_id, changes: { name: input.name } })
  return NextResponse.json({ ok: true }, { status: 202 })
}
