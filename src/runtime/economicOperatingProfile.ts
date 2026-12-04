import { isRaceDataPersistenceEnabled } from '../persistence/raceDataPersistencePolicy.js'
import { loadRaceLifecycleDeliveryConfig } from '../financial/raceLifecycleConfig.js'
import type { WagerEnvironment } from '../financial/ninesPlaceBetContract.js'

export type EconomicOperatingMode = 'economic' | 'simulation'
export type EconomicDependency = 'database' | 'lifecycle_delivery' | 'result_delivery'

export type EconomicOperatingProfile = Readonly<{
  mode: EconomicOperatingMode
  environment: WagerEnvironment
  persistenceRequired: boolean
  lifecycleDeliveryRequired: boolean
  resultDeliveryRequired: boolean
}>

export class UnsafeEconomicConfigurationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeEconomicConfigurationError'
  }
}

export class EconomicDependencyUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EconomicDependencyUnavailableError'
  }
}

type RuntimeState = {
  profile: EconomicOperatingProfile | null
  failures: Partial<Record<EconomicDependency, string>>
  verifyDatabase: (() => Promise<void>) | null
}

const runtime: RuntimeState = { profile: null, failures: {}, verifyDatabase: null }

function environment(source: NodeJS.ProcessEnv): WagerEnvironment {
  const value = source.NODE_ENV ?? 'development'
  if (value !== 'development' && value !== 'test' && value !== 'production') {
    throw new UnsafeEconomicConfigurationError('NODE_ENV must be development, test, or production')
  }
  return value
}

export function loadEconomicOperatingProfile(
  source: NodeJS.ProcessEnv = process.env,
): EconomicOperatingProfile {
  const nextEnvironment = environment(source)
  const simulation = source.NINES_SIMULATION_MODE === 'true'
  const lifecycleEnabled = source.NINES_FINANCIAL_RACE_LIFECYCLE_ENABLED === 'true'
  const wagerGatewayEnabled = source.NINES_API_PLAYER_WAGER_ENABLED === '1'

  if (simulation) {
    if (lifecycleEnabled || wagerGatewayEnabled) {
      throw new UnsafeEconomicConfigurationError(
        'Simulation mode cannot enable Financial lifecycle delivery or the player wager gateway',
      )
    }
    return Object.freeze({
      mode: 'simulation', environment: nextEnvironment,
      persistenceRequired: false, lifecycleDeliveryRequired: false,
      resultDeliveryRequired: false,
    })
  }

  if (source.NINES_RACE_DATA_PERSISTENCE_ENABLED !== 'true') {
    throw new UnsafeEconomicConfigurationError(
      'Economic mode requires NINES_RACE_DATA_PERSISTENCE_ENABLED=true',
    )
  }
  if (!source.DATABASE_URL?.trim()) {
    throw new UnsafeEconomicConfigurationError('Economic mode requires DATABASE_URL')
  }
  if (!lifecycleEnabled) {
    throw new UnsafeEconomicConfigurationError(
      'Economic mode requires NINES_FINANCIAL_RACE_LIFECYCLE_ENABLED=true for lifecycle and result delivery',
    )
  }
  // Validates credentials, transport policy, explicit house policy, and retry settings.
  loadRaceLifecycleDeliveryConfig(nextEnvironment, source)
  return Object.freeze({
    mode: 'economic', environment: nextEnvironment,
    persistenceRequired: true, lifecycleDeliveryRequired: true,
    resultDeliveryRequired: true,
  })
}

export async function activateEconomicOperatingProfile(
  source: NodeJS.ProcessEnv = process.env,
  verifyDatabase: () => Promise<void>,
): Promise<EconomicOperatingProfile> {
  const profile = loadEconomicOperatingProfile(source)
  runtime.profile = profile
  runtime.failures = {}
  runtime.verifyDatabase = profile.mode === 'economic' ? verifyDatabase : null
  if (profile.mode === 'economic') {
    try {
      await verifyDatabase()
    } catch (error) {
      recordEconomicDependencyFailure('database', error)
      throw new EconomicDependencyUnavailableError(
        `Economic database verification failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return profile
}

export function getEconomicOperatingProfile(): EconomicOperatingProfile | null {
  return runtime.profile
}

export function isEconomicModeActive(): boolean {
  return runtime.profile?.mode === 'economic'
}

export function recordEconomicDependencyFailure(
  dependency: EconomicDependency,
  error: unknown,
): void {
  if (!isEconomicModeActive()) return
  runtime.failures[dependency] = error instanceof Error ? error.message : String(error)
}

export function recordEconomicDependencyAvailable(dependency: EconomicDependency): void {
  if (!isEconomicModeActive()) return
  delete runtime.failures[dependency]
}

export function assertEconomicOperationReady(operation: string): void {
  const profile = runtime.profile
  // Unit-level engine tests do not boot the server. Every real server path must
  // activate a profile before its authority services are started.
  if (!profile) {
    if (process.env.NODE_ENV === 'test') return
    throw new UnsafeEconomicConfigurationError(
      `Economic operating profile was not activated before ${operation}`,
    )
  }
  if (profile.mode === 'simulation') return
  if (!isRaceDataPersistenceEnabled()) {
    throw new EconomicDependencyUnavailableError(
      `Durable race persistence became unavailable before ${operation}`,
    )
  }
  const failure = Object.entries(runtime.failures)[0]
  if (failure) {
    throw new EconomicDependencyUnavailableError(
      `${failure[0]} is unavailable before ${operation}: ${failure[1]}`,
    )
  }
}

/** Revalidate the durable store without masking delivery workers that must recover. */
export async function revalidateEconomicDatabase(operation: string): Promise<void> {
  if (!runtime.profile || !isEconomicModeActive()) {
    assertEconomicOperationReady(operation)
    return
  }
  if (!isRaceDataPersistenceEnabled()) {
    assertEconomicOperationReady(operation)
  }
  try {
    await runtime.verifyDatabase?.()
    recordEconomicDependencyAvailable('database')
  } catch (error) {
    recordEconomicDependencyFailure('database', error)
    throw new EconomicDependencyUnavailableError(
      `Database revalidation failed before ${operation}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/** Revalidate the durable store at the 1 Hz lifecycle boundary. */
export async function revalidateEconomicOperationReady(operation: string): Promise<void> {
  await revalidateEconomicDatabase(operation)
  assertEconomicOperationReady(operation)
}

export function getEconomicReadinessSnapshot(): Readonly<{
  profile: EconomicOperatingProfile | null
  ready: boolean
  failures: Readonly<Partial<Record<EconomicDependency, string>>>
}> {
  let ready = true
  try { assertEconomicOperationReady('readiness check') } catch { ready = false }
  return { profile: runtime.profile, ready, failures: { ...runtime.failures } }
}

export function resetEconomicOperatingProfileForTests(): void {
  runtime.profile = null
  runtime.failures = {}
  runtime.verifyDatabase = null
}
