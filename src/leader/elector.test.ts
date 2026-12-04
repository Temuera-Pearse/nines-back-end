import { EventEmitter } from 'events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LeaderElector,
  LeadershipLostError,
  type RedisLeaseClient,
} from './elector.js'
import { assertFenceToken, StaleLeadershipFenceError } from '../db/authorityFence.js'

class FakeRedisServer {
  now = 0
  lease: string | null = null
  expiresAt = 0
  fencingToken = 0
  rejectRenewal = false

  expireIfNeeded(): void {
    if (this.lease && this.now >= this.expiresAt) this.lease = null
  }
}

class FakeRedisClient extends EventEmitter implements RedisLeaseClient {
  constructor(private readonly server: FakeRedisServer) { super() }
  async connect(): Promise<void> {}
  async quit(): Promise<void> {}

  async eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown> {
    this.server.expireIfNeeded()
    if (script.includes("redis.call('INCR'")) {
      if (this.server.lease) return 0
      const token = ++this.server.fencingToken
      this.server.lease = `${options.arguments[0]}:${token}`
      this.server.expiresAt = this.server.now + Number(options.arguments[1])
      return token
    }
    if (script.includes("redis.call('PEXPIRE'")) {
      if (this.server.rejectRenewal || this.server.lease !== options.arguments[0]) return 0
      this.server.expiresAt = this.server.now + Number(options.arguments[1])
      return 1
    }
    if (script.includes("redis.call('PTTL'")) {
      if (this.server.lease !== options.arguments[0]) return -1
      return this.server.expiresAt - this.server.now
    }
    if (script.includes("redis.call('DEL'")) {
      if (this.server.lease !== options.arguments[0]) return 0
      this.server.lease = null
      return 1
    }
    throw new Error('Unknown fake Redis script')
  }
}

function elector(
  nodeId: string,
  server: FakeRedisServer,
  activateFence: (token: number) => Promise<void> = async () => {},
): { elector: LeaderElector; client: FakeRedisClient } {
  const client = new FakeRedisClient(server)
  return {
    client,
    elector: new LeaderElector(nodeId, 'test:leader', 1, {
      clientFactory: () => client,
      activateFence,
      now: () => server.now,
      autoSchedule: false,
    }),
  }
}

const started: LeaderElector[] = []

afterEach(async () => {
  await Promise.all(started.splice(0).map((item) => item.stop()))
  vi.restoreAllMocks()
})

async function start(item: LeaderElector): Promise<void> {
  started.push(item)
  await item.start('redis://fake')
}

describe('fail-closed Redis leadership', () => {
  it('demotes immediately when Redis disconnects', async () => {
    const server = new FakeRedisServer()
    const first = elector('node-a', server)
    await start(first.elector)
    expect(first.elector.getRole()).toBe('leader')

    first.client.emit('error', new Error('connection lost'))

    expect(first.elector.getRole()).toBe('edge')
    expect(() => first.elector.requireLeadership('tick')).toThrow(LeadershipLostError)
  })

  it('rejects authority as soon as the local lease proof expires', async () => {
    const server = new FakeRedisServer()
    const first = elector('node-a', server)
    await start(first.elector)

    server.now = 1_000

    expect(first.elector.getRole()).toBe('edge')
    expect(() => first.elector.requireLeadership('tick')).toThrow(LeadershipLostError)
  })

  it('demotes on failed renewal instead of retaining a cached leader role', async () => {
    const server = new FakeRedisServer()
    const first = elector('node-a', server)
    await start(first.elector)
    server.rejectRenewal = true

    await expect(first.elector.renewIfLeader()).resolves.toBe(false)

    expect(first.elector.getRole()).toBe('edge')
  })

  it('permits only one of two competing nodes to lead', async () => {
    const server = new FakeRedisServer()
    const first = elector('node-a', server)
    const second = elector('node-b', server)

    await Promise.all([start(first.elector), start(second.elector)])

    expect([first.elector.getRole(), second.elector.getRole()].sort())
      .toEqual(['edge', 'leader'])
    expect([first.elector.getFencingToken(), second.elector.getFencingToken()]
      .filter((value) => value !== null)).toEqual([1])
  })

  it('fences a stale leader write after a successor activates a higher token', async () => {
    const server = new FakeRedisServer()
    let durableToken = 0
    const activateFence = async (token: number) => { durableToken = Math.max(durableToken, token) }
    const first = elector('node-a', server, activateFence)
    const second = elector('node-b', server, activateFence)
    await start(first.elector)
    started.push(second.elector)
    const staleToken = first.elector.getFencingToken()!

    server.now = 1_000
    await second.elector.start('redis://fake')
    expect(second.elector.getFencingToken()).toBe(2)

    const transaction = {
      query: vi.fn(async () => ({ rows: [{ fencing_token: String(durableToken) }], rowCount: 1 })),
    }
    await expect(assertFenceToken(transaction as any, staleToken, 'stale completion'))
      .rejects.toBeInstanceOf(StaleLeadershipFenceError)
    await expect(assertFenceToken(transaction as any, 2, 'current completion'))
      .resolves.toBeUndefined()
  })

  it('recovers leadership with a new fencing token after reconnection', async () => {
    const server = new FakeRedisServer()
    const first = elector('node-a', server)
    await start(first.elector)
    first.client.emit('end')
    expect(first.elector.getRole()).toBe('edge')

    server.now = 1_000
    await expect(first.elector.tryAcquire()).resolves.toBe(true)

    expect(first.elector.getRole()).toBe('leader')
    expect(first.elector.getFencingToken()).toBe(2)
  })
})
