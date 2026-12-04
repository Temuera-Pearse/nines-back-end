import { describe, expect, it, vi } from 'vitest'
import { rateLimit, type RateLimitStore } from './rateLimit.js'

function response() {
  const state = { status: 200, body: undefined as unknown, headers: new Map<string,string>() }
  return { state, value: { setHeader: (key: string, value: string) => state.headers.set(key, value),
    status(code: number) { state.status = code; return this }, json(body: unknown) { state.body = body; return this },
  } as any }
}

describe('Backend shared rate limiter', () => {
  it('shares counters across middleware instances and ignores forged forwarding headers', async () => {
    const counters = new Map<string,number>()
    const store: RateLimitStore = { async increment(key) {
      const count = (counters.get(key) ?? 0) + 1; counters.set(key, count); return count } }
    const one = rateLimit({ windowMs: 60_000, max: 2, store, enabled: true, clock: () => 0 })
    const two = rateLimit({ windowMs: 60_000, max: 2, store, enabled: true, clock: () => 0 })
    const request = { socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-forwarded-for': 'attacker-controlled' } } as any
    const first = response(); const second = response(); const third = response(); const next = vi.fn()
    await one(request, first.value, next); await two(request, second.value, next)
    await one({ ...request, headers: { 'x-forwarded-for': 'rotated-forgery' } }, third.value, next)
    expect(next).toHaveBeenCalledTimes(2); expect(third.state.status).toBe(429); expect(counters.size).toBe(1)
  })

  it('fails closed when shared state is unavailable', async () => {
    const middleware = rateLimit({ windowMs: 1000, max: 1, enabled: true,
      store: { async increment() { throw new Error('redis disconnected') } } })
    const output = response(); const next = vi.fn()
    await middleware({ socket: { remoteAddress: '127.0.0.1' } } as any, output.value, next)
    expect(output.state).toMatchObject({ status: 503, body: { error: 'rate_limit_state_unavailable' } })
    expect(next).not.toHaveBeenCalled()
  })

  it('rejects process-local providers when enforcement is enabled', () => {
    const previous = process.env.RATE_LIMIT_PROVIDER; process.env.RATE_LIMIT_PROVIDER = 'memory'
    try { expect(() => rateLimit({ windowMs: 1000, max: 1, enabled: true }))
      .toThrow('requires shared Redis state') }
    finally { if (previous === undefined) delete process.env.RATE_LIMIT_PROVIDER
      else process.env.RATE_LIMIT_PROVIDER = previous }
  })
})
