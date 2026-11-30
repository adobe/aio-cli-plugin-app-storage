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
import { expect, jest } from '@jest/globals'

import { createMain, fitResult, run, validateParams, MAX_DURATION_MS } from '../../src/migration/action.js'
import * as stateLib from '@adobe/aio-lib-state'

const mockState = global.getStateInstanceMock()
const NS = '12345-myapp'
const CONFIG = { namespace: NS, env: 'prod', expiresAt: Date.now() + 3600 * 1000 }
const PARAMS = { imsToken: 'token', region: 'amer', dryRun: false, maxDurationMs: 60000 }

const report = (fields = {}) => ({
  dryRun: false,
  scanned: 0,
  migrated: 0,
  skippedNewerInV5: 0,
  expired: 0,
  infiniteTtlCapped: 0,
  invalidKeys: [],
  invalidValues: [],
  tooLarge: [],
  failed: [],
  done: true,
  ...fields
})

let fetchSpy
beforeEach(() => {
  process.env.__OW_NAMESPACE = NS
  delete process.env.AIO_CLI_ENV
  fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ status: 200, ok: true, json: async () => [{ id: '12345', role: 'DEVELOPER' }] })
  mockState.migrateFromV3.mockResolvedValue(report({ scanned: 1, migrated: 1 }))
})
afterEach(() => {
  fetchSpy.mockRestore()
  delete process.env.__OW_NAMESPACE
  delete process.env.AIO_CLI_ENV
})

describe('validateParams', () => {
  test('valid', () => {
    expect(validateParams({ ...PARAMS, continuationToken: 't' })).toEqual({ ...PARAMS, continuationToken: 't' })
  })
  test.each([
    [{ ...PARAMS, extra: 1 }, 'unknown params extra'],
    [{ ...PARAMS, region: 'mars' }, 'region must be one of'],
    [{ ...PARAMS, dryRun: 'false' }, 'dryRun must be a boolean'],
    [{ ...PARAMS, maxDurationMs: 999 }, 'maxDurationMs must be an integer'],
    [{ ...PARAMS, maxDurationMs: MAX_DURATION_MS + 1 }, 'maxDurationMs must be an integer'],
    [{ ...PARAMS, maxDurationMs: 1000.5 }, 'maxDurationMs must be an integer'],
    [{ ...PARAMS, continuationToken: '' }, 'continuationToken must be a non-empty string'],
    [{ ...PARAMS, continuationToken: 1 }, 'continuationToken must be a non-empty string'],
    [{ ...PARAMS, continuationToken: 'a'.repeat(100001) }, 'continuationToken must be a non-empty string'],
    [undefined, 'region must be one of']
  ])('invalid %#', (params, message) => {
    expect(() => validateParams(params)).toThrow(message)
  })
})

describe('fitResult', () => {
  test('small results are unchanged', () => {
    const result = { report: report({ invalidKeys: [{ key: 'a', reason: 'r' }] }) }
    expect(fitResult(result)).toEqual({ report: report({ invalidKeys: [{ key: 'a', reason: 'r' }] }) })
  })
  test('shortens the longest lists and counts what was omitted', () => {
    const invalidKeys = Array.from({ length: 40 }, (_, i) => ({ key: `k${i}`, reason: 'x'.repeat(50) }))
    const failed = [{ key: 'f', code: 'c', message: 'm' }]
    const result = fitResult({ report: report({ invalidKeys, failed }) }, 1200)
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1200)
    expect(result.report.invalidKeys.length + result.report.omitted.invalidKeys).toBe(40)
    expect(result.report.failed).toEqual(failed)
  })
  test('stops when all lists are empty', () => {
    const result = fitResult({ report: report() }, 10)
    expect(result.report.omitted).toBeUndefined()
  })
})

describe('run', () => {
  test('verifies the user, then migrates one round with the namespace credentials', async () => {
    await expect(run({ ...PARAMS, continuationToken: 't1' }, CONFIG)).resolves.toEqual({ report: report({ scanned: 1, migrated: 1 }) })
    expect(fetchSpy).toHaveBeenCalledWith('https://developers.adobe.io/console/organizations', expect.any(Object))
    expect(process.env.AIO_CLI_ENV).toBe('prod')
    expect(stateLib.init).toHaveBeenCalledWith({ region: 'amer' })
    expect(mockState.migrateFromV3).toHaveBeenCalledWith({ dryRun: false, maxDurationMs: 60000, continuationToken: 't1' })
  })

  test('createMain fixes the config', async () => {
    const main = createMain({ ...CONFIG, env: 'stage', namespace: 'development-12345-myapp' })
    process.env.__OW_NAMESPACE = 'development-12345-myapp'
    await expect(main(PARAMS)).resolves.toEqual({ report: expect.any(Object) })
    expect(process.env.AIO_CLI_ENV).toBe('stage')
    expect(fetchSpy).toHaveBeenCalledWith('https://developers-stage.adobe.io/console/organizations', expect.any(Object))
  })

  test('expired action', async () => {
    const res = await run(PARAMS, { ...CONFIG, expiresAt: Date.now() - 1 })
    expect(res).toEqual({ error: { code: 'Error', status: 410, message: expect.stringContaining('expired') } })
    expect(mockState.migrateFromV3).not.toHaveBeenCalled()
  })

  test('deployed for another namespace', async () => {
    process.env.__OW_NAMESPACE = '999-other'
    const res = await run(PARAMS, CONFIG)
    expect(res.error).toEqual(expect.objectContaining({ status: 403, message: expect.stringContaining('another namespace') }))
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  test('invalid params', async () => {
    const res = await run({ ...PARAMS, region: 'x' }, CONFIG)
    expect(res.error).toEqual(expect.objectContaining({ status: 400 }))
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  test('user is not allowed: nothing is migrated, the token is not returned', async () => {
    fetchSpy.mockResolvedValue({ status: 200, ok: true, json: async () => [{ id: '1' }] })
    const res = await run({ ...PARAMS, imsToken: 'secret-token' }, CONFIG)
    expect(res).toEqual({ error: { code: 'MigrationAuthError', status: 403, message: expect.stringContaining('not a member') } })
    expect(JSON.stringify(res)).not.toContain('secret-token')
    expect(stateLib.init).not.toHaveBeenCalled()
  })

  test('migration stopped on an error: report so far and error', async () => {
    const error = Object.assign(new Error('storage full'), { code: 'ERROR_BAD_CREDENTIALS', migrationReport: report({ scanned: 3, done: false }) })
    mockState.migrateFromV3.mockRejectedValue(error)
    await expect(run(PARAMS, CONFIG)).resolves.toEqual({
      report: report({ scanned: 3, done: false }),
      error: { code: 'ERROR_BAD_CREDENTIALS', message: 'storage full' }
    })
  })

  test('other errors', async () => {
    mockState.migrateFromV3.mockRejectedValue(Object.assign(new Error('boom'), { code: 'ERROR_INTERNAL' }))
    await expect(run(PARAMS, CONFIG)).resolves.toEqual({ error: { code: 'ERROR_INTERNAL', message: 'boom' } })
  })
})
