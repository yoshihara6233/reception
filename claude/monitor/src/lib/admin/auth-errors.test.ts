import { describe, expect, it } from 'vitest'
import { isEmailExists } from './auth-errors'

describe('isEmailExists (同じメールのアカウントがある)', () => {
  it('Supabase の code と原文で見分ける', () => {
    expect(isEmailExists({ code: 'email_exists', status: 422, message: '' })).toBe(true)
    expect(isEmailExists({ message: 'A user with this email address has already been registered' })).toBe(true)
    expect(isEmailExists({ code: 'user_already_exists' })).toBe(true)
  })
  it('ほかの失敗は別扱い', () => {
    expect(isEmailExists({ code: 'weak_password', message: 'Password is too weak' })).toBe(false)
    expect(isEmailExists(null)).toBe(false)
  })
})
