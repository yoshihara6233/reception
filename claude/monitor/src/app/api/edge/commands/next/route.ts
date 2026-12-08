/**
 * GET /api/edge/commands/next — HTTP 専用アップリンクの保留コマンド取得
 *
 * Phase 2a（NVMS/docs/UPLINK_SPEC.md §4.2）。従来エッジの realtime.ts が
 * Supabase 直読みでやっている「pending_command を読む → 受領を
 * edge_command_runs に残す → スロットをクリアする」を、サーバ側で
 * まとめて代行する。クライアントは「もらったら実行するだけ」。
 *
 * クリアは request_id 一致を条件にする（読み取りとクリアの間に管理画面が
 * 新しいコマンドを書いた場合、その新コマンドを消さない。次のポーリングで
 * 拾われる）。受領記録の失敗は実行を止めない — 従来エッジと同じ扱いで、
 * 記録は監視のためであって実行の前提条件ではない。
 *
 * 枠が空のときは遠隔視聴の指示（GVMS_CLOUD_SPEC §5）を video_sessions から組み立てて
 * 返す（lib/video/dispatch.ts）。30 秒ごとの合図を複数セッションぶん流しても既存の
 * 指示と枠を奪い合わず、署名付きの送り先も DB に置かずに済む。
 *
 * 返事（204 も 200 も）に次の問い合わせまでの間を見出し X-GVMS-Poll-Interval（ミリ秒）で付ける
 * （接続仕様 §16・D-2-25・lib/edge/poll-interval.ts）。急ぎの期限の内・遠隔視聴中・指示を渡したときは
 * 1 秒、ほかは 10 秒。見出しを読まない古い G・VMS は今までどおり 1 秒ごとに来る。
 */
import { NextRequest, NextResponse } from 'next/server'
import { createSupabaseService } from '@/lib/supabase/server'
import { authenticateEdge } from '@/lib/edge/device-auth'
import { pollVideoCommand } from '@/lib/video/dispatch'
import { POLL_FAST_MS, pollIntervalHeaders, pollIntervalMs } from '@/lib/edge/poll-interval'
import { dbErrorCode } from '@/lib/api/db-error'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const edge = await authenticateEdge(req)
  if (!edge) return NextResponse.json({ error: 'invalid device token' }, { status: 401 })

  const svc = createSupabaseService()
  let { data, error } = await svc
    .from('edge_devices')
    .select('pending_command, poll_fast_until')
    .eq('id', edge.id)
    .single<{ pending_command: unknown; poll_fast_until?: string | null }>()
  if (error?.code === '42703') {
    // 列 poll_fast_until の migration より先に配備された (§16)。全拠点が指示を取れなくならないよう、
    // 期限なし (普段 10 秒・視聴中と指示の受け渡しは 1 秒) で続ける
    ;({ data, error } = await svc
      .from('edge_devices')
      .select('pending_command')
      .eq('id', edge.id)
      .single<{ pending_command: unknown; poll_fast_until?: string | null }>())
  }
  if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/edge/commands/next') }, { status: 500 })

  const cmd = data?.pending_command as { action?: string; request_id?: string } | null
  if (!cmd || typeof cmd.request_id !== 'string' || typeof cmd.action !== 'string') {
    const { command: video, active } = await pollVideoCommand(svc, edge.id)
    const headers = pollIntervalHeaders(video ? POLL_FAST_MS : pollIntervalMs(data?.poll_fast_until, active))
    if (video) return NextResponse.json(video, { headers })
    return new NextResponse(null, { status: 204, headers })
  }

  await svc
    .from('edge_command_runs')
    .insert({ request_id: cmd.request_id, edge_id: edge.id, action: cmd.action })

  await svc
    .from('edge_devices')
    .update({ pending_command: null })
    .eq('id', edge.id)
    .eq('pending_command->>request_id', cmd.request_id)

  return NextResponse.json(cmd, { headers: pollIntervalHeaders(POLL_FAST_MS) })
}
