/**
 * POST /api/edges/[id]/attention — 拠点の画面が開いている合図（G・VMS-Cloud 接続仕様 §16.1・WBS D-2-25）。
 *
 * 拠点の詳細・ライブ・録画の再生など、急ぐ指示を出せる画面が開いている間、30 秒ごとに呼ばれる
 * （タブが見えていて 5 分以内に操作があるときだけ・usePollAttention）。拠点の急ぎの期限を
 * 「今 + 90 秒」へ延ばし、G・VMS の指示の問い合わせを 10 秒ごとから 1 秒ごとへ切り替える。
 * 押してから映るまでを今までと同じ速さに保つため。
 *
 * 守り: その拠点の映像を見られる人だけ（requireEdgeViewAccess）。書くのは期限の列だけで、
 * 本文は読まない。
 */
import { NextResponse } from 'next/server'
import { requireEdgeViewAccess } from '@/lib/edge/view-access'
import { createSupabaseService } from '@/lib/supabase/server'
import { extendPollFast } from '@/lib/edge/poll-interval'

export const dynamic = 'force-dynamic'

export async function POST(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id: edgeId } = await ctx.params
  const access = await requireEdgeViewAccess(edgeId)
  if (!access.ok) {
    return NextResponse.json({ error: access.status === 401 ? 'unauthorized' : 'forbidden' }, { status: access.status })
  }
  await extendPollFast(createSupabaseService(), edgeId)
  return new NextResponse(null, { status: 204 })
}
