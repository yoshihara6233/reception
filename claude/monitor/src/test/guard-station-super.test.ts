import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

/**
 * 当社の例外の閲覧（実装計画 5-3）の抜け道を塞いだことの見張り。
 *
 * 運営（super_admin）が自分で管制の席を作れると、席の鍵で管制の画面へ入り、警備会社の承認なしで
 * 静止画や映像を見られてしまう。席の登録コードを出す 2 つの入口（新しい席・出し直し）は、
 * 運営を断ること。直すときに、この行を消さないこと。
 */
const SRC = fileURLToPath(new URL('..', import.meta.url))
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8')

describe('席の登録コードは、運営には出させない', () => {
  it('新しい席（POST /api/admin/guard/stations）', () => {
    const post = read('app/api/admin/guard/stations/route.ts').split('export async function POST')[1] ?? ''
    expect(post).toMatch(/if \(g\.isSuper\) return NextResponse\.json\(\{ error: 'tenant_admin_only' \}, \{ status: 403 \}\)/)
    // 行を作る前に断っていること
    expect(post.indexOf('g.isSuper')).toBeLessThan(post.indexOf('.insert('))
  })
  it('登録コードの出し直し（PATCH action=reissue）', () => {
    const patch = read('app/api/admin/guard/stations/[id]/route.ts').split('export async function PATCH')[1] ?? ''
    expect(patch).toMatch(/b\.action === 'reissue' && g\.isSuper\) return NextResponse\.json\(\{ error: 'tenant_admin_only' \}, \{ status: 403 \}\)/)
    expect(patch.indexOf("'reissue' && g.isSuper")).toBeLessThan(patch.indexOf('newEnrollCode('))
  })
})
