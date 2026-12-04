import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import raceDataPersistenceAdminRoutes from './raceDataPersistenceAdminRoutes.js'
import { resetRaceDataPersistencePolicyForTests } from '../persistence/raceDataPersistencePolicy.js'

type EnvSnapshot = NodeJS.ProcessEnv

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/admin', raceDataPersistenceAdminRoutes)
  return app
}

let savedEnv: EnvSnapshot

beforeEach(() => {
  savedEnv = { ...process.env }
  process.env.NODE_ENV = 'test'
  delete process.env.NINES_RACE_DATA_PERSISTENCE_ENABLED
  delete process.env.NINES_RACE_DATA_PERSISTENCE_ADMIN_TOKEN
  delete process.env.NINES_ADMIN_TOKEN
  delete process.env.NINES_INTERNAL_RACE_AUTHORITY_TOKEN
  delete process.env.NINES_ADMIN_CORS_ORIGINS
  resetRaceDataPersistencePolicyForTests()
})

afterEach(() => {
  process.env = savedEnv
  resetRaceDataPersistencePolicyForTests()
  vi.restoreAllMocks()
})

describe('raceDataPersistenceAdminRoutes', () => {
  it('does not expose backend health directly to browsers', async () => {
    process.env.NINES_SIMULATION_MODE = 'true'
    process.env.NINES_RACE_DATA_PERSISTENCE_ENABLED = 'false'
    process.env.NINES_RACE_DATA_PERSISTENCE_ADMIN_TOKEN = 'secret'

    const res = await request(makeApp())
      .get('/admin/health')
      .set('Origin', 'http://localhost:5173')

    expect(res.status).toBe(404)
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('does not expose browser CORS preflight for removed admin health', async () => {
    const res = await request(makeApp())
      .options('/admin/health')
      .set('Origin', 'http://127.0.0.1:5173')
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'content-type,authorization')

    expect(res.status).toBe(404)
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('does not expose race authority overview through a browser alias', async () => {
    process.env.NINES_SIMULATION_MODE = 'true'
    process.env.NINES_RACE_DATA_PERSISTENCE_ENABLED = 'false'

    const res = await request(makeApp())
      .get('/admin/race/overview')
      .set('Origin', 'http://localhost:5174')

    expect(res.status).toBe(404)
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('does not expose browser CORS preflight for race overview', async () => {
    const res = await request(makeApp())
      .options('/admin/race/overview')
      .set('Origin', 'http://127.0.0.1:5174')
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'content-type,x-api-token')

    expect(res.status).toBe(404)
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('returns the default disabled policy', async () => {
    process.env.NINES_RACE_DATA_PERSISTENCE_ADMIN_TOKEN = 'secret'
    const res = await request(makeApp()).get('/admin/race-data-persistence')
      .set('Authorization', 'Bearer secret')

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      enabled: false,
      envDefaultEnabled: false,
      source: 'env_default',
    })
  })

  it('requires bearer token when admin token is configured', async () => {
    process.env.NINES_RACE_DATA_PERSISTENCE_ADMIN_TOKEN = 'secret'

    const unauthorized = await request(makeApp()).get(
      '/admin/race-data-persistence',
    )
    const authorized = await request(makeApp())
      .get('/admin/race-data-persistence')
      .set('Authorization', 'Bearer secret')

    expect(unauthorized.status).toBe(401)
    expect(authorized.status).toBe(200)
  })

  it('updates policy and logs audit output', async () => {
    process.env.NINES_RACE_DATA_PERSISTENCE_ADMIN_TOKEN = 'secret'
    const warnSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    const res = await request(makeApp())
      .post('/admin/race-data-persistence')
      .set('Authorization', 'Bearer secret')
      .send({ enabled: true, reason: 'maintenance window complete' })

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      enabled: true,
      source: 'runtime_override',
      reason: 'maintenance window complete',
      updatedBy: 'admin_endpoint',
    })
    expect(warnSpy.mock.calls.flat().join(' ')).toContain(
      'race-data-persistence:policy-changed',
    )
  })

  it('rejects malformed POST bodies', async () => {
    process.env.NINES_RACE_DATA_PERSISTENCE_ADMIN_TOKEN = 'secret'
    const res = await request(makeApp())
      .post('/admin/race-data-persistence')
      .set('Authorization', 'Bearer secret')
      .send({ enabled: 'true' })

    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'enabled boolean is required' })
  })
})
