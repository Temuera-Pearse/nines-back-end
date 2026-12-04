import { Router, type Request } from 'express'
import { hashCanonicalJson } from '../financial/ninesPlaceBetContract.js'
import { verifyServiceMessage } from '../financial/serviceMessageAuthentication.js'
import { getRaceAuthoritySummary } from '../observability/raceAuthoritySummary.js'

export const INTERNAL_RACE_OVERVIEW_PATH = '/internal/v1/admin/race/overview'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function header(request: Request, name: string): string {
  return request.header(name)?.trim() ?? ''
}

export function createInternalAdminRouter(options: {
  environment: 'development' | 'test' | 'production'
  apiKeyId: string
  apiSecret: string
  clock?: () => Date
  getOverview?: typeof getRaceAuthoritySummary
}): Router {
  if (!options.apiKeyId || options.apiSecret.length < 32) {
    throw new Error('Admin BFF boundary requires API HMAC credentials')
  }
  const router = Router()
  const clock = options.clock ?? (() => new Date())
  const overview = options.getOverview ?? getRaceAuthoritySummary
  router.get(INTERNAL_RACE_OVERVIEW_PATH, async (request, response) => {
    const serviceId = header(request, 'x-nines-service-id')
    const keyId = header(request, 'x-nines-key-id')
    const requestId = header(request, 'x-nines-request-id')
    const sentAt = header(request, 'x-nines-sent-at')
    const contentHash = header(request, 'x-nines-content-sha256')
    const signature = header(request, 'x-nines-signature')
    const sentAtMs = Date.parse(sentAt)
    if (serviceId !== 'nines-api' || keyId !== options.apiKeyId || !UUID.test(requestId) ||
        !Number.isFinite(sentAtMs) || Math.abs(clock().getTime() - sentAtMs) > 300_000 ||
        contentHash !== hashCanonicalJson(null) ||
        !verifyServiceMessage({ method: request.method, path: INTERNAL_RACE_OVERVIEW_PATH,
          environment: options.environment, serviceId, keyId, requestId, sentAt,
          contentHash, signature, secret: options.apiSecret })) {
      response.status(403).json({ error: { code: 'SERVICE_AUTH_FAILED',
        message: 'Service authentication failed' } })
      return
    }
    try { response.status(200).json(await overview()) }
    catch { response.status(503).json({ error: { code: 'RACE_OVERVIEW_UNAVAILABLE',
      message: 'Race authority overview is unavailable' } }) }
  })
  return router
}
