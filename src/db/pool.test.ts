import { EventEmitter } from 'node:events'
import type { PoolClient } from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { closePool, initPool } from './pool.js'
import { resetRaceDataPersistencePolicyForTests } from '../persistence/raceDataPersistencePolicy.js'

describe('race database pool outage handling', () => {
  afterEach(async () => {
    await closePool()
    resetRaceDataPersistencePolicyForTests()
    delete process.env.DATABASE_URL
    delete process.env.NINES_RACE_DATA_PERSISTENCE_ENABLED
  })

  it('handles idle-client errors without terminating the authority process', () => {
    process.env.DATABASE_URL = 'postgresql://localhost/nines_pool_error_test'
    process.env.NINES_RACE_DATA_PERSISTENCE_ENABLED = 'true'
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const pool = initPool()
    const error = new Error('temporary PostgreSQL outage')

    expect(pool).not.toBeNull()
    expect(() => pool!.emit('error', error, {} as never)).not.toThrow()
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('temporary PostgreSQL outage'))
    stderr.mockRestore()
  })

  it('handles checked-out client errors and fails economic authority closed', () => {
    process.env.DATABASE_URL = 'postgresql://localhost/nines_client_error_test'
    process.env.NINES_RACE_DATA_PERSISTENCE_ENABLED = 'true'
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const pool = initPool()
    const client = new EventEmitter() as PoolClient
    const error = new Error('checked-out connection terminated')

    expect(pool).not.toBeNull()
    pool!.emit('connect', client)
    expect(() => client.emit('error', error)).not.toThrow()
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(error.message))
    stderr.mockRestore()
  })
})
