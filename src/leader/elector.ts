import { createClient } from 'redis'
import { EventEmitter } from 'events'

export type LeaderRole = 'leader' | 'edge'

export class LeadershipLostError extends Error {
  constructor(operation: string) {
    super(`Authoritative operation rejected without a current leadership lease: ${operation}`)
    this.name = 'LeadershipLostError'
  }
}

export type RedisLeaseClient = {
  connect(): Promise<unknown>
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>
  on(event: string, listener: (...args: any[]) => void): unknown
  quit?(): Promise<unknown>
}

export type LeaderElectorOptions = Readonly<{
  clientFactory?: (url: string) => RedisLeaseClient
  activateFence?: (token: number) => Promise<void>
  now?: () => number
  autoSchedule?: boolean
}>

const ACQUIRE_SCRIPT = `
if redis.call('GET', KEYS[1]) then return 0 end
local token = redis.call('INCR', KEYS[2])
local value = ARGV[1] .. ':' .. token
local ok = redis.call('SET', KEYS[1], value, 'NX', 'PX', ARGV[2])
if ok then return token end
return 0
`

const RENEW_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('PEXPIRE', KEYS[1], ARGV[2])
`

const VERIFY_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return -1 end
return redis.call('PTTL', KEYS[1])
`

const RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`

export class LeaderElector extends EventEmitter {
  private readonly fenceKey: string
  private readonly ttlMs: number
  private readonly clientFactory: (url: string) => RedisLeaseClient
  private readonly activateFence: (token: number) => Promise<void>
  private readonly now: () => number
  private readonly autoSchedule: boolean
  private role: LeaderRole = 'edge'
  private redis: RedisLeaseClient | null = null
  private token: number | null = null
  private leaseValue: string | null = null
  private validUntilMs = 0
  private acquireTimer: NodeJS.Timeout | null = null
  private renewTimer: NodeJS.Timeout | null = null
  private expiryTimer: NodeJS.Timeout | null = null
  private stopped = false

  constructor(
    private readonly nodeId: string,
    private readonly key: string,
    ttlSec: number,
    options: LeaderElectorOptions = {},
  ) {
    super()
    if (!Number.isFinite(ttlSec) || ttlSec <= 0) {
      throw new Error('Leadership TTL must be a positive number')
    }
    this.ttlMs = Math.floor(ttlSec * 1000)
    this.fenceKey = `${key}:fence`
    this.clientFactory = options.clientFactory ?? ((url) => createClient({ url }) as RedisLeaseClient)
    this.activateFence = options.activateFence ?? (async (token) => {
      const { activateAuthoritativeFence } = await import('../db/authorityFence.js')
      await activateAuthoritativeFence(token)
    })
    this.now = options.now ?? Date.now
    this.autoSchedule = options.autoSchedule ?? true
  }

  async start(url: string): Promise<void> {
    this.stopped = false
    const client = this.clientFactory(url)
    this.redis = client
    client.on('error', () => this.demote())
    client.on('end', () => this.demote())
    client.on('reconnecting', () => this.demote())
    await client.connect()
    await this.tryAcquire()
    if (!this.autoSchedule) return

    const acquireEveryMs = Math.max(100, Math.min(3_000, Math.floor(this.ttlMs / 3)))
    const renewEveryMs = Math.max(50, Math.min(1_000, Math.floor(this.ttlMs / 3)))
    this.acquireTimer = setInterval(() => {
      if (this.role === 'edge') void this.tryAcquire()
    }, acquireEveryMs)
    this.renewTimer = setInterval(() => {
      if (this.role === 'leader') void this.renewIfLeader()
    }, renewEveryMs)
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.acquireTimer) clearInterval(this.acquireTimer)
    if (this.renewTimer) clearInterval(this.renewTimer)
    if (this.expiryTimer) clearTimeout(this.expiryTimer)
    this.acquireTimer = null
    this.renewTimer = null
    this.expiryTimer = null
    const redis = this.redis
    const leaseValue = this.leaseValue
    this.demote()
    if (redis && leaseValue) {
      await redis.eval(RELEASE_SCRIPT, {
        keys: [this.key], arguments: [leaseValue],
      }).catch(() => {})
    }
    await redis?.quit?.().catch(() => {})
    this.redis = null
  }

  revokeLeadership(): void {
    this.demote()
  }

  async tryAcquire(): Promise<boolean> {
    const redis = this.redis
    if (!redis || this.stopped || this.role === 'leader') return false
    const commandStartedAt = this.now()
    try {
      const raw = await redis.eval(ACQUIRE_SCRIPT, {
        keys: [this.key, this.fenceKey],
        arguments: [this.nodeId, String(this.ttlMs)],
      })
      const token = Number(raw)
      if (!Number.isSafeInteger(token) || token <= 0) return false

      this.token = token
      this.leaseValue = `${this.nodeId}:${token}`
      this.installLeaseProof(commandStartedAt)
      await this.activateFence(token)
      if (this.now() >= this.validUntilMs) {
        this.demote()
        return false
      }
      const verified = await this.verifyOwnership()
      if (!verified) return false
      this.setRole('leader')
      return true
    } catch {
      this.demote()
      return false
    }
  }

  async renewIfLeader(): Promise<boolean> {
    const redis = this.redis
    const leaseValue = this.leaseValue
    if (!redis || !leaseValue || !this.hasValidLease()) {
      this.demote()
      return false
    }
    const commandStartedAt = this.now()
    try {
      const renewed = Number(await redis.eval(RENEW_SCRIPT, {
        keys: [this.key], arguments: [leaseValue, String(this.ttlMs)],
      }))
      if (renewed !== 1) {
        this.demote()
        return false
      }
      this.installLeaseProof(commandStartedAt)
      return true
    } catch {
      this.demote()
      return false
    }
  }

  async revalidate(operation = 'leadership revalidation'): Promise<number> {
    if (!this.hasValidLease()) {
      this.demote()
      throw new LeadershipLostError(operation)
    }
    const verified = await this.verifyOwnership()
    if (!verified || this.token === null) throw new LeadershipLostError(operation)
    return this.token
  }

  private async verifyOwnership(): Promise<boolean> {
    const redis = this.redis
    const leaseValue = this.leaseValue
    if (!redis || !leaseValue) {
      this.demote()
      return false
    }
    const commandStartedAt = this.now()
    try {
      const remainingMs = Number(await redis.eval(VERIFY_SCRIPT, {
        keys: [this.key], arguments: [leaseValue],
      }))
      if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
        this.demote()
        return false
      }
      this.installLeaseProof(commandStartedAt, Math.min(this.ttlMs, remainingMs))
      return true
    } catch {
      this.demote()
      return false
    }
  }

  private installLeaseProof(startedAt: number, durationMs = this.ttlMs): void {
    this.validUntilMs = startedAt + Math.max(0, durationMs)
    if (this.expiryTimer) clearTimeout(this.expiryTimer)
    const delay = Math.max(0, this.validUntilMs - this.now())
    this.expiryTimer = setTimeout(() => this.demote(), delay)
  }

  private demote(): void {
    this.validUntilMs = 0
    this.token = null
    this.leaseValue = null
    if (this.expiryTimer) clearTimeout(this.expiryTimer)
    this.expiryTimer = null
    this.setRole('edge')
  }

  private setRole(role: LeaderRole): void {
    if (this.role === role) return
    this.role = role
    this.emit('role', role)
  }

  hasValidLease(): boolean {
    return this.role === 'leader' && this.token !== null && this.now() < this.validUntilMs
  }

  requireLeadership(operation: string): number {
    if (!this.hasValidLease() || this.token === null) {
      this.demote()
      throw new LeadershipLostError(operation)
    }
    return this.token
  }

  getRole(): LeaderRole {
    return this.hasValidLease() ? 'leader' : 'edge'
  }

  getFencingToken(): number | null {
    return this.hasValidLease() ? this.token : null
  }
}

let elector: LeaderElector | null = null

export function isLeaderElectionEnabled(): boolean {
  return process.env.LEADER_ELECTION === '1'
}

export async function startLeaderElection(): Promise<LeaderElector> {
  const url = process.env.REDIS_URL || 'redis://localhost:6379'
  const key = process.env.LEADER_KEY || 'nines:leader'
  const ttlSec = Number(process.env.LEADER_TTL_SEC || 15)
  const nodeId = process.env.LEADER_NODE_ID?.trim() ||
    `${process.pid}-${Math.random().toString(36).slice(2)}`
  elector = new LeaderElector(nodeId, key, ttlSec)
  await elector.start(url)
  return elector
}

export function getLeaderRole(): LeaderRole {
  return elector?.getRole() || 'edge'
}

export function requireLeadership(operation: string): number {
  if (!isLeaderElectionEnabled()) return 0
  if (!elector) throw new LeadershipLostError(operation)
  return elector.requireLeadership(operation)
}

export async function revalidateLeadership(operation: string): Promise<number> {
  if (!isLeaderElectionEnabled()) return 0
  if (!elector) throw new LeadershipLostError(operation)
  return elector.revalidate(operation)
}

export function hasValidLeadership(): boolean {
  if (!isLeaderElectionEnabled()) {
    return (process.env.BROADCAST_ROLE || 'leader') === 'leader'
  }
  return elector?.hasValidLease() ?? false
}

export async function stopLeaderElection(): Promise<void> {
  const current = elector
  elector = null
  await current?.stop()
}
