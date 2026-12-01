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

import { readFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'

export const DEFAULT_APIHOST = 'https://adobeioruntime.net'
export const ACTION_NAME_PREFIX = 'aio-state-migrate-'
export const ACTION_KIND = 'nodejs:20'
export const ACTION_MEMORY_MB = 512

const BUNDLE_URL = new URL('../../dist/migration-action.cjs', import.meta.url)

/**
 * @returns {string} a random, unguessable action name
 */
export function newActionName () {
  return `${ACTION_NAME_PREFIX}${randomBytes(8).toString('hex')}`
}

/**
 * Reads the bundled migration action (built by `npm run build:migration-action`, included in the published package)
 * and fixes its config, so it can't be changed through invocation params.
 * I/O Runtime evaluates single file actions and calls their top level `main`: the CommonJS bundle gets its own
 * `module` inside a function, so it doesn't touch the runtime's module.
 *
 * @param {object} config see src/migration/action.js run()
 * @returns {Promise<string>} the action code
 */
export async function buildActionCode (config) {
  let bundle
  try {
    bundle = await readFile(BUNDLE_URL, 'utf8')
  } catch (e) {
    throw new Error(`the migration action bundle is missing (${e.message}), run 'npm run build:migration-action'`)
  }
  return `const main = (() => {
const module = { exports: {} }
const exports = module.exports
${bundle}
return module.exports.createMain(${JSON.stringify(config)})
})();
`
}

/**
 * Minimal I/O Runtime (OpenWhisk) REST client, authenticated with the namespace's own auth key.
 */
export class RuntimeClient {
  /**
   * @param {object} options options
   * @param {string} options.apihost https url of the I/O Runtime API
   * @param {string} options.namespace namespace
   * @param {string} options.auth namespace auth key
   * @param {Function} [options.fetchFn] fetch implementation
   */
  constructor ({ apihost, namespace, auth, fetchFn = fetch }) {
    if (!/^https:\/\//.test(apihost)) {
      throw new Error(`the I/O Runtime API host must use https, got '${apihost}'`)
    }
    this.baseUrl = `${apihost.replace(/\/+$/, '')}/api/v1/namespaces/${encodeURIComponent(namespace)}`
    this.authHeader = `Basic ${Buffer.from(auth).toString('base64')}`
    this.fetchFn = fetchFn
  }

  /**
   * @param {string} method http method
   * @param {string} path path below the namespace
   * @param {object} [body] json body
   * @returns {Promise<object|null>} the json response, null on 404
   */
  async request (method, path, body) {
    const res = await this.fetchFn(`${this.baseUrl}/${path}`, {
      method,
      headers: { Authorization: this.authHeader, 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) })
    })
    if (res.status === 404) {
      return null
    }
    const text = await res.text()
    let json = {}
    try {
      json = text ? JSON.parse(text) : {}
    } catch (e) {
      // not json
    }
    if (!res.ok) {
      const reason = res.status === 401 ? 'the namespace auth (AIO_RUNTIME_AUTH) is invalid' : (json.error || text)
      const error = new Error(`I/O Runtime ${method} ${path.split('?')[0]} failed with status ${res.status}: ${reason}`)
      error.status = res.status
      throw error
    }
    return json
  }

  /**
   * Creates a non-web action, it can only be invoked with the namespace auth.
   *
   * @param {string} name action name
   * @param {string} code action code
   * @param {number} timeoutMs action timeout
   * @returns {Promise<object>} the action
   */
  createAction (name, code, timeoutMs) {
    return this.request('PUT', `actions/${name}?overwrite=false`, {
      exec: { kind: ACTION_KIND, code },
      limits: { timeout: timeoutMs, memory: ACTION_MEMORY_MB },
      annotations: [
        { key: 'web-export', value: false },
        { key: 'description', value: 'temporary action of `aio app state migrate`, safe to delete' }
      ]
    })
  }

  /**
   * @param {string} name action name
   * @param {object} params params
   * @returns {Promise<string>} the activation id
   */
  async invoke (name, params) {
    const { activationId } = await this.request('POST', `actions/${name}?blocking=false`, params)
    return activationId
  }

  /**
   * @param {string} activationId activation id
   * @returns {Promise<object|null>} the activation `response` (`status`, `success`, `result`), null if not done yet
   */
  async getActivationResponse (activationId) {
    const activation = await this.request('GET', `activations/${activationId}`)
    return activation ? activation.response : null
  }

  /**
   * @param {string} name action name
   * @returns {Promise<void>} resolves when the action is deleted or doesn't exist
   */
  async deleteAction (name) {
    await this.request('DELETE', `actions/${name}`)
  }
}
