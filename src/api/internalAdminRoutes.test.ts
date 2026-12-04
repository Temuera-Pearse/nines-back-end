import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { hashCanonicalJson } from '../financial/ninesPlaceBetContract.js'
import { signServiceMessage } from '../financial/serviceMessageAuthentication.js'
import { createInternalAdminRouter, INTERNAL_RACE_OVERVIEW_PATH } from './internalAdminRoutes.js'

const secret = 'backend-admin-boundary-secret-123456789012'
const now = new Date('2026-11-10T00:00:00.000Z')
function signedHeaders(signingSecret = secret) {
  const serviceId = 'nines-api', keyId = 'api-backend-v1', requestId = randomUUID()
  const sentAt = now.toISOString(), contentHash = hashCanonicalJson(null)
  return { 'x-nines-service-id': serviceId, 'x-nines-key-id': keyId,
    'x-nines-request-id': requestId, 'x-nines-sent-at': sentAt,
    'x-nines-content-sha256': contentHash,
    'x-nines-signature': signServiceMessage({ method: 'GET', path: INTERNAL_RACE_OVERVIEW_PATH,
      environment: 'test', serviceId, keyId, requestId, sentAt, contentHash, secret: signingSecret }) }
}
function app() {
  const instance = express()
  instance.use(createInternalAdminRouter({ environment: 'test', apiKeyId: 'api-backend-v1',
    apiSecret: secret, clock: () => now, getOverview: async () => ({ server: { serviceName: 'nines-back-end' } }) as never }))
  return instance
}
describe('Backend internal Admin BFF boundary', () => {
  it('rejects missing and invalid HMAC authentication', async () => {
    expect((await request(app()).get(INTERNAL_RACE_OVERVIEW_PATH)).status).toBe(403)
    expect((await request(app()).get(INTERNAL_RACE_OVERVIEW_PATH)
      .set(signedHeaders('incorrect-backend-secret-123456789012'))).status).toBe(403)
  })
  it('returns the overview only to authenticated nines-api', async () => {
    const response = await request(app()).get(INTERNAL_RACE_OVERVIEW_PATH).set(signedHeaders())
    expect(response.status).toBe(200)
    expect(response.body.server.serviceName).toBe('nines-back-end')
  })
})
