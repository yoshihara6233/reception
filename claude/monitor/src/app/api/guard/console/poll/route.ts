/**
 * GET /api/guard/console/poll — 管制の画面の定期の問い合わせ（2 秒ごと）。
 *
 * 管制の画面へは、サーバから押し出さずに、画面が 2 秒ごとに取りに来る（基本設計 01-2）。
 * ブラウザに Supabase の接続を持たせない決まりを守るためで、席の数は少ないので成り立つ。
 * この受け口は軽く保つこと: 返すのは、席の状態・効いている警備員・開いている発報と確認待ちの巡回の見出し（それぞれ 20 件まで）と件数だけ。
 * 映像や一覧の中身は、別の受け口（社員番号が要る）へ取りに行く。
 *
 * 席からの合図も兼ねる（last_seen_at を 20 秒に 1 回だけ進める）。警備員の最後に操作した時刻は
 * 進めない — 画面を開いているだけで社員番号の効き目が続かないように。
 */
import { NextRequest, NextResponse } from 'next/server'
import { requireGuardStation } from '@/lib/guard/request'
import { currentOperator } from '@/lib/guard/operator'
import { openAlarms } from '@/lib/guard/console-alarms'
import { openPatrols } from '@/lib/guard/patrol-views'

export const dynamic = 'force-dynamic'

/** 合図を DB に書く間隔（秒）。 */
const SEEN_WRITE_SEC = 20

export async function GET(req: NextRequest) {
  const g = await requireGuardStation(req)
  if (!g.ok) return g.res
  const now = new Date()
  const last = g.station.lastSeenAt ? new Date(g.station.lastSeenAt).getTime() : 0
  if (now.getTime() - last > SEEN_WRITE_SEC * 1000) {
    await g.svc.from('guard_stations').update({ last_seen_at: now.toISOString() }).eq('id', g.station.id)
  }
  const operator = await currentOperator(g.svc, g.station, { touch: false, now })
  // 開いている発報の見出し（施設・入力・時刻）。映像の中身は、社員番号を入れてから別の受け口で取る
  const alarms = g.station.options.alarm ? await openAlarms(g.svc, g.station) : { unchecked: 0, checking: 0, open: [] }
  const patrols = g.station.options.patrol ? await openPatrols(g.svc, g.station) : { waiting: 0, checking: 0, open: [] }
  return NextResponse.json({
    t: now.toISOString(),
    armed: g.station.armedAt !== null,
    operator: operator ? { name: operator.name, employee_no: operator.employeeNo } : null,
    alarms,
    // 確認待ち・確認中の巡回の見出し（施設・時刻・枚数）。静止画の中身は、社員番号を入れてから別の受け口で取る
    patrols,
  }, { headers: { 'cache-control': 'no-store' } })
}
