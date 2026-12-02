/** nvmsd リリース台帳の共有定義（OTA_SPEC §3）。 */

export const NVMSD_RELEASES_BUCKET = 'nvmsd-releases'
export const NVMSD_RELEASE_MAX_BYTES = 200 * 1024 * 1024

// バージョンはストレージパスに使うので形を縛る（パス区切り・空白の混入防止）。
// 例: 0.1.56-abc1234
export const NVMSD_VERSION_RE = /^[0-9A-Za-z._+-]{1,64}$/

// 配布物の形式と CPU 種別（キーは 版・形式・arch）。署名が版と arch を縛るため、
// 同じ版でも形式・arch ごとに別の配布物＋署名になる（OTA 形式の配り分け・2026-09-25）。
export const PKG_FORMATS = ['deb', 'rpm'] as const
export const PKG_ARCHES = ['amd64', 'arm64'] as const
export type PkgFormat = (typeof PKG_FORMATS)[number]
export type PkgArch = (typeof PKG_ARCHES)[number]

/** 名乗りの無い拠点（0.1.66 以前・すべて Ubuntu）は deb / amd64 として扱う。 */
export const DEFAULT_PKG_FORMAT: PkgFormat = 'deb'
export const DEFAULT_PKG_ARCH: PkgArch = 'amd64'

export function edgePkg(row: { pkg_format?: string | null; pkg_arch?: string | null }): { format: PkgFormat; arch: PkgArch } {
  const format = (PKG_FORMATS as readonly string[]).includes(row.pkg_format ?? '') ? row.pkg_format as PkgFormat : DEFAULT_PKG_FORMAT
  const arch = (PKG_ARCHES as readonly string[]).includes(row.pkg_arch ?? '') ? row.pkg_arch as PkgArch : DEFAULT_PKG_ARCH
  return { format, arch }
}

/**
 * 実体の置き場。既存の deb/amd64 は台帳の storage_path に旧パスが残るのでそのまま配れる。
 * 新規登録は形式・arch をパスに含め、同じ版の deb と rpm が衝突しないようにする。
 */
export function nvmsdReleasePath(version: string, format: PkgFormat = DEFAULT_PKG_FORMAT, arch: PkgArch = DEFAULT_PKG_ARCH): string {
  return `releases/nvmsd-${version}-${format}-${arch}`
}

/**
 * 署名（`nvmsupd1.<base64 マニフェスト>.<base64 署名>`）の中のマニフェストと、登録しようとしている
 * 版・形式・CPU・実体の SHA-256 を照らす（2026-12-03・G・VMS の年 1 回の試験の所見 16）。
 *
 * 以前は署名を文字列として預かるだけだったので、同じファイルと署名を別の版の名前（例「13」）で登録できた。
 * 拠点の G・VMS は署名の中の版と違うと断るので配っても当たらないが、運営が誤った版を目標版に選べてしまう。
 * ここでは署名の正しさ（公開鍵での検証）は見ない — それは拠点の nvmsd の役目のまま。中身の食い違いだけを断る。
 * マニフェスト方式でない署名（以前の形）は照らせないので通す（null）。
 */
export function manifestMismatch(
  sig: string,
  want: { version: string; format: string; arch: string; sha256: string },
): string | null {
  if (!sig.startsWith('nvmsupd1.')) return null
  const part = sig.split('.')[1] ?? ''
  let m: { version?: unknown; format?: unknown; arch?: unknown; sha256?: unknown }
  try {
    m = JSON.parse(Buffer.from(part, 'base64').toString('utf8'))
  } catch {
    return '署名の中身（マニフェスト）を読めません'
  }
  if (m.version !== want.version) return `版が署名と違います（署名は ${String(m.version)}）`
  if (m.format !== undefined && m.format !== want.format) return `形式が署名と違います（署名は ${String(m.format)}）`
  if (m.arch !== undefined && m.arch !== want.arch) return `CPU が署名と違います（署名は ${String(m.arch)}）`
  if (typeof m.sha256 === 'string' && m.sha256.toLowerCase() !== want.sha256) return 'ファイルが署名と違います（SHA-256 が一致しません）'
  return null
}
