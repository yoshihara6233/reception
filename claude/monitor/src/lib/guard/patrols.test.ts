import { describe, expect, it } from 'vitest'
import {
  baselinePath, dueSlots, isHoliday, jstDay, normalizeChecks, normalizeTimes, overallResult, periodOf, shotPath,
  type PatrolSchedule,
} from './patrols'

const sched = (over: Partial<PatrolSchedule> = {}): PatrolSchedule => ({
  enabled: true, times: ['09:00', '21:00'], holiday_weekdays: [0, 6], holiday_dates: [], holiday_times: ['12:00'], ...over,
})
/** 日本時間で書いた時刻を Date にする。 */
const jst = (s: string) => new Date(s + '+09:00')

describe('巡回の時刻', () => {
  it('時刻の並びを整える（重なりを除き、昇順にする）', () => {
    expect(normalizeTimes(['21:00', '09:00', '09:00'])).toEqual(['09:00', '21:00'])
    expect(normalizeTimes([])).toEqual([])
  })
  it('形の合わない時刻は受けない', () => {
    for (const bad of ['9:00', '24:00', '09:60', '0900', '']) expect(normalizeTimes([bad])).toBeNull()
    expect(normalizeTimes(Array.from({ length: 25 }, (_, i) => `00:${String(i).padStart(2, '0')}`))).toBeNull()
  })
  it('日本時間の日付と曜日を出す（UTC では前の日でも）', () => {
    // 2026-12-17 は木曜。日本時間の 08:00 は UTC の前日 23:00
    const d = jstDay(jst('2026-12-17T08:00:00'))
    expect([d.ymd, d.weekday]).toEqual(['2026-12-17', 4])
    expect(new Date(d.midnightMs).toISOString()).toBe('2026-12-16T15:00:00.000Z')
  })
  it('休日は、休日にする曜日か、休日にする日', () => {
    expect(isHoliday(sched(), jstDay(jst('2026-12-19T10:00:00')))).toBe(true)   // 土
    expect(isHoliday(sched(), jstDay(jst('2026-12-17T10:00:00')))).toBe(false)  // 木
    expect(isHoliday(sched({ holiday_dates: ['2026-12-17'] }), jstDay(jst('2026-12-17T10:00:00')))).toBe(true)
  })
  it('時刻を過ぎて猶予の中なら出す。前と、猶予を過ぎた後は出さない', () => {
    const at = (t: string) => dueSlots(sched(), jst(`2026-12-17T${t}`)).map((d) => d.toISOString())
    expect(at('08:59:59')).toEqual([])
    expect(at('09:00:00')).toEqual(['2026-12-17T00:00:00.000Z'])
    expect(at('09:30:00')).toEqual(['2026-12-17T00:00:00.000Z'])
    expect(at('09:30:01')).toEqual([])
  })
  it('休日は休日の時刻だけを使う', () => {
    const sat = (t: string) => dueSlots(sched(), jst(`2026-12-19T${t}`)).length
    expect(sat('09:05:00')).toBe(0)
    expect(sat('12:05:00')).toBe(1)
  })
  it('日付をまたいだ直後は、前の日の遅い時刻も拾う', () => {
    const s = sched({ times: ['23:50'], holiday_weekdays: [] })
    expect(dueSlots(s, jst('2026-12-18T00:10:00')).map((d) => d.toISOString())).toEqual(['2026-12-17T14:50:00.000Z'])
  })
  it('止めてあれば出さない', () => {
    expect(dueSlots(sched({ enabled: false }), jst('2026-12-17T09:05:00'))).toEqual([])
  })
})

describe('巡回の所見と置き場', () => {
  it('昼は日本時間の 6 時から 18 時の前まで', () => {
    expect(periodOf(jst('2026-12-17T06:00:00'))).toBe('day')
    expect(periodOf(jst('2026-12-17T17:59:59'))).toBe('day')
    expect(periodOf(jst('2026-12-17T18:00:00'))).toBe('night')
    expect(periodOf(jst('2026-12-17T05:59:59'))).toBe('night')
  })
  it('まとめの結果: 1 つでも異常ありなら異常あり。判断できずが混ざれば判断できず', () => {
    expect(overallResult(['normal', 'normal'])).toBe('normal')
    expect(overallResult(['normal', 'abnormal', 'unknown'])).toBe('abnormal')
    expect(overallResult(['normal', 'unknown'])).toBe('unknown')
    expect(overallResult(['normal', null])).toBe('unknown')
    expect(overallResult([])).toBe('unknown')
  })
  it('確かめる項目: 空の行を除く。多すぎる・長すぎるものは受けない', () => {
    expect(normalizeChecks([' 施錠 ', '', '  '])).toEqual(['施錠'])
    expect(normalizeChecks(Array.from({ length: 9 }, (_, i) => `項目 ${i}`))).toBeNull()
    expect(normalizeChecks(['あ'.repeat(61)])).toBeNull()
  })
  it('置き場のキーはテナントを頭に置く。基本画像は登録のたびに別の名前', () => {
    expect(shotPath('t1', 'r1', 'p1')).toBe('t1/patrols/r1/p1.jpg')
    const a = baselinePath('t1', 'p1', 'day', new Date(1000))
    const b = baselinePath('t1', 'p1', 'day', new Date(2000))
    expect(a).toBe('t1/baselines/p1/day-1000.jpg')
    expect(a).not.toBe(b)
  })
})
