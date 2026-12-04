import express from 'express'
import http from 'http'
import https from 'https'
import fs from 'fs'
import { RaceWebSocketServer } from './websocket/wsServer.js'
import { runRestartRecovery } from './recovery/restartRecovery.js'
import { startWatchdog, stopWatchdog } from './timeline/watchdog.js'
import { MasterTimeline } from './timeline/masterTimeline.js'
import { stop as stopEngine } from './race/engineLoop.js'
import { startCycleClock, stopCycleClock } from './race/cycleClock.js'
import raceRoutes from './api/raceRoutes.js'
import internalRaceAuthorityRoutes from './api/internalRaceAuthorityRoutes.js'
import { createPublicCorsMiddleware } from './api/publicCors.js'
import { startRaceAuthorityObservability } from './observability/raceAuthoritySummary.js'
import {
  EVENT_CATALOG,
  validateCatalogSymmetry,
} from './race/events/catalog.js'
import { startEdgeSubscriber } from './broadcast/edgeSubscriber.js'
import {
  isLeaderElectionEnabled,
  startLeaderElection,
  stopLeaderElection,
  type LeaderElector,
  type LeaderRole,
} from './leader/elector.js'
import { rateLimit } from './utils/rateLimit.js'
import helmet from 'helmet'
import { closePool, isDatabaseConfigured, verifyPool } from './db/pool.js'
import {
  isSimulationMode,
  simulationModeStartupMessage,
} from './runtime/simulationMode.js'
import { loadRaceLifecycleDeliveryConfig } from './financial/raceLifecycleConfig.js'
import { NinesFinancialRaceLifecycleClient } from './financial/NinesFinancialRaceLifecycleClient.js'
import { PgRaceLifecycleOutboxRepository, RaceLifecycleDeliveryWorker } from './financial/raceLifecycleOutbox.js'
import { NinesFinancialRaceResultClient } from './financial/NinesFinancialRaceResultClient.js'
import { PgRaceResultOutboxRepository, RaceResultDeliveryWorker } from './financial/raceResultOutbox.js'
import { createPlayerWagerRouter } from './api/playerWagerRoutes.js'
import { createInternalAdminRouter } from './api/internalAdminRoutes.js'
import { NinesFinancialWagerClient } from './financial/NinesFinancialWagerClient.js'
import { loadNinesFinancialWagerClientOptions } from './financial/ninesFinancialWagerConfig.js'
import { getPool } from './db/pool.js'
import {
  activateEconomicOperatingProfile,
  recordEconomicDependencyAvailable,
  recordEconomicDependencyFailure,
  revalidateEconomicDatabase,
} from './runtime/economicOperatingProfile.js'

const app = express()
const PORT = process.env.PORT || 3001
let raceLifecycleWorker: RaceLifecycleDeliveryWorker | null = null
let raceResultWorker: RaceResultDeliveryWorker | null = null
let leaderElector: LeaderElector | null = null
let authorityGeneration = 0
let authorityRetryTimer: NodeJS.Timeout | null = null

function stopAuthoritativeServices(): void {
  authorityGeneration += 1
  if (authorityRetryTimer) clearTimeout(authorityRetryTimer)
  authorityRetryTimer = null
  stopCycleClock()
  stopEngine()
  raceLifecycleWorker?.stop()
  raceResultWorker?.stop()
}

async function startAuthoritativeServices(elector?: LeaderElector): Promise<void> {
  const generation = ++authorityGeneration
  try {
    await revalidateEconomicDatabase('authority service startup')
    // Delivery workers must be live while recovery inspects incomplete durable
    // events; otherwise startup could deadlock waiting for its own outboxes.
    raceLifecycleWorker?.start()
    raceResultWorker?.start()
    await runRestartRecovery()
    if (generation !== authorityGeneration || elector?.getRole() === 'edge') return
    startCycleClock()
  } catch (error) {
    stopAuthoritativeServices()
    elector?.revokeLeadership()
    console.error(`Leader recovery failed closed: ${String(error)}`)
    if (!elector) {
      const retryGeneration = authorityGeneration
      authorityRetryTimer = setTimeout(() => {
        authorityRetryTimer = null
        if (retryGeneration === authorityGeneration) {
          void startAuthoritativeServices()
        }
      }, 1_000)
    }
  }
}

