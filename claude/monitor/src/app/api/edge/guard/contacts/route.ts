/**
 * PUT /api/edge/guard/contacts — 施設の G・VMS の接点入力の一覧（接続仕様 §17.2）。
 *
 *   { contact_inputs: [{ id, name, enabled }] } → 204
 *
 * G・VMS が、変わったときだけ届ける。届いたものへ丸ごと置き換える（消えた接点は消す）。
 * クラウドの画面で、発報の入力に接点を選ぶとき、番号を手で打たずに一覧から選べるようにするためのもの。
 * 403 = この施設で「発報の映像」が開いていない（G・VMS は、次の周期でまた試す）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidInput } from '@/lib/api/invalid-input'
import { createSupabaseService } from '@/lib/supabase/server'
import { authenticateEdge } from '@/lib/edge/device-auth'
import { guardAlarmSite } from '@/lib/guard/alarms'

export const dynamic = 'force-dynamic'
/** 1 つの拠点が届けられる接点の数の上限。 */
const MAX_CONTACTS = 500

const Body = z.object({
  contact_inputs: z.array(z.object({
    id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    name: z.string().max(200),
    enabled: z.boolean(),
  })).max(MAX_CONTACTS),
})

export async function PUT(req: NextRequest) {
  const edge = await authenticateEdge(req)
  if (!edge) return NextResponse.json({ error: 'invalid device token' }, { status: 401 })
  const parsed = Body.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' })
  const svc = createSupabaseService()
  const site = await guardAlarmSite(svc, edge.store_id)
  if (!site) return NextResponse.json({ error: 'guard_option_off' }, { status: 403 })

  // 同じ番号が 2 度入っていたら、後のほうを採る
  const byNo = new Map(parsed.data.contact_inputs.map((c) => [c.id, c]))
  const now = new Date().toISOString()
  const rows = [...byNo.values()].map((c) => ({
    edge_id: edge.id, contact_no: c.id, tenant_id: site.tenantId, store_id: site.storeId,
    name: c.name.trim().slice(0, 100), enabled: c.enabled, updated_at: now,
  }))
  if (rows.length > 0) {
    const { error } = await svc.from('guard_site_contacts').upsert(rows, { onConflict: 'edge_id,contact_no' })
    if (error) return NextResponse.json({ error: 'db_error' }, { status: 500 })
  }
  // 届いた一覧に無い接点（G・VMS で消したもの）を消す。先に入れてから消すので、途中で失敗しても一覧が空にならない
  let del = svc.from('guard_site_contacts').delete().eq('edge_id', edge.id)
  if (rows.length > 0) del = del.not('contact_no', 'in', `(${rows.map((r) => r.contact_no).join(',')})`)
  const { error: dErr } = await del
  if (dErr) return NextResponse.json({ error: 'db_error' }, { status: 500 })
  return new NextResponse(null, { status: 204 })
}
