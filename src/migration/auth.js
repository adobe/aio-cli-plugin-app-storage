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

// Shared by the CLI and the temporary migration action: both check that the logged in user may access the namespace.
// Keep this file free of CLI-only dependencies, it is bundled into the action.

export const CONSOLE_API = {
  prod: { url: 'https://developers.adobe.io/console', apiKey: 'aio-cli-console-auth' },
  stage: { url: 'https://developers-stage.adobe.io/console', apiKey: 'aio-cli-console-auth-stage' }
}

// Developer Console roles that can work with the org's projects and their I/O Runtime namespaces
const ALLOWED_ROLES = ['ADMIN', 'DEVELOPER']

// same format as the namespaces supported by @adobe/aio-lib-state v5, the first number is the Developer Console org id
const NAMESPACE_REGEX = /^(?:development-)?([0-9]{3,10})-[a-z0-9]{1,20}(?:-[a-z0-9]{1,20})?$/

export class MigrationAuthError extends Error {
  /**
   * @param {string} message message
   * @param {number} status http-like status: 400 bad input, 401 not logged in, 403 not allowed, 502 Console API error
   */
  constructor (message, status) {
    super(message)
    this.name = 'MigrationAuthError'
    this.status = status
  }
}

/**
 * @param {string} namespace I/O Runtime namespace
 * @returns {string|null} the Developer Console org id that owns the namespace, null if the format is not supported
 */
export function getNamespaceOrgId (namespace) {
  const match = NAMESPACE_REGEX.exec(namespace || '')
  return match ? match[1] : null
}

/**
 * Checks that the user of `imsToken` is an admin or developer of the Developer Console org that owns `namespace`.
 * The token is only sent to the Adobe Developer Console API of `env`.
 *
 * @param {object} params params
 * @param {string} params.imsToken IMS access token of the logged in user (`aio login`)
 * @param {string} params.namespace I/O Runtime namespace
 * @param {string} params.env 'prod' or 'stage'
 * @param {Function} [params.fetchFn] fetch implementation
 * @returns {Promise<{orgId: string}>} the org id, if the user may access the namespace
 * @throws {MigrationAuthError} otherwise
 */
export async function assertUserCanAccessNamespace ({ imsToken, namespace, env, fetchFn = fetch }) {
  if (typeof imsToken !== 'string' || imsToken.length === 0) {
    throw new MigrationAuthError('a user access token is required, please run `aio login`', 401)
  }
  const orgId = getNamespaceOrgId(namespace)
  if (!orgId) {
    throw new MigrationAuthError(`namespace '${namespace}' is not supported by the State storage`, 400)
  }
  const api = CONSOLE_API[env]
  if (!api) {
    throw new MigrationAuthError(`unknown environment '${env}'`, 400)
  }

  let res
  try {
    res = await fetchFn(`${api.url}/organizations`, {
      headers: { Authorization: `Bearer ${imsToken}`, 'x-api-key': api.apiKey }
    })
  } catch (e) {
    throw new MigrationAuthError(`could not verify the user with the Developer Console: ${e.message}`, 502)
  }
  if (res.status === 401 || res.status === 403) {
    throw new MigrationAuthError('the user access token is invalid or expired, please run `aio login`', 401)
  }
  if (!res.ok) {
    throw new MigrationAuthError(`could not verify the user with the Developer Console (status ${res.status})`, 502)
  }
  const orgs = await res.json()
  const org = Array.isArray(orgs) && orgs.find(o => String(o?.id) === orgId)
  if (!org) {
    throw new MigrationAuthError(
      `the logged in user is not a member of the Developer Console organization that owns '${namespace}'`, 403)
  }
  if (!ALLOWED_ROLES.includes(String(org.role).toUpperCase())) {
    throw new MigrationAuthError(
      `the logged in user must be a developer or admin of the Developer Console organization that owns '${namespace}'`, 403)
  }
  return { orgId }
}
