import { describe, expect, it } from 'vitest'
import { otaRolloutView, sanitizeOtaRollout } from './ota-rollout'

const RUNNING = {
  version: '1.0.1', state: 'running', phase: 'apply', node: 'node203', done: 1, total: 3,
  started_at: '2026-11-27T01:00:00Z', updated_at: '2026-11-27T01:02:00Z',
}

describe('sanitizeOtaRollout（接続仕様 §15）', () => {
  it('決めた項目だけを写す', () => {
    expect(sanitizeOtaRollout({ ...RUNNING, package: 'AAAA', sig: 'x' })).toEqual(RUNNING)
  })

  it('★形の崩れた申告は null（heartbeat は拒否しない）', () => {
    for (const bad of [null, 'x', 1, [], {}, { ...RUNNING, state: 'exploded' }, { ...RUNNING, version: '' },
      { ...RUNNING, total: 0 }, { ...RUNNING, total: 65 }, { ...RUNNING, total: '3' }]) {
      expect(sanitizeOtaRollout(bad)).toBeNull()
    }
  })

  it('台数は範囲に収める・知らない段と読めない時刻は捨てる', () => {
    expect(sanitizeOtaRollout({ ...RUNNING, done: 9, phase: 'teleport', updated_at: 'きのう' }))
      .toEqual({ version: '1.0.1', state: 'running', node: 'node203', done: 3, total: 3, started_at: RUNNING.started_at })
    expect(sanitizeOtaRollout({ ...RUNNING, done: -2 })?.done).toBe(0)
  })

  it('止めた理由は failed のときだけ・500 字まで', () => {
    expect(sanitizeOtaRollout({ ...RUNNING, message: 'x' })?.message).toBeUndefined()
    const f = sanitizeOtaRollout({ version: '1.0.1', state: 'failed', node: 'node201', done: 0, total: 2, phase: 'apply', message: 'あ'.repeat(900) })
    expect(f?.message).toHaveLength(500)
    expect(f?.phase).toBeUndefined()
  })

  it('終わった作業は扱っているサーバを持たない', () => {
    expect(sanitizeOtaRollout({ version: '1.0.1', state: 'done', node: 'node203', done: 3, total: 3 }))
      .toEqual({ version: '1.0.1', state: 'done', done: 3, total: 3 })
  })
})

describe('sanitizeOtaRollout — 判断待ち（接続仕様 §15.4）', () => {
  const PAUSED = { kind: 'drain', reason: 'cam-012 を 20 分で移しきれませんでした', actions: ['extend', 'force', 'abort'], decide_by: '2026-11-27T02:02:00Z' }

  it('判断待ちを写す（余分な項目は写さない）', () => {
    expect(sanitizeOtaRollout({ ...RUNNING, paused: { ...PAUSED, token: 'x' } })?.paused).toEqual(PAUSED)
  })

  it('知らない判断は捨て、知らない種類は拒否せず持つ・理由は 500 字まで', () => {
    const p = sanitizeOtaRollout({ ...RUNNING, paused: { kind: 'teleport', reason: 'あ'.repeat(900), actions: ['extend', 'reboot', 3, 'retry'], decide_by: 'あとで' } })?.paused
    expect(p).toEqual({ kind: 'teleport', reason: 'あ'.repeat(500), actions: ['extend', 'retry'] })
  })

  it('★形の崩れた判断待ちは省くだけ（申告全体は残す）', () => {
    for (const bad of [null, 'x', 1, [], {}, { kind: '' }, { kind: 3, reason: 'x' }]) {
      expect(sanitizeOtaRollout({ ...RUNNING, paused: bad })).toEqual(RUNNING)
    }
    expect(sanitizeOtaRollout({ ...RUNNING, paused: { kind: 'apply', actions: 'retry' } })?.paused).toEqual({ kind: 'apply', actions: [] })
  })

  it('判断待ちは進行中のときだけ（done・failed なら捨てる）', () => {
    expect(sanitizeOtaRollout({ version: '1.0.1', state: 'done', done: 3, total: 3, paused: PAUSED })?.paused).toBeUndefined()
    expect(sanitizeOtaRollout({ version: '1.0.1', state: 'failed', done: 1, total: 3, paused: PAUSED })?.paused).toBeUndefined()
  })
})

describe('otaRolloutView', () => {
  it('判断待ち: 札・理由・期限（日本時間）・選べる判断・拠点の画面で選ぶ案内', () => {
    const v = otaRolloutView({
      version: '1.0.1', state: 'running', phase: 'drain', node: 'node203', done: 1, total: 3,
      paused: { kind: 'drain', reason: 'cam-012 を移しきれませんでした', actions: ['extend', 'force', 'abort'], decide_by: '2026-11-27T02:02:00Z' },
    })
    expect(v).toMatchObject({ tone: 'paused', badge: '1 台ずつ更新 判断待ち 1 / 3 台', detail: 'cam-012 を移しきれませんでした' })
    expect(v.text).toBe('版 1.0.1 への更新が判断待ちです。3 台中 2 台目（node203）: カメラを他のサーバへ移しきれません。')
    expect(v.guide).toContain('11/27 11:02 までに選ばれなければ、拠点が更新をやめて元に戻します。')
    expect(v.guide).toContain('選べる判断: 延ばす・進める・やめる。')
    expect(v.guide).toContain('拠点の画面（設定 › 基本 › バージョンアップ）で選んでください。')
  })

  it('判断待ち: 知らない種類・期限なし・判断なしでも案内は出す', () => {
    const v = otaRolloutView({ version: '1.0.1', state: 'running', done: 0, total: 2, paused: { kind: 'teleport', actions: [] } })
    expect(v.tone).toBe('paused')
    expect(v.text).toContain('続けてよいか確認が要ります')
    expect(v.detail).toBeNull()
    expect(v.guide).toBe('拠点の画面（設定 › 基本 › バージョンアップ）で選んでください。')
  })

  it('始める前の点検の判断待ち', () => {
    const v = otaRolloutView({ version: '1.0.1', state: 'running', done: 0, total: 2, paused: { kind: 'precheck', actions: ['force', 'abort'] } })
    expect(v.text).toContain('始める前の点検で、移せないかもしれないカメラが見つかりました')
  })

  it('進行中: 何台中の何台目で、何をしているか', () => {
    const v = otaRolloutView(sanitizeOtaRollout(RUNNING)!)
    expect(v).toMatchObject({ tone: 'running', badge: '1 台ずつ更新中 1 / 3 台', detail: null })
    expect(v.text).toBe('版 1.0.1 へ更新中です。3 台中 2 台目（node203）: 入れ替えています。')
  })

  it('止めた: どこで止まり、何台済んだか・理由を添える', () => {
    const v = otaRolloutView({ version: '1.0.1', state: 'failed', node: 'node201', done: 1, total: 3, message: '空になりませんでした' })
    expect(v.tone).toBe('failed')
    expect(v.text).toContain('node201 で止めました（1 / 3 台が更新済み）')
    expect(v.detail).toBe('空になりませんでした')
  })

  it('終わった', () => {
    expect(otaRolloutView({ version: '1.0.1', state: 'done', done: 3, total: 3 }))
      .toMatchObject({ tone: 'done', text: '版 1.0.1 へ 3 台を 1 台ずつ更新しました。' })
  })
})
