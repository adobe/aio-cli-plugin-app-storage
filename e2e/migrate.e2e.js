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

// End-to-end test of `aio app state migrate`, see e2e/README.md. Needs a dedicated namespace, its auth, and a logged in
// user (`aio login`) who is a developer or admin of the namespace's org.

import 'dotenv/config'
import { expect, jest } from '@jest/globals'
import { execa } from 'execa'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import aioLibIms from '@adobe/aio-lib-ims'
import { ACTION_NAME_PREFIX, RuntimeClient, buildActionCode, newActionName } from '../src/migration/runtime.js'

jest.setTimeout(10 * 60 * 1000)

const NAMESPACE = process.env.AIO_RUNTIME_NAMESPACE
const ENV = process.env.AIO_CLI_ENV || 'prod'
const APIHOST = process.env.AIO_RUNTIME_APIHOST || 'https://adobeioruntime.net'
const HELPER = `state-migrate-e2e-helper-${Date.now()}`
// seeded by runtime/seed-action.js: 600 keys + object, forever, newer (valid) + invalid key, large value (left in v3);
// the expiring key expires before the migration
const VALID = 603
const PREFIX = 'e2e.migrate.'

const runtime = new RuntimeClient({ apihost: APIHOST, namespace: NAMESPACE, auth: process.env.AIO_RUNTIME_AUTH })
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

/**
 * @param {string} name action name
 * @param {object} params params
 * @returns {Promise<object>} the action result
 */
async function invokeAndWait (name, params) {
  const activationId = await runtime.invoke(name, params)
  for (let i = 0; i < 150; i++) {
    await sleep(2000)
    const response = await runtime.getActivationResponse(activationId).catch(() => null)
    if (response) {
      return response.result
    }
  }
  throw new Error(`no result for activation ${activationId}`)
}

const helper = (mode) => invokeAndWait(HELPER, { mode, env: ENV })
const migrate = (...args) => execa('./bin/run.js', ['app', 'state', 'migrate', ...args], { reject: false })
const listMigrationActions = async () =>
  (await runtime.request('GET', 'actions?limit=50')).map(a => a.name).filter(n => n.startsWith(ACTION_NAME_PREFIX))

beforeAll(async () => {
  if (!NAMESPACE || !process.env.AIO_RUNTIME_AUTH) {
    throw new Error('set AIO_RUNTIME_NAMESPACE and AIO_RUNTIME_AUTH (dedicated namespace), see e2e/README.md')
  }
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('./runtime/seed-action.js', import.meta.url))],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    write: false
  })
  // single file actions are evaluated by I/O Runtime, which then calls their top level `main`
  const code = `const main = (() => { const module = { exports: {} }; const exports = module.exports;\n${bundle.outputFiles[0].text}\nreturn module.exports.main })();\n`
  await runtime.request('PUT', `actions/${HELPER}?overwrite=true`, {
    exec: { kind: 'nodejs:20', code },
    limits: { timeout: 5 * 60 * 1000, memory: 512 }
  })
  await helper('cleanup')
  const seeded = await helper('seed')
  if (seeded.seeded !== 606) {
    throw new Error(`seeding failed: ${JSON.stringify(seeded)}`)
  }
})

afterAll(async () => {
  await helper('cleanup')
  await runtime.deleteAction(HELPER)
})

describe('aio app state migrate', () => {
  test('dry run: reports, changes nothing', async () => {
    const res = await migrate('--dry-run', '--json')
    expect(res.exitCode).toBe(0)
    const report = JSON.parse(res.stdout)
    expect(report).toEqual(expect.objectContaining({ dryRun: true, done: true, scanned: VALID + 2, migrated: VALID }))
    expect(report.invalidKeys).toEqual([{ key: `${PREFIX}bad:key`, reason: expect.any(String) }])
    expect(report.tooLarge).toEqual([{ key: `${PREFIX}large`, bytes: expect.any(Number) }])
    expect(await helper('verify')).toEqual(expect.objectContaining({ keysInV3: 600, keysInV5: 0 }))
  })

  test('migrates in several rounds', async () => {
    const res = await migrate('--force', '--round-seconds', '10')
    expect(res.exitCode).toBe(0)
    expect(res.stderr).toMatch(/> round 2: /)
    expect(res.stderr).toMatch(/> deleted temporary action/)
    expect(res.stdout).toMatch(/scanned: +605/)
    expect(res.stdout).toMatch(/migrated: +602/)
    expect(res.stdout).toMatch(/already in current storage: +1/)
    expect(res.stdout).toMatch(/not migrated \(left in v3\): +2/)

    expect(await helper('verify')).toEqual({
      keysInV3: 0,
      keysInV5: 600,
      v5: { object: '{"a":[1,"b"]}', foreverDaysLeft: 365, newer: 'new' },
      v3: { invalid: 'v', largeLength: 1258291 }
    })
  })

  test('re-run: only the keys that cannot be migrated are left', async () => {
    const res = await migrate('--force', '--json')
    expect(res.exitCode).toBe(0)
    expect(JSON.parse(res.stdout)).toEqual(expect.objectContaining({ scanned: 2, migrated: 0, skippedNewerInV5: 0 }))
  })

  test('no temporary action is left', async () => {
    expect(await listMigrationActions()).toEqual([])
  })
})