function handleLeaderRole(role: LeaderRole, elector: LeaderElector): void {
  RaceWebSocketServer.setRole(role)
  if (role === 'edge') {
    stopAuthoritativeServices()
    return
  }
  void startAuthoritativeServices(elector)
}

// Middleware
app.use(express.json())
app.use(
  helmet({
    crossOriginResourcePolicy: false,
    contentSecurityPolicy: false,
  }),
)
app.use(createPublicCorsMiddleware())
// Basic API rate limit (optional)
app.use(rateLimit({ windowMs: 10000, max: 200 }))

// Routes
app.use('/race', raceRoutes)
app.use('/internal/race-authority', internalRaceAuthorityRoutes)
if (process.env.NINES_API_ADMIN_BFF_ENABLED === '1') {
  const environment = process.env.NODE_ENV ?? 'development'
  if (environment !== 'development' && environment !== 'test' && environment !== 'production') {
    throw new Error('NODE_ENV must be development, test, or production')
  }
  const apiKeyId = process.env.NINES_API_AUTH_KEY_ID?.trim()
  const apiSecret = process.env.NINES_API_AUTH_HMAC_SECRET?.trim()
  if (!apiKeyId || !apiSecret || apiSecret.length < 32) {
    throw new Error('Admin BFF requires NINES_API_AUTH_KEY_ID and NINES_API_AUTH_HMAC_SECRET')
  }
  app.use(createInternalAdminRouter({ environment, apiKeyId, apiSecret }))
}

if (process.env.NINES_API_PLAYER_WAGER_ENABLED === '1') {
  const environment = process.env.NODE_ENV ?? 'development'
  if (environment !== 'development' && environment !== 'test' && environment !== 'production') {
    throw new Error('NODE_ENV must be development, test, or production')
  }
  const apiKeyId = process.env.NINES_API_AUTH_KEY_ID?.trim()
  const apiSecret = process.env.NINES_API_AUTH_HMAC_SECRET?.trim()
  if (!apiKeyId || !apiSecret || apiSecret.length < 32) {
    throw new Error('Player wager gateway requires NINES_API_AUTH_KEY_ID and NINES_API_AUTH_HMAC_SECRET')
  }
  app.use(createPlayerWagerRouter({
    environment,
    apiKeyId,
    apiSecret,
    database: getPool(),
    financialClient: new NinesFinancialWagerClient(
      loadNinesFinancialWagerClientOptions(environment),
    ),
  }))
}

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'healthy', timestamp: new Date().toISOString() })
})

// Create server (HTTPS if certs configured)
let server: http.Server | https.Server
const TLS_KEY_PATH = process.env.TLS_KEY_PATH
const TLS_CERT_PATH = process.env.TLS_CERT_PATH
if (TLS_KEY_PATH && TLS_CERT_PATH) {
  try {
    const key = fs.readFileSync(TLS_KEY_PATH)
    const cert = fs.readFileSync(TLS_CERT_PATH)
    server = https.createServer({ key, cert }, app)
    console.log('HTTPS enabled')
  } catch (e) {
    console.warn(`HTTPS setup failed, falling back to HTTP: ${String(e)}`)
    server = http.createServer(app)
  }
} else {
  server = http.createServer(app)
}

// Initialize WebSocket server
RaceWebSocketServer.init(server)

// Optional edge subscriber (fan-in from bus)
if (process.env.EDGE_SUBSCRIBER === '1') {
  startEdgeSubscriber().catch((e) =>
    console.warn(`Edge subscriber failed to start: ${String(e)}`),
  )
}

// Validate event catalog symmetry for conflicts (warning-only)
const asym = validateCatalogSymmetry(EVENT_CATALOG)
if (asym.length > 0) {
  console.warn(`Event catalog asymmetry detected: ${JSON.stringify(asym)}`)
}

