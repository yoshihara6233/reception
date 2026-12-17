import { readdirSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * API ルートの認可ガード棚卸し。
 *
 * middleware は `/api/**` を認証ゲートしない。89 本のルートがそれぞれ自前で
 * ガードを書いており、認証方式は 11 種類に分かれている。チョークポイントが
 * 無いので、**新しいルートを 1 本足すたびにガードを書き忘れる機会が 1 回増える**。
 *
 * このテストは「どのルートがどの方式で守られているか」を表として固定し、
 * ずれたら CI を落とす。守るべきものは 3 つ。
 *   1. 新しいルートを表に載せずに追加できない（＝必ずガードを申告させる）
 *   2. 既存ルートのガードが弱くなったら気づく（admin → session-only 等）
 *   3. 無認証(PUBLIC)は許可リストに明記した 3 本だけ
 *
 * 表の更新は「実装を変えたから表も直す」順で行うこと。**表に合わせて実装を
 * 緩めない**。ガードを増やす方向（session-only → admin 等）の変更は歓迎。
 */

type Guard =
  | 'super-admin'     // ②運営管理。requireSuperAdmin()
  | 'admin'           // ①管理。requireAdmin() = super_admin/tenant_admin/store_manager
  | 'tenant-admin-or-super' // テナント管理者以上。requireTenantAdminOrSuper()（CSV 一括投入）
  | 'tenant-admin'    // テナント管理者だけ。requireTenantAdmin()（要望の送信。super_admin も入れない）
  | 'baggage-role'    // + baggage_manager。requireBaggageRole()
  | 'baggage-store'   // 手荷物検査の店舗スコープ。requireBaggageAccess()
  | 'kiosk'           // iPad キオスクの署名 cookie
  | 'guard-admin'     // 警備システムの設定。requireGuardAdmin() = テナント管理者以上 + オプションが開いている
  | 'guard-images'    // 警備システムの静止画。requireGuardImages() = guard-admin + 運営は警備会社の承認が効いている間だけ
  | 'guard-operator'  // 警備システムの席の鍵 + 社員番号が効いている。requireGuardOperator()（映像・所見）
  | 'guard-station'   // 警備システムの席の鍵。requireGuardStation()
  | 'guard-video'     // 席から開いた視聴のセッション。requireGuardVideo() = 席の鍵 + 社員番号 + その席のその警備員のセッション
  | 'edge-view'       // エッジ映像の可視性。requireEdgeViewAccess()
  | 'video-session'   // 遠隔視聴のセッションの本人確認。requireVideoSessionAccess()
  | 'cron'            // CRON_SECRET / x-vercel-cron
  | 'device-token'    // エッジ端末トークン
  | 'webhook-secret'  // 共有 secret（未設定はフェイルクローズであること）
  | 'tenant-scope'    // resolveAdminContext/resolveMonitorScope + 明示ロール検査
  | 'session-only'    // ログインのみ。ロール検査なし（RLS 頼み）
  | 'PUBLIC'          // 無認証

/** 上から順に当てる。1 ファイルに複数ハンドラがあるときは最も強いガードを採る。 */
const RULES: [Guard, RegExp][] = [
  ['super-admin',    /requireSuperAdmin\s*\(/],
  ['tenant-admin-or-super', /requireTenantAdminOrSuper\s*\(/],
  ['admin',          /requireAdmin\s*\(/],
  ['tenant-admin',   /requireTenantAdmin\s*\(/],
  ['baggage-role',   /requireBaggageRole\s*\(/],
  ['baggage-store',  /requireBaggageAccess\s*\(/],
  ['kiosk',          /requireKioskStore|requireKioskSession|readKioskSession|KIOSK_COOKIE/],
  ['guard-images',   /requireGuardImages\s*\(/],
  ['guard-admin',    /requireGuardAdmin\s*\(/],
  ['guard-video',    /requireGuardVideo\s*\(/],
  ['guard-operator', /requireGuardOperator\s*\(/],
  ['guard-station',  /requireGuardStation\s*\(/],
  ['edge-view',      /requireEdgeViewAccess/],
  ['video-session',  /requireVideoSessionAccess/],
  ['cron',           /CRON_SECRET|x-vercel-cron/],
  ['device-token',   /authenticateEdge|device_token|x-device-token/],
  ['webhook-secret', /WEBHOOK_SECRET/],
  ['tenant-scope',   /resolveMonitorScope|resolveAdminContext/],
  ['session-only',   /auth\.getUser\s*\(|getSessionUser\s*\(/],
]

/**
 * 無認証で公開してよいルート。増やすときは理由をここに書くこと。
 *   /api/server-time     : 時刻のみ。キオスクの時刻ずれ検出に使う。秘密なし。
 *   /api/health          : 外からの死活監視 (2026-12-11・Cloudflare の Worker が 5 分ごと)。
 *                          返すのは ok と db の 2 つだけ。DB へは 1 行の読み取りだけで、理由も返さない。
 *   /api/auth/reset-link : パスワード再設定＝認証の入口そのもので閉じられない。
 *                          回数で縛る（メール 3回/時・IP 10回/時・rate_limit_hit）。
 *
 *   /api/auth/login      : ログインそのもの (2026-10-29 にブラウザからサーバへ・Cookie を HttpOnly に)。
 *                          同じサイトの JSON だけ・メール 10 回/15 分・IP 30 回/15 分。
 *   /api/auth/recovery/verify : 再設定のメールの番号を確かめる入口。メール 5 回/15 分・IP 20 回/時。
 *
 *   /api/guard/station/enroll : 警備システムの席の端末に席の鍵を置く入口 (2026-12-16)。席はサインインする
 *                          利用者ではないので閉じられない。10 字・15 分・1 回かぎりの登録コードと、
 *                          接続元ごと 10 回/15 分で縛る。オプションが閉じたテナントの席には鍵を置かない。
 *
 * /api/geocode は 2026-08-09 にログイン必須へ変更して外した。呼び出し元は
 * 認証必須ページのフォームだけで、開けておくと外部(Nominatim)への無料の
 * 踏み台になり、規約超過でこちらの UA/IP が遮断されるリスクがあった。
 */
const PUBLIC_ALLOWLIST = new Set([
  '/api/server-time',
  '/api/health',
  '/api/auth/reset-link',
  '/api/auth/login',
  '/api/auth/recovery/verify',
  '/api/guard/station/enroll',
])

const API_DIR = fileURLToPath(new URL('../app/api', import.meta.url))

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (e === 'route.ts') out.push(p)
  }
  return out
}

function classify(file: string): Guard {
  const src = readFileSync(file, 'utf8')
  return RULES.find(([, re]) => re.test(src))?.[0] ?? 'PUBLIC'
}

const actual: Record<string, Guard> = {}
for (const f of walk(API_DIR).sort()) {
  const route = '/api' + f.slice(API_DIR.length).replace(/\/route\.ts$/, '')
  actual[route] = classify(f)
}

// ---- 貼り付け用 ----
const EXPECTED: Record<string, Guard> = {
  // 警備システム（G・VMS の WBS D-2-28）。設定は管理者、席の受け口は席の鍵（サーバの検査だけで守る）
  '/api/admin/guard/stations': 'guard-admin',
  '/api/admin/guard/stations/[id]': 'guard-admin',
  '/api/admin/guard/operators': 'guard-admin',
  '/api/admin/guard/operators/[id]': 'guard-admin',
  '/api/admin/guard/settings': 'guard-admin',
  '/api/admin/guard/alarm-inputs': 'guard-admin',
  '/api/admin/guard/alarm-inputs/[id]': 'guard-admin',
  '/api/admin/guard/alarm-inputs/[id]/test': 'guard-admin',
  '/api/admin/guard/alarm-views': 'guard-admin',
  '/api/admin/guard/alarm-views/[id]/pdf': 'guard-images',
  '/api/admin/guard/access-log': 'guard-admin',
  '/api/admin/guard/support-grants': 'guard-admin',
  '/api/admin/guard/support-grants/[id]': 'guard-admin',
  '/api/admin/guard/patrol-points': 'guard-admin',
  '/api/admin/guard/patrol-points/[id]': 'guard-admin',
  '/api/admin/guard/patrol-points/[id]/baseline': 'guard-admin',
  '/api/admin/guard/patrol-points/[id]/region': 'guard-admin',
  '/api/admin/guard/patrol-schedule': 'guard-admin',
  '/api/admin/guard/patrol-runs': 'guard-admin',
  '/api/admin/guard/patrol-runs/[id]': 'guard-images',
  '/api/admin/guard/patrol-runs/[id]/pdf': 'guard-images',
  '/api/guard/station/enroll': 'PUBLIC',
  '/api/guard/station/state': 'guard-station',
  '/api/guard/station/operator': 'guard-station',
  '/api/guard/console/poll': 'guard-station',
  '/api/guard/console/alarms/[id]': 'guard-operator',
  '/api/guard/console/alarms/[id]/check': 'guard-operator',
  '/api/guard/console/alarms/[id]/video': 'guard-operator',
  '/api/guard/console/alarms/[id]/ptz': 'guard-operator',
  '/api/guard/console/video/[id]': 'guard-video',
  '/api/guard/console/video/[id]/hls/[...path]': 'guard-video',
  '/api/guard/console/patrols/[id]': 'guard-operator',
  '/api/guard/console/patrols/[id]/check': 'guard-operator',
  '/api/admin/acting-tenant': 'admin',
  '/api/admin/baggage-settings': 'admin',
  '/api/admin/edge-jobs/[id]': 'admin',
  '/api/admin/edges/[id]': 'super-admin',
  '/api/admin/edges/ota/promote': 'super-admin',
  '/api/admin/edges/[id]/diagnostics': 'super-admin',
  '/api/admin/edges/[id]/site-host': 'super-admin',
  '/api/admin/diagnostics/[id]/download': 'super-admin',
  '/api/admin/nvmsd-releases': 'super-admin',
  '/api/admin/nvmsd-releases/[id]': 'super-admin',
  '/api/admin/nvmsd-releases/upload-url': 'super-admin',
  '/api/admin/os-updates': 'super-admin',
  '/api/admin/os-updates/[id]': 'super-admin',
  '/api/admin/edges': 'super-admin',
  '/api/admin/enrollments/[id]/reissue': 'admin',
  // つながっていない機器を立ち上げ状況から外す (2026-12-11)。全体管理者とテナント管理者・RLS で店舗が見えること・1 時間以上無報告
  '/api/admin/enrollments/[id]/remove-edge': 'admin',
  '/api/admin/enrollments/[id]': 'admin',
  '/api/admin/enrollments': 'admin',
  // 発行・差し替え・失効は運営だけ (2026-11-16)。一覧 (GET) は requireAdmin のまま (同じファイルに両方あり強い方で数える)
  '/api/admin/licenses': 'super-admin',
  '/api/admin/licenses/[id]': 'super-admin',
  '/api/admin/licenses/history': 'super-admin',
  '/api/admin/licenses/issue': 'super-admin',
  '/api/admin/geocode': 'admin',
  // 要望ボード（要望の収集 第 1 段・D-2-21）。全テナント横断なので運営だけ。
  '/api/admin/feedback': 'super-admin',
  '/api/admin/feedback/items/[id]': 'super-admin',
  '/api/admin/feedback/topics': 'super-admin',
  '/api/admin/feedback/topics/[id]': 'super-admin',
  '/api/admin/feedback/import': 'super-admin',
  // 要望に添えた画像を見る（期限つきの URL へ 302）。要望ボードと同じく運営だけ。
  '/api/admin/feedback/items/[id]/attachment': 'super-admin',
  '/api/admin/import/cameras': 'tenant-admin-or-super', // 2026-11-05 に拠点管理者を外した
  '/api/admin/import/stores': 'tenant-admin-or-super',
  '/api/admin/recorders/[id]/cameras': 'admin',
  '/api/admin/recorders/[id]/conn-test': 'admin',
  '/api/admin/recorders/[id]/discover': 'admin',
  '/api/admin/recorders/[id]': 'admin',
  '/api/admin/recorders/[id]/config': 'admin',
  '/api/admin/recorders': 'admin',
  // 録画機の秘密をエッジごとの鍵へ包み直す (全テナントの行を読む)。運営だけ。
  '/api/admin/secrets/rewrap': 'super-admin',
  '/api/admin/reports/monthly': 'tenant-scope',
  '/api/admin/stores/[id]/nvr/test-connection': 'admin',
  '/api/admin/stores/[id]/onvif-webhook': 'admin',
  '/api/admin/stores/[id]': 'admin',
  '/api/admin/stores': 'admin',
  '/api/admin/tenants/[id]': 'admin',
  '/api/admin/tenants': 'admin',
  '/api/admin/users/[id]': 'admin',
  '/api/admin/users/[id]/mfa-reset': 'admin',
  '/api/admin/users/[id]/access': 'admin',
  '/api/admin/users': 'admin',
  // Cron (GET の Bearer・POST の x-cron-secret) か運営。2026-10-29 に tenant_admin を外した
  '/api/admin/vod/cleanup': 'super-admin',
  '/api/alarms/frames/[frameId]/image': 'session-only',
  '/api/alarms/frames/ingest': 'device-token',
  '/api/alarms/ingest': 'device-token',
  // 発報タイムラインと同じ店舗の範囲で数える (2026-11-04・シナリオ試験の所見・強化)
  '/api/alarms/open-count': 'tenant-scope',
  '/api/auth/reset-link': 'PUBLIC',
  // ログインまわり (2026-10-29 にサーバへ・セッションの Cookie を HttpOnly に)
  '/api/auth/login': 'PUBLIC',
  '/api/auth/recovery/verify': 'PUBLIC',
  '/api/auth/recovery': 'session-only',
  '/api/auth/logout': 'session-only',
  '/api/auth/mfa': 'session-only',
  '/api/auth/initial-password': 'session-only',
  '/api/auth/terms': 'session-only',
  '/api/account/mfa': 'session-only',
  '/api/account/mfa/verify': 'session-only',
  '/api/baggage/clips/[id]': 'session-only',
  '/api/baggage/debug/sessions': 'baggage-store',
  '/api/baggage/edge/clip-upload': 'device-token',
  '/api/edge/bcp-grid-complete': 'device-token',
  '/api/edge/bcp-grid-upload-url': 'device-token',
  '/api/edge/bcp-shot-upload-url': 'device-token',
  '/api/edge/clip-complete': 'device-token',
  '/api/edge/clip-upload-url': 'device-token',
  '/api/edge/tls/txt': 'device-token',
  '/api/edge/commands/next': 'device-token',
  '/api/edge/commands/result': 'device-token',
  '/api/edge/heartbeat': 'device-token',
  '/api/edge/nvms-health': 'device-token',
  '/api/edge/nvms-sync': 'device-token',
  '/api/edge/agent-update': 'device-token',
  '/api/edge/os-update': 'device-token',
  '/api/edge/diagnostics/upload-url': 'device-token',
  '/api/edge/recorders': 'device-token',
  '/api/edge/video/status': 'device-token',
  '/api/edge/video/upload-urls': 'device-token',
  '/api/baggage/employees/[id]/face': 'admin',
  '/api/baggage/employees/[id]/photo': 'admin',
  '/api/baggage/employees/[id]': 'admin',
  '/api/baggage/employees': 'baggage-store',
  '/api/baggage/kiosk-orientation': 'baggage-store',
  '/api/baggage/kiosk-pin': 'baggage-store',
  '/api/baggage/kiosk/employees': 'kiosk',
  '/api/baggage/kiosk/face-auth': 'kiosk',
  '/api/baggage/kiosk/photo': 'kiosk',
  '/api/baggage/kiosk/pin-login': 'kiosk',
  '/api/baggage/kiosk/sessions': 'kiosk',
  '/api/baggage/sessions/[id]/clips/retry': 'session-only',
  '/api/baggage/sessions/[id]/confirm': 'admin',
  '/api/baggage/sessions/[id]/detail': 'session-only',
  '/api/baggage/sessions/[id]/photo': 'session-only',
  '/api/baggage/settings': 'baggage-store',
  '/api/bcp-webhook': 'webhook-secret',
  '/api/bcp/[id]/generate-report': 'session-only',
  '/api/bcp/[id]/report': 'session-only',
  '/api/bcp/[id]/retrieve': 'admin',
  '/api/bcp/[id]/snapshots.zip': 'session-only',
  '/api/bcp/clip/[id]': 'session-only',
  '/api/bcp/grid-shot/[id]': 'session-only',
  '/api/bcp/events': 'admin',
  '/api/bcp/test': 'tenant-scope',
  '/api/bcp/test/stores': 'session-only',
  '/api/cron/alarm-dispatch-retry': 'cron',
  // 監査の記録を別の置き場 (R2・Bucket lock) へ毎日書き出す (ASVS 16.4.3・2026-11-06)
  '/api/cron/audit-archive': 'cron',
  '/api/cron/baggage-daily': 'cron',
  // 保持期間の削除 (2026-10-30)。GET (Vercel Cron の Bearer) だけ・dry_run も同じ認証
  '/api/cron/data-retention': 'cron',
  '/api/cron/edge-health': 'cron',
  '/api/cron/monthly-report': 'cron',
  '/api/cron/partition-health': 'cron',
  '/api/cron/security-patrol': 'cron',
  '/api/cron/security-report': 'cron',
  '/api/cron/sfu-reaper': 'cron',
  '/api/cron/video-sessions': 'cron',
  '/api/cron/usage-rollup': 'cron',
  // 要望の画像を受けてから 1 年で消す（GVMS_CLOUD_SPEC §12.6）
  '/api/cron/feedback-attachments': 'cron',
  // 要望の新着を毎朝 8:30 にまとめて運営へ知らせる（基本設計 §3.5）
  '/api/cron/feedback-digest': 'cron',
  '/api/cron/license-expiry': 'cron',
  '/api/edge/bootstrap': 'device-token',
  '/api/edge/config': 'device-token',
  '/api/edge/guard/config': 'device-token',
  '/api/edge/guard/contacts': 'device-token',
  '/api/edge/guard/alarms': 'device-token',
  '/api/edge/guard/alarms/[viewId]/frames': 'device-token',
  '/api/edge/guard/patrols/[runId]/shots': 'device-token',
  '/api/edge/events': 'device-token',
  '/api/edge/feedback': 'device-token',
  '/api/edge/feedback/status': 'device-token',
  // 要望の画像 1 枚の受け口（§12.6）。その拠点の local_id にだけ付けられる。
  '/api/edge/feedback/attachment': 'device-token',
  // 使われ方の 1 日の集計（GVMS_CLOUD_SPEC §12.4・D-2-22）。約款の施行前は GVMS_USAGE_INTAKE で閉じる
  '/api/edge/usage': 'device-token',
  // クラウドの画面から送る要望（テナント管理者だけ・基本設計 §3.1）
  '/api/feedback': 'tenant-admin',
  // 自分のテナントの要望の画像を見る（RLS で読めたものだけ署名する）
  '/api/feedback/[id]/attachment': 'tenant-admin',
  '/api/edge/license': 'device-token',
  '/api/edge/enroll': 'device-token',
  '/api/edges/[id]/attention': 'edge-view',
  '/api/edges/[id]/cam/[cameraId]/snapshot': 'edge-view',
  '/api/edges/[id]/commands': 'session-only',
  '/api/edges/[id]/grid': 'edge-view',
  '/api/edges/[id]/image-upload-url': 'device-token',
  '/api/geocode': 'session-only',
  '/api/health': 'PUBLIC',
  '/api/live-proxy/[cameraId]/[...path]': 'session-only',
  '/api/live-sign/[cameraId]': 'session-only',
  '/api/livekit/publish': 'session-only',
  '/api/livekit/token': 'session-only',
  '/api/metrics': 'session-only',
  // 報告の PDF (2026-12-11・reports バケットを非公開にした)。利用者の権限で行を読めたときだけ署名 URL へ 302
  '/api/reports/monthly/[id]/pdf': 'session-only',
  '/api/security/alarms/[eventId]/snapshot': 'session-only',
  '/api/security/patrol/[runId]/[cameraId]/snapshot': 'session-only',
  '/api/security/patrol/ingest': 'device-token',
  '/api/security/reports/[id]/pdf': 'session-only',
  '/api/server-time': 'PUBLIC',
  '/api/sessions': 'session-only',
  '/api/vod-hls/[cameraId]/[...path]': 'session-only',
  '/api/vod/[clipId]': 'session-only',
  '/api/vod/[clipId]/status': 'session-only',
  '/api/vod': 'session-only',
  '/api/video/sessions': 'session-only',
  '/api/video/sessions/[id]': 'video-session',
  '/api/video/sessions/[id]/hls/[...path]': 'video-session',
  '/api/webhooks/onvif/[storeId]': 'webhook-secret',
}

describe('API ルートの認可ガード棚卸し', () => {
  it('表に無いルートが増えていない（新規ルートは必ずガードを申告する）', () => {
    const added = Object.keys(actual).filter((r) => !(r in EXPECTED))
    expect(added, `新しい API ルートです。ガードを実装したうえで EXPECTED に追記してください:\n${added.join('\n')}`).toEqual([])
  })

  it('表にあるルートが消えていない（消したなら表からも消す）', () => {
    const removed = Object.keys(EXPECTED).filter((r) => !(r in actual))
    expect(removed, `EXPECTED に残っている削除済みルート:\n${removed.join('\n')}`).toEqual([])
  })

  it('既存ルートのガードが変わっていない（弱くなっていないか）', () => {
    const changed = Object.keys(EXPECTED)
      .filter((r) => r in actual && actual[r] !== EXPECTED[r])
      .map((r) => `${r}: ${EXPECTED[r]} → ${actual[r]}`)
    expect(changed, `ガードが変化しました。強化なら EXPECTED を更新、弱化なら実装を戻してください:\n${changed.join('\n')}`).toEqual([])
  })

  it('無認証のルートは許可リストの 2 本だけ', () => {
    const publics = Object.entries(actual).filter(([, g]) => g === 'PUBLIC').map(([r]) => r)
    const unlisted = publics.filter((r) => !PUBLIC_ALLOWLIST.has(r))
    expect(unlisted, `ガードが検出できませんでした。実装したか、PUBLIC_ALLOWLIST に理由付きで追加してください:\n${unlisted.join('\n')}`).toEqual([])
    expect(publics.sort()).toEqual([...PUBLIC_ALLOWLIST].sort())
  })

  it('②運営管理(/api/admin/edges 系)は super_admin 限定のまま', () => {
    // メニューで隠すだけでは直 URL で到達される。API 側のゲートが本体。
    for (const r of ['/api/admin/edges', '/api/admin/edges/[id]', '/api/admin/edges/ota/promote']) {
      expect(actual[r], `${r} は super-admin であるべき`).toBe('super-admin')
    }
  })

  it('cron ルートはすべて cron secret で守られている', () => {
    const crons = Object.keys(actual).filter((r) => r.startsWith('/api/cron/'))
    expect(crons.length).toBeGreaterThan(0)
    for (const r of crons) expect(actual[r], `${r} に cron ガードが無い`).toBe('cron')
  })

  it('webhook 系のルートは 2 本（フェイルクローズの実挙動は webhook-fail-closed.test.ts で検証）', () => {
    // 正規表現でコードの「形」を見る検査は当てにならない。
    // 実際に `if (!secret) { /* skip */ } else {` へ書き換えても素通りしたため、
    // フェイルクローズの検証はハンドラを呼ぶ別テストへ移した。ここでは本数だけ固定する。
    const hooks = Object.keys(actual).filter((r) => actual[r] === 'webhook-secret')
    expect(hooks.sort()).toEqual(['/api/bcp-webhook', '/api/webhooks/onvif/[storeId]'])
  })

  it('session-only（ロール検査なし）の本数が増えていない', () => {
    // 最も弱い層。RLS に全面依存するので、service client を使うルートが
    // ここに入ると越権になる（/api/bcp/test が実際にそうだった）。
    // 減らす分には自由。増やすときはこの数字ごと見直すこと。
    // 25 は /api/geocode を PUBLIC からここへ移した分（無認証をやめた＝強化）。
    // 弱化で増やしたのではない点に注意。減らす分には自由。
    // 26 = Phase 2b の /api/bcp/grid-shot/[id]（合成タイムラインの画像プロキシ）。
    // /api/bcp/clip/[id] と同型 — 利用者スコープで bcp_grid_shots を読み（RLS =
    // 親イベントの店舗可視性が認可）、通ったときだけ署名 URL へ 302。
    // 27 = 遠隔視聴の開始 POST /api/video/sessions（GVMS_CLOUD_SPEC §5.1）。
    // RLS 配下でカメラの可視性を引いてから service で行を作る順番を
    // rls-gate-before-service.test.ts で固定している。
    // 32 = ログインまわりをブラウザからサーバへ移した 5 本 (2026-10-29・セッションの Cookie を HttpOnly に)。
    // /api/auth/{logout,mfa,recovery}・/api/account/mfa{,/verify}。どれも本人のセッションの操作だけで、
    // DB の行には触れない (service の接続は回数の制限だけ)。以前は同じ操作をブラウザが直接していた。
    // 33 = /api/auth/initial-password (2026-10-30・ASVS 6.4.1)。仮のパスワードを本人のパスワードに
    // 変える。service の接続は「本人 (getUser で確かめた id) の仮の印を外す」ことだけに使う。
    // 34 = /api/auth/terms (2026-11-06・G-9)。利用約款への同意。service の接続は「本人 (getUser で
    // 確かめた id) の同意の行を読む・足す」ことだけに使う (同意の記録は本人に書かせないため)。
    // 36 = 報告の PDF の 2 本 (2026-12-11・/api/reports/monthly/[id]/pdf・/api/security/reports/[id]/pdf)。
    // 以前は公開のバケットの URL をそのまま開いていた (ログインも要らなかった) のを、利用者の権限で
    // monthly_reports・security_reports を読めたときだけ 60 秒の署名 URL へ 302 する形にした
    // (/api/bcp/[id]/report と同型)。無認証をやめた＝強化で増やした分。
    const n = Object.values(actual).filter((g) => g === 'session-only').length
    expect(n).toBeLessThanOrEqual(36)
  })
})
