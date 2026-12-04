import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getRaceRepository } from '../db/raceRepository.js'
import { resetRaceDataPersistencePolicyForTests } from '../persistence/raceDataPersistencePolicy.js'
import {
  activateEconomicOperatingProfile,
  resetEconomicOperatingProfileForTests,
} from '../runtime/economicOperatingProfile.js'
import { RaceWebSocketServer } from '../websocket/wsServer.js'
import {
  clearRecoveredRaceRuntime,
  preparePrecomputedRaceForAnnouncement,
  seedPrecomputedRace,
} from './raceEngine.js'
import { RaceState } from './raceState.js'

const originalEnv = { ...process.env }

describe('economic race startup durability barrier', () => {
  beforeEach(async () => {
    process.env = {
      ...originalEnv,
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://local/seed-failure-test',
      NINES_RACE_DATA_PERSISTENCE_ENABLED: 'true',
      NINES_FINANCIAL_RACE_LIFECYCLE_ENABLED: 'true',
      NINES_FINANCIAL_BASE_URL: 'http://financial.test',
      NINES_FINANCIAL_AUTH_KEY_ID: 'race-authority',
      NINES_FINANCIAL_AUTH_HMAC_SECRET:
        'economic-race-startup-secret-at-least-32-characters',
      NINES_RACE_HOUSE_TAKE_BPS: '1000',
    }
    await activateEconomicOperatingProfile(process.env, async () => {})
    RaceState.setCurrentSeed('seed-persistence-failure')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    clearRecoveredRaceRuntime()
    resetEconomicOperatingProfileForTests()
    resetRaceDataPersistencePolicyForTests()
    process.env = { ...originalEnv }
  })

  it('does not announce a race when durable seed persistence fails', async () => {
    vi.spyOn(getRaceRepository(), 'upsertSeededRace')
      .mockRejectedValueOnce(new Error('seed database write failed'))
    const broadcast = vi.spyOn(RaceWebSocketServer, 'broadcast').mockImplementation(() => {})

    const race = seedPrecomputedRace()
    await expect(preparePrecomputedRaceForAnnouncement(race))
      .rejects.toThrow('seed database write failed')

    expect(broadcast.mock.calls.some(([message]) =>
      (message as { type?: string }).type === 'race:info')).toBe(false)
    expect(RaceState.getPrecomputedRace()).toBeNull()
  })
})
