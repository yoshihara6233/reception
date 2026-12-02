/**
 * nvmsd リリース台帳（OTA_SPEC §3）
 *
 * GET  — 一覧（エッジ詳細の目標版セレクトと台帳ページが使う）。
 * POST — 登録: upload-url 経由で PUT 済みの実体をサーバが読み戻して
 *        sha256・bytes を**実体から**計算し、署名（base64）と共に台帳へ載せる。
 *        申告値の sha256 は受けない（登録時の写し間違い・改ざんを台帳に固定しないため）。
 */
import { NextRequest, NextResponse } from 'next/server'
import { invalidInput } from '@/lib/api/invalid-input'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { requireSuperAdmin } from '@/lib/admin/guard'
import { createSupabaseService } from '@/lib/supabase/server'
import {
  NVMSD_RELEASES_BUCKET,
  NVMSD_VERSION_RE,
  manifestMismatch,
  PKG_ARCHES,
  PKG_FORMATS,
  nvmsdReleasePath,
} from '@/lib/admin/nvmsd-releases'
import { dbErrorCode } from '@/lib/api/db-error'

export const dynamic = 'force-dynamic'
// 実体（〜数十 MB）を読み戻してハッシュするため、既定より長めに。
export const maxDuration = 60

export async function GET() {
  const guard = await requireSuperAdmin()
  if (!guard.ok) return NextResponse.json({ error: guard.error }, { status: guard.status })

  const svc = createSupabaseService()
  const { data, error } = await svc
    .from('nvmsd_releases')
    .select('id, version, pkg_format, pkg_arch, sha256, bytes, notes, created_at')
    .order('created_at', { ascending: false })
    .limit(100)
  if (error) return NextResponse.json({ error: dbErrorCode(error, '/api/admin/nvmsd-releases') }, { status: 500 })
  return NextResponse.json({ releases: data ?? [] })
}

const PostBody = z.object({
  version: z.string().regex(NVMSD_VERSION_RE),
  // 署名は G・VMS の既存マニフェスト方式（付録A・2026-09-18 決定）:
  // `nvmsupd1.<base64 マニフェスト>.<base64 署名>` のドット区切り文字列。
  // クラウドは中身を解釈せず「文字列として預かってそのまま配る」——
  // ここで base64 だけに縛るとドットで弾いてしまうため、制御文字・空白の
  // 混入だけを拒む（印字可能 ASCII のみ）。
  sig: z.string().transform((s) => s.trim()).pipe(
    z.string().min(16).max(4096).regex(/^[\x21-\x7E]+$/),
  ),
  notes: z.string().max(1000).optional(),
  // 1 つの版に形式・arch ごとの配布物（キー = 版・形式・arch）。署名はそれぞれ別。
  pkg_format: z.enum(PKG_FORMATS).default('deb'),
  pkg_arch: z.enum(PKG_ARCHES).default('amd64'),
})

export async function POST(req: NextRequest) {
  const guard = await requireSuperAdmin()
  if (!guard.ok) return NextResponse.json({ error: guard.error }, { status: guard.status })

  const parsed = PostBody.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return invalidInput(req, { error: 'invalid_body' }, guard.user.id)
  const { version, notes, sig, pkg_format, pkg_arch } = parsed.data

  const svc = createSupabaseService()
  const path = nvmsdReleasePath(version, pkg_format, pkg_arch)

  const { data: blob, error: dlErr } = await svc.storage
    .from(NVMSD_RELEASES_BUCKET)
    .download(path)
  if (dlErr || !blob) {
    return NextResponse.json({ error: 'binary_not_uploaded' }, { status: 400 })
  }

  const buf = Buffer.from(await blob.arrayBuffer())
  const sha256 = createHash('sha256').update(buf).digest('hex')

  // 署名の中の版・形式・CPU・SHA-256 と食い違う登録を断る（所見 16）。拠点では断られて当たらない版が台帳に載るのを防ぐ
  const mismatch = manifestMismatch(sig, { version, format: pkg_format, arch: pkg_arch, sha256 })
  if (mismatch) {
    // この版はまだ台帳に無いので、置いた実体も消しておく（残ると次の登録で取り違える）
    await svc.storage.from(NVMSD_RELEASES_BUCKET).remove([path])
    return NextResponse.json({ error: 'manifest_mismatch', detail: mismatch }, { status: 400 })
  }
  // 同じ実体を別の版で二重に載せない
  const { data: same } = await svc.from('nvmsd_releases').select('version').eq('sha256', sha256).limit(1)
  if (same && same.length > 0) {
    await svc.storage.from(NVMSD_RELEASES_BUCKET).remove([path])
    return NextResponse.json({ error: 'sha_exists', detail: `同じファイルが版 ${same[0].version} で登録済みです` }, { status: 409 })
  }

  const { error: insErr } = await svc.from('nvmsd_releases').insert({
    version,
    pkg_format,
    pkg_arch,
    storage_path: path,
    sig,
    sha256,
    bytes: buf.length,
    notes: notes ?? null,
  })
  if (insErr) {
    const dup = insErr.code === '23505'
    return NextResponse.json(
      { error: dup ? 'version_exists' : insErr.message },
      { status: dup ? 409 : 500 },
    )
  }
  return NextResponse.json({ ok: true, version, pkg_format, pkg_arch, sha256, bytes: buf.length })
}