if (isSimulationMode()) {
  console.warn(simulationModeStartupMessage())
}

async function startServer(): Promise<void> {
  try {
    const environment = process.env.NODE_ENV ?? 'development'
    if (environment !== 'development' && environment !== 'test' && environment !== 'production') {
      throw new Error('NODE_ENV must be development, test, or production')
    }
    const lifecycleConfig = loadRaceLifecycleDeliveryConfig(environment)
    await activateEconomicOperatingProfile(process.env, verifyPool)
    if (lifecycleConfig.enabled) {
      if (!isDatabaseConfigured() || !lifecycleConfig.baseUrl || !lifecycleConfig.keyId ||
          !lifecycleConfig.secret) {
        throw new Error('Race lifecycle delivery requires durable race persistence and Financial credentials')
      }
      raceLifecycleWorker = new RaceLifecycleDeliveryWorker(
        new PgRaceLifecycleOutboxRepository(),
        new NinesFinancialRaceLifecycleClient({
          baseUrl: lifecycleConfig.baseUrl, environment, keyId: lifecycleConfig.keyId,
          secret: lifecycleConfig.secret, timeoutMs: lifecycleConfig.timeoutMs,
          maxAttempts: lifecycleConfig.maxAttempts,
        }),
        lifecycleConfig.pollIntervalMs,
        () => new Date(),
        {
          delivered: () => recordEconomicDependencyAvailable('lifecycle_delivery'),
          failed: (error) => recordEconomicDependencyFailure('lifecycle_delivery', error),
          storageAvailable: () => recordEconomicDependencyAvailable('database'),
          storageFailed: (error) => recordEconomicDependencyFailure('database', error),
        },
      )
      raceResultWorker = new RaceResultDeliveryWorker(
        new PgRaceResultOutboxRepository(),
        new NinesFinancialRaceResultClient({
          baseUrl: lifecycleConfig.baseUrl, environment, keyId: lifecycleConfig.keyId,
          secret: lifecycleConfig.secret, timeoutMs: lifecycleConfig.timeoutMs,
          maxAttempts: lifecycleConfig.maxAttempts,
        }),
        lifecycleConfig.pollIntervalMs,
        () => new Date(),
        {
          delivered: () => recordEconomicDependencyAvailable('result_delivery'),
          failed: (error) => recordEconomicDependencyFailure('result_delivery', error),
          storageAvailable: () => recordEconomicDependencyAvailable('database'),
          storageFailed: (error) => recordEconomicDependencyFailure('database', error),
        },
      )
    }

    startWatchdog()
    startRaceAuthorityObservability()
    if (isLeaderElectionEnabled()) {
      leaderElector = await startLeaderElection()
      leaderElector.on('role', (role: LeaderRole) => {
        handleLeaderRole(role, leaderElector!)
      })
      handleLeaderRole(leaderElector.getRole(), leaderElector)
    } else {
      // Recovery is a startup barrier: no lifecycle tick or engine tick may run
      // until every unresolved durable race has been reconciled.
      await startAuthoritativeServices()
    }
  } catch (e) {
    console.error(`Server startup verification failed: ${String(e)}`)
    process.exit(1)
  }

  server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`)
    console.log(`WebSocket server ready`)
    console.log(`Engine loop started`)
  })
}

void startServer()

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('SIGTERM received, shutting down gracefully')
  stopWatchdog()
  stopCycleClock()
  stopEngine()
  raceLifecycleWorker?.stop()
  raceResultWorker?.stop()
  MasterTimeline.shutdown()
  void stopLeaderElection()
  server.close(() => {
    void closePool().finally(() => {
      console.log('Server closed')
      process.exit(0)
    })
  })
})

process.on('SIGINT', () => {
  console.log('SIGINT received, shutting down gracefully')
  stopWatchdog()
  stopCycleClock()
  stopEngine()
  raceLifecycleWorker?.stop()
  raceResultWorker?.stop()
  MasterTimeline.shutdown()
  void stopLeaderElection()
  server.close(() => {
    void closePool().finally(() => {
      console.log('Server closed')
      process.exit(0)
    })
  })
})
