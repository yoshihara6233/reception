/**
 * 警備システムの発報の入力（一覧・登録）。テナントの管理者と運営（操作中テナント）だけ。
 *
 * どの入力（外部の警報・接点入力・カメラ本体のアラーム）を、どのカメラの映像を出すきっかけにするかを決める。
 * 保存すると、その施設の G・VMS へ配られる（接続仕様 §17.2）。
 * 「発報の映像」のオプションが、テナントと施設の両方で開いているときだけ使える。
 */
import { NextRequest, NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { dbErrorCode } from '@/lib/api/db-error'
import { recordAudit } from '@/lib/admin/audit'
import { requireGuardAdmin } from '@/lib/guard/admin'
import { normalizePtz } from '@/lib/guard/ptz'
import { checkInput, InputFields, INPUT_COLS, notifyGuardConfigChanged, siteCameras, siteContacts, type AlarmInputRow } from '@/lib/guard/alarm-inputs'

export const dynamic = 'force-dynamic'
const PATH = '/api/admin/guard/alarm-inputs'

/** 発報の映像が開いている施設（このテナントのもの）。 */
async function alarmStores(svc: SupabaseClient, tenantId: string) {
  const { data } = await svc.from('stores').select('id, name').eq('tenant_id', tenantId).eq('opt_guard_alarm', true).order('name')
  return (data ?? []) as Array<{ id: string; name: string }>
}

export async function GET(req: NextRequest) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  if (!g.options.alarm) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const stores = await alarmStores(g.svc, g.tenantId)
  const storeId = req.nextUrl.searchParams.get('store_id')
  if (!storeId) return NextResponse.json({ stores })
  if (!stores.some((s) => s.id === storeId)) return NextResponse.json({ error: 'not_found' }, { status: 404 })
  const [{ data, error }, site, contacts] = await Promise.all([
    g.svc.from('guard_alarm_inputs').select(INPUT_COLS).eq('store_id', storeId).eq('tenant_id', g.tenantId).order('created_at'),
    siteCameras(g.svc, storeId),
    siteContacts(g.svc, storeId),
  ])
  if (error) return NextResponse.json({ error: dbErrorCode(error, PATH) }, { status: 500 })
  return NextResponse.json({ stores, inputs: data ?? [], cameras: site.cameras, contacts })
}

const Body = InputFields.extend({ store_id: z.string().uuid() })

export async function POST(req: NextRequest) {
  const g = await requireGuardAdmin()
  if (!g.ok) return g.res
  if (!g.options.alarm) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' }, g.userId)
  const { store_id, ...fields } = parsed.data
  if (!(await alarmStores(g.svc, g.tenantId)).some((s) => s.id === store_id)) return NextResponse.json({ error: 'not_found' }, { status: 404 })

  const [site, { data: existing }] = await Promise.all([
    siteCameras(g.svc, store_id),
    g.svc.from('guard_alarm_inputs').select(INPUT_COLS).eq('store_id', store_id),
  ])
  const why = checkInput(fields, site.cameras, (existing ?? []) as unknown as AlarmInputRow[])
  if (why) return NextResponse.json({ error: why }, { status: why === 'source_taken' || why.startsWith('too_many') ? 409 : 400 })

  const { data, error } = await g.svc.from('guard_alarm_inputs')
    .insert({ tenant_id: g.tenantId, store_id, ...fields, ptz: normalizePtz(fields.ptz, fields.camera_ids) ?? {} })
    .select(INPUT_COLS).single()
  if (error?.code === '23505') return NextResponse.json({ error: 'source_taken' }, { status: 409 })
  if (error || !data) return NextResponse.json({ error: dbErrorCode(error, PATH) }, { status: 500 })
  await notifyGuardConfigChanged(g.svc, site.edgeIds)
  await recordAudit(g.svc, {
    actorUserId: g.userId, action: 'guard.alarm_input.create', targetType: 'guard_alarm_input',
    targetId: (data as unknown as { id: string }).id, storeId: store_id,
    changes: { name: fields.name, source: fields.source, source_key: fields.source_key, cameras: fields.camera_ids.length },
  })
  return NextResponse.json({ input: data }, { status: 201 })
}
