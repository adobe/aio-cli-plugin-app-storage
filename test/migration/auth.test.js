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
/* eslint jest/expect-expect: ["warn", { "assertFunctionNames": ["expect", "expectError"] }] */
import { expect, jest } from '@jest/globals'
import { assertUserCanAccessNamespace, getNamespaceOrgId, MigrationAuthError } from '../../src/migration/auth.js'

const response = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body })

describe('getNamespaceOrgId', () => {
  test.each([
    ['12345-myapp', '12345'],
    ['12345-myapp-stage', '12345'],
    ['development-123456-myproject', '123456'],
    ['12-myapp', null],
    ['12345_myapp', null],
    ['12345-My-App', null],
    ['', null],
    [undefined, null]
  ])('%p -> %p', (namespace, orgId) => {
    expect(getNamespaceOrgId(namespace)).toBe(orgId)
  })
})

describe('assertUserCanAccessNamespace', () => {
  const fetchFn = jest.fn()
  const check = (fields = {}) => assertUserCanAccessNamespace({ imsToken: 'token', namespace: '12345-myapp', env: 'prod', fetchFn, ...fields })
  const expectError = async (promise, status, message) => {
    expect.hasAssertions()
    const error = await promise.catch(e => e)
    expect(error).toBeInstanceOf(MigrationAuthError)
    expect(error.status).toBe(status)
    expect(error.message).toEqual(expect.stringContaining(message))
  }

  beforeEach(() => {
    fetchFn.mockReset()
    fetchFn.mockResolvedValue(response(200, [{ id: '999' }, { id: '12345', role: 'DEVELOPER' }]))
  })

  test('member of the org: ok, token only sent to the Console API', async () => {
    await expect(check()).resolves.toEqual({ orgId: '12345' })
    expect(fetchFn).toHaveBeenCalledWith('https://developers.adobe.io/console/organizations', {
      headers: { Authorization: 'Bearer token', 'x-api-key': 'aio-cli-console-auth' }
    })
  })

  test('stage uses the stage Console API', async () => {
    fetchFn.mockResolvedValue(response(200, [{ id: 123456, role: 'admin' }]))
    await expect(check({ env: 'stage', namespace: 'development-123456-myproject' })).resolves.toEqual({ orgId: '123456' })
    expect(fetchFn).toHaveBeenCalledWith('https://developers-stage.adobe.io/console/organizations', {
      headers: { Authorization: 'Bearer token', 'x-api-key': 'aio-cli-console-auth-stage' }
    })
  })

  test('not a member', async () => {
    fetchFn.mockResolvedValue(response(200, [{ id: '999' }, null]))
    await expectError(check(), 403, "not a member of the Developer Console organization that owns '12345-myapp'")
  })

  test.each([['USER'], [undefined]])('member without developer or admin role (%p)', async (role) => {
    fetchFn.mockResolvedValue(response(200, [{ id: '12345', role }]))
    await expectError(check(), 403, "must be a developer or admin of the Developer Console organization that owns '12345-myapp'")
  })

  test('unexpected Console response', async () => {
    fetchFn.mockResolvedValue(response(200, { not: 'a list' }))
    await expectError(check(), 403, 'not a member')
  })

  test.each([[401], [403]])('invalid token (%p)', async (status) => {
    fetchFn.mockResolvedValue(response(status, {}))
    await expectError(check(), 401, 'invalid or expired, please run `aio login`')
  })

  test('Console API error', async () => {
    fetchFn.mockResolvedValue(response(500, {}))
    await expectError(check(), 502, 'status 500')
  })

  test('network error', async () => {
    fetchFn.mockRejectedValue(new Error('ECONNRESET'))
    await expectError(check(), 502, 'ECONNRESET')
  })

  test.each([[undefined], [''], [42]])('missing token %p', async (imsToken) => {
    await expectError(check({ imsToken }), 401, 'please run `aio login`')
    expect(fetchFn).not.toHaveBeenCalled()
  })

  test('unsupported namespace', async () => {
    await expectError(check({ namespace: 'old_namespace' }), 400, "namespace 'old_namespace' is not supported")
    expect(fetchFn).not.toHaveBeenCalled()
  })

  test('unknown env', async () => {
    await expectError(check({ env: 'dev' }), 400, "unknown environment 'dev'")
    expect(fetchFn).not.toHaveBeenCalled()
  })

  test('uses the global fetch by default', async () => {
    const spy = jest.spyOn(global, 'fetch').mockResolvedValue(response(200, [{ id: '12345', role: 'ADMIN' }]))
    await expect(assertUserCanAccessNamespace({ imsToken: 't', namespace: '12345-myapp', env: 'prod' })).resolves.toEqual({ orgId: '12345' })
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })
})
