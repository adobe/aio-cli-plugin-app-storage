/*
Copyright 2026 Adobe. All rights reserved.
This file is licensed to you under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License. You may obtain a copy
of the License at http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software distributed under
the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
OF ANY KIND, either express or implied. See the License for the specific language
governing permissions and limitations under the License.
*/

// Temporary I/O Runtime action deployed by `aio app state migrate` into the user's own namespace: the legacy v3 State
// storage (Cosmos DB) only accepts connections from I/O Runtime. Bundled with esbuild (npm run build:migration-action),
// keep it free of CLI-only dependencies.
//
// Security:
// - deployed as a non-web action, it can only be invoked through the OpenWhisk API with the namespace's own auth key
// - the namespace, environment and expiry are fixed in the code at deploy time (see createMain), not taken from params
// - every invocation must carry the IMS token of a logged in user who is a member of the namespace's org
// - only known params are accepted, the token is never logged or returned

import { init } from '@adobe/aio-lib-state'
import { assertUserCanAccessNamespace } from './auth.js'

export const REGIONS = ['amer', 'emea', 'apac', 'aus']
export const MAX_DURATION_MS = 60 * 60 * 1000
const MAX_CONTINUATION_TOKEN_LENGTH = 100000
// action results are limited to 1MB
const MAX_RESULT_BYTES = 900 * 1024
const REPORT_LISTS = ['failed', 'tooLarge', 'invalidValues', 'invalidKeys']

class MigrationActionError extends Error {
  constructor (message, status) {
    super(message)
    this.status = status
  }
}

/**
 * @param {object} params invocation params
 * @returns {{imsToken: string, region: string, dryRun: boolean, maxDurationMs: number, continuationToken?: string}}
 *   validated params
 */
export function validateParams (params) {
  const fail = (message) => { throw new MigrationActionError(`invalid params: ${message}`, 400) }
  const { imsToken, region, dryRun, maxDurationMs, continuationToken, ...unknown } = params || {}
  if (Object.keys(unknown).length > 0) {
    fail(`unknown params ${Object.keys(unknown).join(', ')}`)
  }
  if (!REGIONS.includes(region)) {
    fail(`region must be one of ${REGIONS.join(', ')}`)
  }
  if (typeof dryRun !== 'boolean') {
    fail('dryRun must be a boolean')
  }
  if (!Number.isInteger(maxDurationMs) || maxDurationMs < 1000 || maxDurationMs > MAX_DURATION_MS) {
    fail(`maxDurationMs must be an integer between 1000 and ${MAX_DURATION_MS}`)
  }
  if (continuationToken !== undefined &&
    (typeof continuationToken !== 'string' || continuationToken.length === 0 || continuationToken.length > MAX_CONTINUATION_TOKEN_LENGTH)) {
    fail('continuationToken must be a non-empty string')
  }
  // imsToken is validated by assertUserCanAccessNamespace
  return { imsToken, region, dryRun, maxDurationMs, continuationToken }
}

/**
 * Keeps the result under the action result size limit by shortening the key lists of the report. The counts of the
 * removed entries are kept in `report.omitted`. Omitted keys are still in v3 and show up again in the next run.
 *
 * @param {object} result the result, with a `report`
 * @param {number} [maxBytes] max result size
 * @returns {object} the result
 */
export function fitResult (result, maxBytes = MAX_RESULT_BYTES) {
  const { report } = result
  while (Buffer.byteLength(JSON.stringify(result)) > maxBytes) {
    const longest = REPORT_LISTS.reduce((a, b) => (report[b].length > report[a].length ? b : a))
    const list = report[longest]
    if (list.length === 0) {
      break
    }
    const keep = Math.floor(list.length / 2)
    report.omitted = report.omitted || {}
    report.omitted[longest] = (report.omitted[longest] || 0) + (list.length - keep)
    report[longest] = list.slice(0, keep)
  }
  return result
}

/**
 * Runs one round of the migration.
 *
 * @param {object} params invocation params, see validateParams
 * @param {object} config fixed at deploy time
 * @param {string} config.namespace the namespace the action was deployed for
 * @param {string} config.env 'prod' or 'stage'
 * @param {number} config.expiresAt the action refuses to run after this time (epoch ms)
 * @returns {Promise<object>} `{ report }`, `{ report, error }` if the migration stopped on an error, or `{ error }`
 */
export async function run (params, { namespace, env, expiresAt }) {
  try {
    if (Date.now() > expiresAt) {
      throw new MigrationActionError('this migration action has expired, run `aio app state migrate` again', 410)
    }
    if (process.env.__OW_NAMESPACE !== namespace) {
      throw new MigrationActionError('this migration action was deployed for another namespace', 403)
    }
    const { imsToken, region, dryRun, maxDurationMs, continuationToken } = validateParams(params)
    await assertUserCanAccessNamespace({ imsToken, namespace, env })

    process.env.AIO_CLI_ENV = env
    // the namespace credentials come from the action environment (__OW_NAMESPACE, __OW_API_KEY)
    const state = await init({ region })
    try {
      const report = await state.migrateFromV3({ dryRun, maxDurationMs, continuationToken })
      return fitResult({ report })
    } catch (e) {
      if (!e.migrationReport) {
        throw e
      }
      return fitResult({ report: e.migrationReport, error: { code: e.code, message: e.message } })
    }
  } catch (e) {
    return { error: { code: e.code || e.name, status: e.status, message: e.message } }
  }
}

/**
 * @param {object} config see run
 * @returns {Function} the action main function
 */
export function createMain (config) {
  return (params) => run(params, config)
}
