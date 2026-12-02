import { describe, it, expect } from 'vitest'
import { edgePkg, nvmsdReleasePath, manifestMismatch } from './nvmsd-releases'

describe('edgePkg（OTA 配り分けの拠点形式）', () => {
  it('名乗りの無い拠点（0.1.66 以前）は deb / amd64', () => {
    expect(edgePkg({ pkg_format: null, pkg_arch: null })).toEqual({ format: 'deb', arch: 'amd64' })
    expect(edgePkg({})).toEqual({ format: 'deb', arch: 'amd64' })
  })
  it('名乗りをそのまま使う', () => {
    expect(edgePkg({ pkg_format: 'rpm', pkg_arch: 'arm64' })).toEqual({ format: 'rpm', arch: 'arm64' })
  })
  it('未知の値は既定へ倒す', () => {
    expect(edgePkg({ pkg_format: 'apk', pkg_arch: 'riscv64' })).toEqual({ format: 'deb', arch: 'amd64' })
  })
})

describe('nvmsdReleasePath', () => {
  it('同じ版の deb と rpm が別パスになる', () => {
    expect(nvmsdReleasePath('0.1.67', 'deb', 'amd64')).not.toBe(nvmsdReleasePath('0.1.67', 'rpm', 'amd64'))
  })
})

const sha = 'a'.repeat(64)
const sig = (m: object) => `nvmsupd1.${Buffer.from(JSON.stringify(m)).toString('base64')}.c2ln`
const M = { file: 'nvms-1.0.0~rc13-1.x86_64.rpm', sha256: sha, version: '1.0.0-rc13', arch: 'amd64', os: 'linux', format: 'rpm' }
const want = { version: '1.0.0-rc13', format: 'rpm', arch: 'amd64', sha256: sha }

describe('manifestMismatch（所見 16）', () => {
  it('署名の中身と合えば通す', () => {
    expect(manifestMismatch(sig(M), want)).toBeNull()
  })
  it('版の名前が違えば断る（同じファイルを「13」で登録した形）', () => {
    expect(manifestMismatch(sig(M), { ...want, version: '13' })).toContain('版が署名と違います')
  })
  it('形式・CPU・実体が違えば断る', () => {
    expect(manifestMismatch(sig(M), { ...want, format: 'deb' })).toContain('形式')
    expect(manifestMismatch(sig(M), { ...want, arch: 'arm64' })).toContain('CPU')
    expect(manifestMismatch(sig(M), { ...want, sha256: 'b'.repeat(64) })).toContain('SHA-256')
  })
  it('マニフェスト方式でない以前の署名は照らさない', () => {
    expect(manifestMismatch('AAAABBBBCCCCDDDD', want)).toBeNull()
  })
  it('壊れたマニフェストは断る', () => {
    expect(manifestMismatch('nvmsupd1.!!!.x', want)).not.toBeNull()
  })
})
