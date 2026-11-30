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

// Helper action for migrate.e2e.js: the legacy v3 storage only accepts connections from I/O Runtime, so test data is
// seeded, checked and removed from inside an action, with the real @adobe/aio-lib-state v3 (`aio-lib-state-v3`).
// Bundled and deployed by migrate.e2e.js.

import * as v5Lib from '@adobe/aio-lib-state'
import v3Lib from 'aio-lib-state-v3'

export const PREFIX = 'e2e.migrate.'
export const COUNT = 600
const KEYS = Array.from({ length: COUNT }, (_, i) => `${PREFIX}k${i}`)
export const SPECIAL = {
  object: `${PREFIX}object`,
  forever: `${PREFIX}forever`,
  expiring: `${PREFIX}expiring`,
  newer: `${PREFIX}newer`,
  invalid: `${PREFIX}bad:key`,
  large: `${PREFIX}large`
}
// > 1MB, too large for v5
export const LARGE_SIZE = 1258291

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// the stage v3 storage has a low request rate limit
const retry = async (fn) => {
  for (let i = 0; ; i++) {
    try {
      return await fn()
    } catch (e) {
      if (i >= 8 || !/RATE_TOO_HIGH|429/.test(`${e.code} ${e.message}`)) {
        throw e
      }
      await sleep(1000 * (i + 1))
    }
  }
}

const forEachLimited = async (items, fn, concurrency = 3) => {
  let next = 0
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < items.length) {
      const item = items[next++]
      await retry(() => fn(item))
    }
  }))
}

/**
 * @param {object} params params
 * @param {string} params.mode 'seed', 'verify' or 'cleanup'
 * @param {string} params.env 'stage' or 'prod'
 * @returns {Promise<object>} result
 */
export async function main ({ mode, env }) {
  process.env.AIO_CLI_ENV = env
  const v3 = await v3Lib.init()
  const v5 = await v5Lib.init()
  const value = async (store, key) => (await retry(() => store.get(key)))?.value

  if (mode === 'seed') {
    await forEachLimited(KEYS, k => v3.put(k, `value-${k}`, { ttl: 3600 }))
    await retry(() => v3.put(SPECIAL.object, { a: [1, 'b'] }, { ttl: 3600 }))
    await retry(() => v3.put(SPECIAL.forever, 'forever', { ttl: -1 }))
    await retry(() => v3.put(SPECIAL.expiring, 'soon gone', { ttl: 1 }))
    await retry(() => v3.put(SPECIAL.newer, 'old', { ttl: 3600 }))
    await retry(() => v3.put(SPECIAL.invalid, 'v', { ttl: 3600 }))
    await retry(() => v3.put(SPECIAL.large, 'x'.repeat(LARGE_SIZE), { ttl: 3600 }))
    await v5.put(SPECIAL.newer, 'new', { ttl: 3600 })
    // let the expiring key expire
    await sleep(2000)
    return { seeded: KEYS.length + Object.keys(SPECIAL).length }
  }

  if (mode === 'verify') {
    let inV3 = 0
    let inV5 = 0
    await forEachLimited(KEYS, async k => {
      if (await v3.get(k)) {
        inV3++
      }
      if ((await v5.get(k))?.value === `value-${k}`) {
        inV5++
      }
    })
    const forever = await v5.get(SPECIAL.forever)
    return {
      keysInV3: inV3,
      keysInV5: inV5,
      v5: {
        object: await value(v5, SPECIAL.object),
        foreverDaysLeft: forever ? Math.round((new Date(forever.expiration) - Date.now()) / 86400000) : null,
        newer: await value(v5, SPECIAL.newer),
        expiring: await value(v5, SPECIAL.expiring)
      },
      v3: {
        object: await value(v3, SPECIAL.object),
        forever: await value(v3, SPECIAL.forever),
        newer: await value(v3, SPECIAL.newer),
        invalid: await value(v3, SPECIAL.invalid),
        largeLength: (await value(v3, SPECIAL.large))?.length
      }
    }
  }

  if (mode === 'cleanup') {
    await v5.deleteAll({ match: `${PREFIX}*` })
    await forEachLimited([...KEYS, ...Object.values(SPECIAL)], k => v3.delete(k))
    return { cleaned: true }
  }

  return { error: `unknown mode '${mode}'` }
}
