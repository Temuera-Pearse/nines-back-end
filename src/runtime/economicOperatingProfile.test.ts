import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  resetRaceDataPersistencePolicyForTests,
  setRaceDataPersistenceEnabled,
} from '../persistence/raceDataPersistencePolicy.js'
import {
  EconomicDependencyUnavailableError,
  UnsafeEconomicConfigurationError,
  activateEconomicOperatingProfile,
  assertEconomicOperationReady,
  getEconomicReadinessSnapshot,
  loadEconomicOperatingProfile,
  recordEconomicDependencyAvailable,
  recordEconomicDependencyFailure,
  resetEconomicOperatingProfileForTests,
  revalidateEconomicOperationReady,
} from './economicOperatingProfile.js'

const originalEnv = { ...process.env }
const secret = 'economic-profile-test-secret-at-least-32-characters'

function economicEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://local/economic-profile-test',
    NINES_RACE_DATA_PERSISTENCE_ENABLED: 'true',
    NINES_FINANCIAL_RACE_LIFECYCLE_ENABLED: 'true',
    NINES_FINANCIAL_BASE_URL: 'http://financial.test',
    NINES_FINANCIAL_AUTH_KEY_ID: 'race-authority',
    NINES_FINANCIAL_AUTH_HMAC_SECRET: secret,
    NINES_RACE_HOUSE_TAKE_BPS: '1000',
    ...overrides,
  }
}

afterEach(() => {
  process.env = { ...originalEnv }
  resetRaceDataPersistencePolicyForTests()
  resetEconomicOperatingProfileForTests()
})

describe('fail-closed economic operating profile', () => {
  it('rejects economic startup when persistence is disabled', () => {
    expect(() => loadEconomicOperatingProfile(economicEnv({
      NINES_RACE_DATA_PERSISTENCE_ENABLED: 'false',
    }))).toThrowError(UnsafeEconomicConfigurationError)
  })

  it('rejects economic startup without a durable database', () => {
    expect(() => loadEconomicOperatingProfile(economicEnv({ DATABASE_URL: '' })))
      .toThrow('requires DATABASE_URL')
  })

  it('fails startup when the configured database is unavailable', async () => {
    await expect(activateEconomicOperatingProfile(
      economicEnv(),
      async () => { throw new Error('database offline') },
    )).rejects.toThrowError(EconomicDependencyUnavailableError)
    expect(getEconomicReadinessSnapshot()).toMatchObject({
      ready: false,
      failures: { database: 'database offline' },
    })
  })

  it('refuses to disable persistence after economic activation', async () => {
    process.env = economicEnv()
    await activateEconomicOperatingProfile(process.env, async () => {})
    expect(() => setRaceDataPersistenceEnabled({ enabled: false }))
      .toThrow('cannot be disabled while economic mode is active')
  })

  it('keeps simulation isolated from lifecycle delivery and player wagers', () => {
    expect(loadEconomicOperatingProfile({
      NODE_ENV: 'test', NINES_SIMULATION_MODE: 'true',
    })).toMatchObject({ mode: 'simulation', persistenceRequired: false })
    expect(() => loadEconomicOperatingProfile({
      NODE_ENV: 'test', NINES_SIMULATION_MODE: 'true',
      NINES_FINANCIAL_RACE_LIFECYCLE_ENABLED: 'true',
    })).toThrow('Simulation mode cannot enable')
    expect(() => loadEconomicOperatingProfile({
      NODE_ENV: 'test', NINES_SIMULATION_MODE: 'true',
      NINES_API_PLAYER_WAGER_ENABLED: '1',
    })).toThrow('Simulation mode cannot enable')
  })

  it('halts on delivery failure and resumes only after dependency recovery', async () => {
    process.env = economicEnv()
    const verifyDatabase = vi.fn().mockResolvedValue(undefined)
    await activateEconomicOperatingProfile(process.env, verifyDatabase)

    recordEconomicDependencyFailure('lifecycle_delivery', new Error('Financial offline'))
    expect(() => assertEconomicOperationReady('announce race'))
      .toThrow('lifecycle_delivery is unavailable')

    recordEconomicDependencyAvailable('lifecycle_delivery')
    expect(() => assertEconomicOperationReady('announce race')).not.toThrow()

    recordEconomicDependencyFailure('result_delivery', new Error('result endpoint offline'))
    expect(() => assertEconomicOperationReady('next lifecycle tick'))
      .toThrow('result_delivery is unavailable')
    recordEconomicDependencyAvailable('result_delivery')

    verifyDatabase.mockRejectedValueOnce(new Error('connection lost'))
    await expect(revalidateEconomicOperationReady('lifecycle tick'))
      .rejects.toThrow('Database revalidation failed')
    expect(() => assertEconomicOperationReady('authoritative tick'))
      .toThrow('database is unavailable')

    verifyDatabase.mockResolvedValue(undefined)
    await expect(revalidateEconomicOperationReady('lifecycle tick')).resolves.toBeUndefined()
    expect(() => assertEconomicOperationReady('authoritative tick')).not.toThrow()
  })
})