describe('temporary action security', () => {
  const deployed = []
  let token
  const deploy = async (config) => {
    const name = newActionName()
    await runtime.createAction(name, await buildActionCode(config), 2 * 60 * 1000)
    deployed.push(name)
    return name
  }
  const valid = { region: 'amer', dryRun: true, maxDurationMs: 60000 }
  let action

  beforeAll(async () => {
    token = await aioLibIms.getToken('cli')
    action = await deploy({ namespace: NAMESPACE, env: ENV, expiresAt: Date.now() + 3600 * 1000 })
  })
  afterAll(async () => {
    await Promise.all(deployed.map(name => runtime.deleteAction(name)))
  })

  test.each([
    ['no user token', { imsToken: undefined }, 401],
    ['invalid user token', { imsToken: 'not-a-token' }, 401],
    ['unknown param', { env: 'prod' }, 400],
    ['invalid region', { region: 'mars' }, 400]
  ])('%s is rejected', async (_, params, status) => {
    const result = await invokeAndWait(action, { ...valid, imsToken: token, ...params })
    expect(result.error).toEqual(expect.objectContaining({ status }))
    expect(result.report).toBeUndefined()
  })

  test('an action deployed for another namespace refuses to run', async () => {
    const other = await deploy({ namespace: `${NAMESPACE}x`, env: ENV, expiresAt: Date.now() + 3600 * 1000 })
    expect((await invokeAndWait(other, { ...valid, imsToken: token })).error).toEqual(expect.objectContaining({ status: 403 }))
  })

  test('an expired action refuses to run', async () => {
    const expired = await deploy({ namespace: NAMESPACE, env: ENV, expiresAt: Date.now() - 1 })
    expect((await invokeAndWait(expired, { ...valid, imsToken: token })).error).toEqual(expect.objectContaining({ status: 410 }))
  })

  test('a logged in user of the org can run it', async () => {
    const result = await invokeAndWait(action, { ...valid, imsToken: token })
    expect(result.error).toBeUndefined()
    expect(result.report).toEqual(expect.objectContaining({ dryRun: true, done: true }))
  })

  test('it can only be invoked with the namespace auth, and has no public URL', async () => {
    const noAuth = await fetch(`${APIHOST}/api/v1/namespaces/${NAMESPACE}/actions/${action}`, { method: 'POST' })
    expect(noAuth.status).toBe(401)
    const wrongAuth = new RuntimeClient({ apihost: APIHOST, namespace: NAMESPACE, auth: '00000000-0000-0000-0000-000000000000:wrong' })
    await expect(wrongAuth.invoke(action, {})).rejects.toThrow('status 401')
    const web = await fetch(`${APIHOST}/api/v1/web/${NAMESPACE}/default/${action}`)
    expect(web.status).toBe(404)
  })

  test('the user token is not stored in activation records', async () => {
    const activations = await runtime.request('GET', 'activations?limit=30&docs=true')
    const migrations = activations.filter(a => deployed.includes(a.name))
    expect(migrations.length).toBeGreaterThan(0)
    expect(migrations.filter(a => JSON.stringify(a).includes(token))).toEqual([])
  })

  test('all test actions are deleted', async () => {
    await Promise.all(deployed.map(name => runtime.deleteAction(name)))
    expect(await listMigrationActions()).toEqual([])
  })
})
