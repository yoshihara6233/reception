/**
 * 席の受け口の入口（G・VMS の WBS D-2-28）。
 *
 * 席の受け口は必ずここを通す。Cookie の席の鍵・テナントのオプション・接続元を確かめ、
 * 映像や所見を扱う受け口では、社員番号が効いていることも確かめる（requireOperator）。
 * 受け口の棚卸し（src/test/api-guard-inventory.test.ts）は、この関数の名前で席の受け口を見分ける。
 */
import { NextResponse, type NextRequest } from 'next/server'
import { createSupabaseService } from '@/lib/supabase/server'
import { clientIp } from '@/lib/rate-limit'
import { logSecurityEventThrottled } from '@/lib/security/events'
import { authenticateStation, stationCookieName, STATION_COOKIE_BASE, type AuthedStation } from './station'
import { currentOperator, type ActiveOperator } from './operator'

type Svc = ReturnType<typeof createSupabaseService>
type Denied = { ok: false; res: NextResponse }

/** 席の鍵を確かめる。だめなら、そのまま返せる応答を持たせる（401・理由は 1 語）。 */
export async function requireGuardStation(req: NextRequest): Promise<{ ok: true; svc: Svc; station: AuthedStation } | Denied> {
  const svc = createSupabaseService()
  const cookie = req.cookies.get(stationCookieName())?.value ?? req.cookies.get(STATION_COOKIE_BASE)?.value
  const r = await authenticateStation(svc, cookie, clientIp(req))
  if (!r.ok) {
    if (r.reason !== 'no_key') {
      logSecurityEventThrottled({ kind: 'guard.station_denied', ip: clientIp(req), path: req.nextUrl.pathname, status: 401, detail: { reason: r.reason } })
    }
    return { ok: false, res: NextResponse.json({ error: 'station_' + r.reason }, { status: 401 }) }
  }
  return { ok: true, svc, station: r.station }
}

/**
 * 席の鍵に加えて、社員番号が効いていることを確かめる。映像・静止画・所見を扱う受け口はこちら。
 * 利用者の操作による呼び出しでは、最後に操作した時刻を進める（既定）。
 */
export async function requireGuardOperator(
  req: NextRequest,
  opts: { touch?: boolean } = {},
): Promise<{ ok: true; svc: Svc; station: AuthedStation; operator: ActiveOperator } | Denied> {
  const g = await requireGuardStation(req)
  if (!g.ok) return g
  // touch: false は、画面が自分で取り直す呼び出し（静止画の読み足し）用。開いているだけで効き目を延ばさない
  const operator = await currentOperator(g.svc, g.station, { touch: opts.touch ?? true })
  if (!operator) return { ok: false, res: NextResponse.json({ error: 'operator_required' }, { status: 403 }) }
  return { ok: true, svc: g.svc, station: g.station, operator }
}
