import type { PoolClient } from 'pg'
import { getOptionalPool } from './pool.js'
import {
  isLeaderElectionEnabled,
  requireLeadership,
  LeadershipLostError,
} from '../leader/elector.js'

export class StaleLeadershipFenceError extends LeadershipLostError {
  constructor(operation: string, token: number, currentToken: number) {
    super(`${operation} (stale token ${token}; current token ${currentToken})`)
    this.name = 'StaleLeadershipFenceError'
  }
}

export async function activateAuthoritativeFence(token: number): Promise<void> {
  if (!isLeaderElectionEnabled()) return
  const pool = getOptionalPool()
  if (!pool) return
  const result = await pool.query<{ fencing_token: string }>(`
    update race_authority_fence
       set fencing_token = $1, updated_at = now()
     where singleton = true and fencing_token < $1
    returning fencing_token`, [token])
  if (result.rowCount !== 1) {
    const current = await pool.query<{ fencing_token: string }>(
      'select fencing_token from race_authority_fence where singleton=true',
    )
    const currentToken = Number(current.rows[0]?.fencing_token ?? -1)
    if (currentToken !== token) {
      throw new StaleLeadershipFenceError('activate leadership fence', token, currentToken)
    }
  }
}

export async function assertAuthoritativeFence(
  client: Pick<PoolClient, 'query'>,
  operation: string,
): Promise<number> {
  if (!isLeaderElectionEnabled()) return 0
  const token = requireLeadership(operation)
  await assertFenceToken(client, token, operation)
  requireLeadership(operation)
  return token
}

export async function recheckAuthoritativeFence(
  client: Pick<PoolClient, 'query'>,
  token: number,
  operation: string,
): Promise<void> {
  if (!isLeaderElectionEnabled()) return
  requireLeadership(operation)
  await assertFenceToken(client, token, operation)
  requireLeadership(operation)
}

export async function assertFenceToken(
  client: Pick<PoolClient, 'query'>,
  token: number,
  operation: string,
): Promise<void> {
  const result = await client.query<{ fencing_token: string }>(
    'select fencing_token from race_authority_fence where singleton=true for update',
  )
  const currentToken = Number(result.rows[0]?.fencing_token ?? -1)
  if (currentToken !== token) {
    throw new StaleLeadershipFenceError(operation, token, currentToken)
  }
}
