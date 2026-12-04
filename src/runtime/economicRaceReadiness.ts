import { getOptionalPool } from '../db/pool.js'
import {
  EconomicDependencyUnavailableError,
  isEconomicModeActive,
  recordEconomicDependencyAvailable,
  recordEconomicDependencyFailure,
} from './economicOperatingProfile.js'

async function requireDatabase(operation: string) {
  const pool = getOptionalPool()
  if (!pool) throw new EconomicDependencyUnavailableError(`Database is unavailable for ${operation}`)
  return pool
}

async function queryDeliveredEvidence(
  operation: string,
  sql: string,
  raceId: string,
): Promise<boolean> {
  try {
    const pool = await requireDatabase(operation)
    const result = await pool.query<{ delivered: boolean }>(sql, [raceId])
    recordEconomicDependencyAvailable('database')
    return Boolean(result.rows[0]?.delivered)
  } catch (error) {
    recordEconomicDependencyFailure('database', error)
    if (error instanceof EconomicDependencyUnavailableError) throw error
    throw new EconomicDependencyUnavailableError(
      `Database is unavailable for ${operation}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

export async function assertRaceAnnouncementReady(raceId: string): Promise<void> {
  if (!isEconomicModeActive()) return
  const delivered = await queryDeliveredEvidence('race announcement', `
      select exists(
        select 1 from race_lifecycle_outbox
         where race_id=$1 and lifecycle_sequence=1 and delivered_at is not null
      ) as delivered`, raceId)
  if (!delivered) {
    throw new EconomicDependencyUnavailableError(
      `Race ${raceId} lifecycle-open evidence is not durably delivered`,
    )
  }
}

export async function assertRaceStartReady(raceId: string): Promise<void> {
  if (!isEconomicModeActive()) return
  const delivered = await queryDeliveredEvidence('race start', `
    select exists(
      select 1 from race_lifecycle_outbox
       where race_id=$1 and lifecycle_sequence=2 and delivered_at is not null
    ) as delivered`, raceId)
  if (!delivered) {
    throw new EconomicDependencyUnavailableError(
      `Race ${raceId} lifecycle-close evidence is not durably delivered`,
    )
  }
}

export async function assertRaceReleaseReady(raceId: string): Promise<void> {
  if (!isEconomicModeActive()) return
  const delivered = await queryDeliveredEvidence('race release', `
    select exists(
      select 1 from race_result_outbox
       where race_id=$1 and delivered_at is not null and terminal_at is null
    ) as delivered`, raceId)
  if (!delivered) {
    throw new EconomicDependencyUnavailableError(
      `Race ${raceId} result is not durably delivered`,
    )
  }
}
