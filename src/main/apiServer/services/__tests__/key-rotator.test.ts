import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { __resetKeyRotatorState, KeyCooldownReason, KeyRotator } from '../key-rotator'

describe('KeyRotator', () => {
  beforeEach(() => {
    __resetKeyRotatorState()
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    __resetKeyRotatorState()
  })

  it('returns the only key when single key', () => {
    const r = new KeyRotator('p1', 'k1')
    expect(r.getCurrent()).toBe('k1')
    expect(r.next()).toBe(null) // no further key
  })

  it('rotates among multiple keys', () => {
    const r = new KeyRotator('p1', 'k1,k2,k3')
    expect(r.getCurrent()).toBe('k1')
    expect(r.next()).toBe('k2')
    expect(r.next()).toBe('k3')
    expect(r.next()).toBe(null) // exhausted
  })

  it('skips keys in cooldown', () => {
    const r = new KeyRotator('p1', 'k1,k2,k3')
    r.markFailed('k2', KeyCooldownReason.RateLimit) // 60s
    expect(r.getCurrent()).toBe('k1')
    expect(r.next()).toBe('k3') // skip k2
    expect(r.next()).toBe(null)
  })

  it('resumes cooled-down key after TTL', () => {
    const r = new KeyRotator('p1', 'k1,k2')
    r.markFailed('k1', KeyCooldownReason.RateLimit) // 60s
    expect(r.getCurrent()).toBe('k2')
    vi.advanceTimersByTime(61_000)
    const r2 = new KeyRotator('p1', 'k1,k2') // new instance shares state via static map
    expect(r2.getCurrent()).toBe('k1') // k1 has recovered
  })

  it('forbidden cooldown is 5 min', () => {
    const r = new KeyRotator('p1', 'k1,k2')
    r.markFailed('k1', KeyCooldownReason.Forbidden)
    vi.advanceTimersByTime(60_000)
    const r2 = new KeyRotator('p1', 'k1,k2')
    expect(r2.getCurrent()).toBe('k2') // still cooling
    vi.advanceTimersByTime(4 * 60_000 + 1_000)
    const r3 = new KeyRotator('p1', 'k1,k2')
    expect(r3.getCurrent()).toBe('k1')
  })

  it('markSuccess clears cooldown for that key', () => {
    const r = new KeyRotator('p1', 'k1,k2')
    r.markFailed('k1', KeyCooldownReason.RateLimit)
    r.markSuccess('k1') // proactively cleared
    const r2 = new KeyRotator('p1', 'k1,k2')
    expect(r2.getCurrent()).toBe('k1')
  })

  it('isExhausted true when all keys cooling down', () => {
    const r = new KeyRotator('p1', 'k1,k2')
    r.markFailed('k1', KeyCooldownReason.RateLimit)
    r.markFailed('k2', KeyCooldownReason.RateLimit)
    expect(r.isExhausted()).toBe(true)
    expect(r.getCurrent()).toBe(null)
  })

  it('handles empty / undefined apiKey', () => {
    const r = new KeyRotator('p1', '')
    expect(r.getCurrent()).toBe('')
    expect(r.isExhausted()).toBe(false) // empty is treated as "no auth needed"
    expect(r.next()).toBe(null)
  })

  it('handles undefined apiKey', () => {
    const r = new KeyRotator('p1', undefined)
    expect(r.getCurrent()).toBe('')
    expect(r.isExhausted()).toBe(false)
  })

  it('isolates cooldown state per provider', () => {
    const r1 = new KeyRotator('p1', 'k1')
    const r2 = new KeyRotator('p2', 'k1')
    r1.markFailed('k1', KeyCooldownReason.Forbidden)
    expect(r1.isExhausted()).toBe(true)
    expect(r2.getCurrent()).toBe('k1') // p2's k1 is independent
  })

  it('trims whitespace and ignores empty entries', () => {
    const r = new KeyRotator('p1', ' k1 , , k2 ')
    expect(r.getCurrent()).toBe('k1')
    expect(r.next()).toBe('k2')
    expect(r.next()).toBe(null)
  })
})
