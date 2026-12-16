/**
 * POST /api/guard/station/enroll — 席の端末で登録コードを入れ、その端末に席の鍵を置く。
 *
 * サインインなしで叩ける入口（席はサインインする利用者ではない）。守りは次の 3 つ。
 *   - コードは 10 字（31 種の字）・15 分・1 回かぎり。DB にはハッシュだけ
 *   - 回数: 接続元ごとに 10 回 / 15 分
 *   - 警備システムのオプションが閉じているテナントの席には鍵を置かない
 * 通ると、席の鍵を HttpOnly の Cookie に置き、コードは消す。応答に鍵は載せない。
 */
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createSupabaseService } from '@/lib/supabase/server'
import { clientIp, rateLimitAllows } from '@/lib/rate-limit'
import { logSecurityEvent } from '@/lib/security/events'
import { getGuardOptions, guardEnabled } from '@/lib/guard/options'
import { newStationKey, normalizeEnrollCode, sha256Hex, stationCookieName, stationCookieOptions, ENROLL_CODE_LEN } from '@/lib/guard/station'

export const dynamic = 'force-dynamic'

const Body = z.object({ code: z.string().min(ENROLL_CODE_LEN).max(40) })

export async function POST(req: NextRequest) {
  const svc = createSupabaseService()
  const ip = clientIp(req)
  if (!(await rateLimitAllows(svc, `guard-enroll:ip:${ip ?? 'unknown'}`, 10, 900))) {
    return NextResponse.json({ error: 'rate_limited' }, { status: 429 })
  }
  const parsed = Body.safeParse(await req.json().catch(() => null))
  const code = parsed.success ? normalizeEnrollCode(parsed.data.code) : ''
  const fail = () => {
    logSecurityEvent({ kind: 'guard.enroll_failed', ip, path: '/api/guard/station/enroll', status: 400 })
    // 誤り・期限切れ・使用済みを区別して返さない
    return NextResponse.json({ error: 'invalid_code' }, { status: 400 })
  }
  if (code.length !== ENROLL_CODE_LEN) return fail()

  const { data } = await svc
    .from('guard_stations')
    .select('id, tenant_id, name, enroll_expires_at')
    .eq('enroll_code_hash', sha256Hex(code))
    .maybeSingle()
  const st = data as { id: string; tenant_id: string; name: string; enroll_expires_at: string | null } | null
  if (!st || !st.enroll_expires_at || new Date(st.enroll_expires_at).getTime() <= Date.now()) return fail()
  if (!guardEnabled(await getGuardOptions(svc, st.tenant_id))) return fail()

  const { cookieValue, hash } = newStationKey(st.id)
  // コードが残っている行だけを書き換える（同じコードを 2 台で同時に入れても、鍵を持つのは 1 台）
  const { data: done } = await svc
    .from('guard_stations')
    .update({
      key_hash: hash, enroll_code_hash: null, enroll_expires_at: null,
      enrolled_at: new Date().toISOString(), armed_at: null,
      user_agent: (req.headers.get('user-agent') ?? '').slice(0, 200),
    })
    .eq('id', st.id)
    .eq('enroll_code_hash', sha256Hex(code))
    .select('id')
  if (!done || done.length === 0) return fail()

  const res = NextResponse.json({ ok: true, station: { name: st.name } })
  res.cookies.set(stationCookieName(), cookieValue, stationCookieOptions())
  return res
}
