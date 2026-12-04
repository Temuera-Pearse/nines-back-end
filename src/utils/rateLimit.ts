import { createHash } from 'node:crypto'
import type { Request, Response, NextFunction } from 'express'
import { createClient } from 'redis'

export interface RateLimitStore {
  increment(key: string, windowMs: number): Promise<number>
}

export function createRedisRateLimitStore(url: string): RateLimitStore & { close(): Promise<void> } {
  let client: ReturnType<typeof createClient> | null = null
  let connecting: Promise<ReturnType<typeof createClient>> | null = null
  async function connection() {
    if (client?.isReady) return client
    if (connecting) return connecting
    connecting = (async () => {
      const candidate = createClient({ url }); candidate.on('error', () => undefined)
      await candidate.connect()
      if (!candidate.isReady) throw new Error('Redis rate-limit state is uncertain')
      client = candidate; return candidate
    })()
    try { return await connecting } finally { connecting = null }
  }
  return { async increment(key, windowMs) {
      const redis = await connection()
      const value = await redis.sendCommand(['EVAL',
        "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]) end; return n",
        '1', key, String(windowMs)])
      const count = Number(value)
      if (!Number.isSafeInteger(count) || count < 1) throw new Error('Invalid Redis rate-limit response')
      return count
    },
    async close() { if (client?.isOpen) await client.quit(); client = null },
  }
}

const redisStore = createRedisRateLimitStore(process.env.REDIS_URL || 'redis://localhost:6379')

export function rateLimit(opts: { windowMs: number; max: number; store?: RateLimitStore;
  enabled?: boolean; clock?: () => number }) {
  if (!Number.isInteger(opts.windowMs) || opts.windowMs < 1 || !Number.isInteger(opts.max) || opts.max < 1) {
    throw new Error('Invalid rate-limit configuration')
  }
  const enabled = opts.enabled ?? (process.env.RATE_LIMIT === '1' || process.env.NODE_ENV === 'production')
  const provider = (process.env.RATE_LIMIT_PROVIDER || 'redis').toLowerCase()
  if (enabled && !opts.store && provider !== 'redis') {
    throw new Error('Enabled Backend rate limiting requires shared Redis state')
  }
  const store = opts.store ?? redisStore
  const clock = opts.clock ?? Date.now
  return async function (req: Request, res: Response, next: NextFunction) {
    if (!enabled) { next(); return }
    const peer = req.socket.remoteAddress ?? 'unknown-peer'
    const bucket = Math.floor(clock() / opts.windowMs)
    const actorKey = createHash('sha256').update(`NINES-BACKEND-RATE-V1\n${peer}`).digest('hex')
    try {
      const count = await store.increment(`rl:${actorKey}:${bucket}`, opts.windowMs)
      if (count > opts.max) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil(opts.windowMs / 1000))))
        res.status(429).json({ error: 'rate_limited' }); return
      }
      next()
    } catch {
      res.status(503).json({ error: 'rate_limit_state_unavailable' })
    }
  }
}
