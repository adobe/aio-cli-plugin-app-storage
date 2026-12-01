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

const mockReadFile = jest.fn()
jest.unstable_mockModule('node:fs/promises', () => ({ readFile: mockReadFile }))
let RuntimeClient, buildActionCode, newActionName, ACTION_NAME_PREFIX
beforeAll(async () => {
  // eslint-disable-next-line node/no-unsupported-features/es-syntax
  ({ RuntimeClient, buildActionCode, newActionName, ACTION_NAME_PREFIX } = await import('../../src/migration/runtime.js'))
})

const response = (status, body) => ({ status, ok: status >= 200 && status < 300, text: async () => body })

describe('newActionName', () => {
  test('random', () => {
    const a = newActionName()
    expect(a).toMatch(new RegExp(`^${ACTION_NAME_PREFIX}[0-9a-f]{16}$`))
    expect(newActionName()).not.toEqual(a)
  })
})

describe('buildActionCode', () => {
  beforeEach(() => mockReadFile.mockReset())
  test('appends the fixed config to the bundle', async () => {
    mockReadFile.mockResolvedValue('BUNDLE')
    const code = await buildActionCode({ namespace: 'ns', env: 'prod', expiresAt: 1 })
    expect(code).toBe('const main = (() => {\nconst module = { exports: {} }\nconst exports = module.exports\nBUNDLE\n' +
      'return module.exports.createMain({"namespace":"ns","env":"prod","expiresAt":1})\n})();\n')
  })
  test('the code defines a top level main, as expected by I/O Runtime', async () => {
    mockReadFile.mockResolvedValue('module.exports.createMain = (config) => (params) => ({ config, params })')
    const code = await buildActionCode({ env: 'stage' })
    // eslint-disable-next-line no-eval
    const main = eval(`${code}\n(function () { return main })()`)
    expect(main({ a: 1 })).toEqual({ config: { env: 'stage' }, params: { a: 1 } })
    expect(mockReadFile.mock.calls[0][0].href).toMatch(/dist\/migration-action\.cjs$/)
  })
  test('missing bundle', async () => {
    mockReadFile.mockRejectedValue(new Error('ENOENT'))
    await expect(buildActionCode({})).rejects.toThrow("the migration action bundle is missing (ENOENT), run 'npm run build:migration-action'")
  })
})

describe('RuntimeClient', () => {
  const fetchFn = jest.fn()
  const BASE = 'https://adobeioruntime.net/api/v1/namespaces/12345-myapp'
  const AUTH = `Basic ${Buffer.from('user:key').toString('base64')}`
  let client
  beforeEach(() => {
    fetchFn.mockReset()
    client = new RuntimeClient({ apihost: 'https://adobeioruntime.net/', namespace: '12345-myapp', auth: 'user:key', fetchFn })
  })

  test('requires https', () => {
    expect(() => new RuntimeClient({ apihost: 'http://localhost', namespace: 'n', auth: 'a' })).toThrow('must use https')
  })

  test('uses the global fetch by default', async () => {
    const spy = jest.spyOn(global, 'fetch').mockResolvedValue(response(200, ''))
    await new RuntimeClient({ apihost: 'https://x', namespace: 'n', auth: 'a' }).deleteAction('a')
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })

  test('createAction: non-web action, no overwrite', async () => {
    fetchFn.mockResolvedValue(response(200, '{"name":"a"}'))
    await expect(client.createAction('a', 'CODE', 1000)).resolves.toEqual({ name: 'a' })
    expect(fetchFn).toHaveBeenCalledWith(`${BASE}/actions/a?overwrite=false`, {
      method: 'PUT',
      headers: { Authorization: AUTH, 'Content-Type': 'application/json' },
      body: expect.any(String)
    })
    const body = JSON.parse(fetchFn.mock.calls[0][1].body)
    expect(body.exec).toEqual({ kind: 'nodejs:20', code: 'CODE' })
    expect(body.limits).toEqual({ timeout: 1000, memory: 512 })
    expect(body.annotations).toContainEqual({ key: 'web-export', value: false })
  })

  test('invoke: non-blocking', async () => {
    fetchFn.mockResolvedValue(response(202, '{"activationId":"id1"}'))
    await expect(client.invoke('a', { x: 1 })).resolves.toBe('id1')
    expect(fetchFn).toHaveBeenCalledWith(`${BASE}/actions/a?blocking=false`, expect.objectContaining({ method: 'POST', body: '{"x":1}' }))
  })

  test('getActivationResponse: not done yet, then done', async () => {
    fetchFn.mockResolvedValueOnce(response(404, ''))
    await expect(client.getActivationResponse('id1')).resolves.toBeNull()
    fetchFn.mockResolvedValueOnce(response(200, '{"response":{"status":"success","result":{"report":{}}}}'))
    await expect(client.getActivationResponse('id1')).resolves.toEqual({ status: 'success', result: { report: {} } })
    expect(fetchFn).toHaveBeenLastCalledWith(`${BASE}/activations/id1`, expect.objectContaining({ method: 'GET' }))
  })

  test('deleteAction: deleted or already gone', async () => {
    fetchFn.mockResolvedValueOnce(response(200, ''))
    await expect(client.deleteAction('a')).resolves.toBeUndefined()
    fetchFn.mockResolvedValueOnce(response(404, ''))
    await expect(client.deleteAction('a')).resolves.toBeUndefined()
    expect(fetchFn).toHaveBeenLastCalledWith(`${BASE}/actions/a`, expect.objectContaining({ method: 'DELETE' }))
  })

  test('errors', async () => {
    fetchFn.mockResolvedValueOnce(response(401, '{"error":"unauthorized"}'))
    await expect(client.createAction('a', 'c', 1)).rejects.toThrow('I/O Runtime PUT actions/a failed with status 401: the namespace auth (AIO_RUNTIME_AUTH) is invalid')
    fetchFn.mockResolvedValueOnce(response(409, '{"error":"resource already exists"}'))
    await expect(client.createAction('a', 'c', 1)).rejects.toThrow('status 409: resource already exists')
    fetchFn.mockResolvedValueOnce(response(502, 'bad gateway'))
    const error = await client.invoke('a', {}).catch(e => e)
    expect(error.message).toBe('I/O Runtime POST actions/a failed with status 502: bad gateway')
    expect(error.status).toBe(502)
  })
})
