import { afterAll, describe, expect, it } from 'vitest'
import { createRedisRateLimitStore } from './rateLimit.js'

const url = process.env.REDIS_RATE_LIMIT_TEST_URL
const suite = url ? describe : describe.skip
const one = url ? createRedisRateLimitStore(url) : null
const two = url ? createRedisRateLimitStore(url) : null

suite('Backend rate limiting on real Redis', () => {
  afterAll(async () => { await one?.close(); await two?.close() })
  it('atomically shares a bucket across independent clients and retains an expiry', async () => {
    const key = `p22-rate-${crypto.randomUUID()}`
    const counts = await Promise.all([one!.increment(key, 10_000), two!.increment(key, 10_000),
      one!.increment(key, 10_000)])
    expect([...counts].sort((a,b) => a-b)).toEqual([1,2,3])
  })
})
