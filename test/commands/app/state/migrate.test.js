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
import { stdout, stderr } from 'stdout-stderr'

const mockAssertUser = jest.fn()
jest.unstable_mockModule('../src/migration/auth.js', () => ({ assertUserCanAccessNamespace: mockAssertUser }))

const mockRuntime = {
  createAction: jest.fn(),
  invoke: jest.fn(),
  getActivationResponse: jest.fn(),
  deleteAction: jest.fn()
}
const mockRuntimeClient = jest.fn(() => mockRuntime)
const mockBuildActionCode = jest.fn()
jest.unstable_mockModule('../src/migration/runtime.js', () => ({
  DEFAULT_APIHOST: 'https://adobeioruntime.net',
  RuntimeClient: mockRuntimeClient,
  buildActionCode: mockBuildActionCode,
  newActionName: () => 'aio-state-migrate-0123456789abcdef'
}))

let Migrate, StateBaseCommand
beforeAll(async () => {
  // eslint-disable-next-line node/no-unsupported-features/es-syntax
  ({ Migrate } = await import('../../../../src/commands/app/state/migrate.js'));
  // eslint-disable-next-line node/no-unsupported-features/es-syntax
  ({ StateBaseCommand } = await import('../../../../src/StateBaseCommand.js'))
})

/** @type {import('@jest/globals').jest.Mock} */
const mockPromptInput = global.getPromptInstanceMock().input
const { imsGetTokenMock } = global.getImsMock()

const NS = 'test-namespace'
const ACTION = 'aio-state-migrate-0123456789abcdef'

const newReport = (fields = {}) => ({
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
// what the command returns: the sum of all rounds
const total = (fields = {}) => {
  const { continuationToken, ...report } = newReport(fields)
  return { omitted: {}, ...report }
}
const activation = (result, status = 'success') => ({ status, success: status === 'success', result })

describe('prototype', () => {
  test('extends', () => {
    expect(Migrate.prototype instanceof StateBaseCommand).toBe(true)
  })
  test('flags', () => {
    expect(Object.keys(Migrate.flags).sort()).toEqual(['dry-run', 'force', 'region', 'round-seconds'])
    expect(Migrate.flags.region.options).toEqual(['amer', 'emea', 'apac', 'aus'])
    expect(Migrate.flags['round-seconds'].hidden).toBe(true)
    expect(Migrate.enableJsonFlag).toEqual(true)
  })
  test('description and examples', () => {
    expect(Migrate.description).toEqual(expect.stringContaining('temporary action'))
    expect(Migrate.examples.length).toBeGreaterThan(0)
  })
})

describe('run', () => {
  let command
  const init = async (argv) => {
    command.argv = argv
    await command.init()
  }

  beforeEach(() => {
    command = new Migrate([])
    command.config = { runHook: jest.fn().mockResolvedValue({}) }
    Migrate.pollIntervalMs = 0
    mockAssertUser.mockReset()
    mockAssertUser.mockResolvedValue({ orgId: '12345' })
    mockBuildActionCode.mockReset()
    mockBuildActionCode.mockResolvedValue('CODE')
    mockRuntimeClient.mockClear()
    Object.values(mockRuntime).forEach(m => m.mockReset())
    mockRuntime.createAction.mockResolvedValue({})
    mockRuntime.invoke.mockResolvedValue('act1')
    mockRuntime.deleteAction.mockResolvedValue()
    mockRuntime.getActivationResponse.mockResolvedValue(activation({ report: newReport() }))
  })
  afterEach(() => {
    process.exitCode = undefined
  })

  test('checks the user, asks for confirmation, migrates in a temporary action, then deletes it', async () => {
    await init([])
    mockPromptInput.mockResolvedValue(NS)
    mockRuntime.getActivationResponse
      .mockResolvedValueOnce(null) // still running
      .mockResolvedValueOnce(activation({ report: newReport({ scanned: 3, migrated: 2, skippedNewerInV5: 1 }) }))

    await expect(command.run()).resolves.toEqual(total({ scanned: 3, migrated: 2, skippedNewerInV5: 1 }))

    expect(imsGetTokenMock).toHaveBeenCalledWith('cli')
    expect(mockAssertUser).toHaveBeenCalledWith({ imsToken: 'test-access-token', namespace: NS, env: 'prod' })
    expect(stderr.output).toEqual(expect.stringContaining(`stored by @adobe/aio-lib-state v3 (and below) in '${NS}'`))
    expect(stderr.output).toEqual(expect.stringContaining('a temporary action is deployed'))
    expect(mockPromptInput).toHaveBeenCalledWith({ message: `confirm migration by typing: '${NS}'` }, { output: process.stderr })

    expect(mockRuntimeClient).toHaveBeenCalledWith({ apihost: 'https://adobeioruntime.net', namespace: NS, auth: 'auth' })
    expect(mockBuildActionCode).toHaveBeenCalledWith({ namespace: NS, env: 'prod', expiresAt: expect.any(Number) })
    const { expiresAt } = mockBuildActionCode.mock.calls[0][0]
    expect(expiresAt - new Date('2000-01-01').getTime()).toBeGreaterThanOrEqual(24 * 3600 * 1000)
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(24 * 3600 * 1000)
    expect(mockRuntime.createAction).toHaveBeenCalledWith(ACTION, 'CODE', 300000 + 600000)
    expect(mockRuntime.invoke).toHaveBeenCalledWith(ACTION, {
      imsToken: 'test-access-token', region: 'amer', dryRun: false, maxDurationMs: 300000, continuationToken: undefined
    })
    expect(mockRuntime.getActivationResponse).toHaveBeenCalledWith('act1')
    expect(mockRuntime.deleteAction).toHaveBeenCalledWith(ACTION)

    expect(stderr.output).toEqual(expect.stringContaining(`> deploying temporary action '${ACTION}' in '${NS}'`))
    expect(stderr.output).toEqual(expect.stringContaining('> round 1: scanned 3, migrated 2, already in current storage 1, problems 0'))
    expect(stderr.output).toEqual(expect.stringContaining(`> deleted temporary action '${ACTION}'`))
    expect(stdout.output).toEqual(expect.stringContaining(`migrated '${NS}' (region 'amer')`))
    expect(stdout.output).toMatch(/migrated: +2/)
    expect(stdout.output).toMatch(/already in current storage: +1/)
    expect(process.exitCode).toBeUndefined()
  })

  test('large namespaces: several rounds, each continues the previous one', async () => {
    await init(['--force', '--round-seconds', '10'])
    mockRuntime.getActivationResponse
      .mockResolvedValueOnce(activation({ report: newReport({ scanned: 100, migrated: 99, invalidKeys: [{ key: 'a:b', reason: 'x' }], done: false, continuationToken: 't1' }) }))
      .mockResolvedValueOnce(activation({ report: newReport({ scanned: 50, migrated: 50, infiniteTtlCapped: 10, omitted: { invalidKeys: 2 } }) }))

    await expect(command.run()).resolves.toEqual(total({
      scanned: 150, migrated: 149, infiniteTtlCapped: 10, invalidKeys: [{ key: 'a:b', reason: 'x' }], omitted: { invalidKeys: 2 }
    }))

    expect(mockRuntime.createAction).toHaveBeenCalledWith(ACTION, 'CODE', 10000 + 600000)
    expect(mockRuntime.invoke.mock.calls.map(c => c[1].continuationToken)).toEqual([undefined, 't1'])
    // user check + one fresh token per round
    expect(imsGetTokenMock).toHaveBeenCalledTimes(3)
    expect(mockRuntime.invoke.mock.calls[1][1].maxDurationMs).toBe(10000)
    expect(stderr.output).toEqual(expect.stringContaining('> round 1: scanned 100, migrated 99, already in current storage 0, problems 1'))
    expect(stderr.output).toEqual(expect.stringContaining('> round 2: scanned 150, migrated 149, already in current storage 0, problems 3'))
    expect(stdout.output).toEqual(expect.stringContaining('invalid keys (allowed characters: a-zA-Z0-9-_.): 3\n    a:b\n' +
      '    ... and 2 more not listed (too many), they are reported again on the next run'))
    expect(mockRuntime.deleteAction).toHaveBeenCalledTimes(1)
  })

  test('uses the configured I/O Runtime API host', async () => {
    global.fakeConfig['runtime.apihost'] = 'https://custom.example.com'
    await init(['--force'])
    await command.run()
    expect(mockRuntimeClient).toHaveBeenCalledWith(expect.objectContaining({ apihost: 'https://custom.example.com' }))
  })

  test('stage', async () => {
    global.getCliEnvMock().mockReturnValue('stage')
    await init(['--force'])
    await command.run()
    expect(mockAssertUser).toHaveBeenCalledWith(expect.objectContaining({ env: 'stage' }))
    expect(mockBuildActionCode).toHaveBeenCalledWith(expect.objectContaining({ env: 'stage' }))
  })

  test('stage only supports amer: fails before anything else', async () => {
    global.getCliEnvMock().mockReturnValue('stage')
    await init(['--force', '--region', 'emea'])
    await expect(command.run()).rejects.toThrow("the stage environment only supports the 'amer' region")
    expect(imsGetTokenMock).not.toHaveBeenCalled()
    expect(mockRuntime.createAction).not.toHaveBeenCalled()
  })

  test('a missing action bundle fails before the confirmation', async () => {
    await init([])
    mockBuildActionCode.mockRejectedValue(new Error('the migration action bundle is missing'))
    await expect(command.run()).rejects.toThrow('the migration action bundle is missing')
    expect(mockPromptInput).not.toHaveBeenCalled()
  })

  test('confirmation mismatch aborts before anything is deployed', async () => {
    await init([])
    mockPromptInput.mockResolvedValue('nope')
    await expect(command.run()).rejects.toThrow('confirmation did not match, aborted')
    expect(mockRuntime.createAction).not.toHaveBeenCalled()
  })

  test('--force skips the confirmation', async () => {
    await init(['--force', '--region', 'emea'])
    await command.run()
    expect(mockPromptInput).not.toHaveBeenCalled()
    expect(mockRuntime.invoke).toHaveBeenCalledWith(ACTION, expect.objectContaining({ region: 'emea', dryRun: false }))
    expect(stdout.output).toEqual(expect.stringContaining("(region 'emea')"))
  })

  test('--dry-run never asks and changes nothing', async () => {
    await init(['--dry-run'])
    mockRuntime.getActivationResponse.mockResolvedValue(activation({ report: newReport({ dryRun: true, scanned: 5, migrated: 4, expired: 1 }) }))

    await command.run()

    expect(mockPromptInput).not.toHaveBeenCalled()
    expect(mockRuntime.invoke).toHaveBeenCalledWith(ACTION, expect.objectContaining({ dryRun: true }))
    expect(stderr.output).toEqual(expect.stringContaining('> round 1: scanned 5, to migrate 4, already in current storage 0, problems 0'))
    expect(stdout.output).toEqual(expect.stringContaining(`dry run for '${NS}' (region 'amer'), nothing was changed`))
    expect(stdout.output).toMatch(/to migrate: +4/)
    expect(stdout.output).toMatch(/expired: +1/)
  })

  test('--json prints nothing else and returns the report', async () => {
    await init(['--force', '--json'])
    mockRuntime.getActivationResponse.mockResolvedValue(activation({ report: newReport({ scanned: 1, migrated: 1 }) }))
    await expect(command.run()).resolves.toEqual(total({ scanned: 1, migrated: 1 }))
    expect(stdout.output).toBe('')
    expect(stderr.output).toBe('')
  })

  describe('user checks', () => {
    test('not logged in', async () => {
      await init(['--force'])
      imsGetTokenMock.mockRejectedValue(new Error('no context'))
      await expect(command.run()).rejects.toThrow("this command requires a logged in user, please run 'aio login' (no context)")
      expect(mockRuntime.createAction).not.toHaveBeenCalled()
    })

    test('no token', async () => {
      await init(['--force'])
      imsGetTokenMock.mockResolvedValue(undefined)
      await expect(command.run()).rejects.toThrow("this command requires a logged in user, please run 'aio login'")
      expect(mockAssertUser).not.toHaveBeenCalled()
    })

    test('user may not access the namespace', async () => {
      await init([])
      mockAssertUser.mockRejectedValue(new Error('the logged in user is not a member'))
      await expect(command.run()).rejects.toThrow('the logged in user is not a member')
      expect(mockPromptInput).not.toHaveBeenCalled()
      expect(mockRuntime.createAction).not.toHaveBeenCalled()
    })
  })

  describe('reports', () => {
    test('lists keys that were not migrated', async () => {
      await init(['--force'])
      mockRuntime.getActivationResponse.mockResolvedValue(activation({
        report: newReport({
          scanned: 4,
          infiniteTtlCapped: 2,
          invalidKeys: [{ key: 'a:b', reason: 'x' }],
          invalidValues: [{ key: 'empty', reason: 'x' }],
          tooLarge: [{ key: 'big', bytes: 2000000 }]
        })
      }))

      await command.run()

      expect(stdout.output).toMatch(/of which now expire in 1 year: +2/)
      expect(stdout.output).toMatch(/not migrated \(left in v3\): +3/)
      expect(stdout.output).toEqual(expect.stringContaining('invalid keys (allowed characters: a-zA-Z0-9-_.): 1\n    a:b'))
      expect(stdout.output).toEqual(expect.stringContaining('empty values: 1\n    empty'))
      expect(stdout.output).toEqual(expect.stringContaining('values larger than 1MB: 1\n    big (2000000 bytes)'))
      expect(stdout.output).not.toEqual(expect.stringContaining('failed:'))
      expect(process.exitCode).toBeUndefined()
    })

    test('long lists are truncated', async () => {
      await init(['--force'])
      const invalidKeys = Array.from({ length: 25 }, (_, i) => ({ key: `bad:${i}`, reason: 'x' }))
      mockRuntime.getActivationResponse.mockResolvedValue(activation({ report: newReport({ scanned: 25, invalidKeys }) }))

      await command.run()

      expect(stdout.output).toEqual(expect.stringContaining('    bad:19\n'))
      expect(stdout.output).not.toEqual(expect.stringContaining('bad:20'))
      expect(stdout.output).toEqual(expect.stringContaining('... and 5 more, use --json for the full list'))
    })

    test('failed keys: warning and exit code 1', async () => {
      await init(['--force'])
      const failed = [{ key: 'k', code: 'ERROR_INTERNAL', message: 'boom' }]
      mockRuntime.getActivationResponse.mockResolvedValue(activation({ report: newReport({ scanned: 2, migrated: 1, failed }) }))

      await expect(command.run()).resolves.toEqual(total({ scanned: 2, migrated: 1, failed }))

      expect(stdout.output).toEqual(expect.stringContaining('failed: 1\n    k: boom'))
      expect(stderr.output).toEqual(expect.stringContaining('1 key-values failed to migrate, run the command again to retry'))
      expect(process.exitCode).toBe(1)
    })
  })

  describe('errors', () => {
    test('a migration that stops prints the report so far, fails, and deletes the action', async () => {
      await init(['--force'])
      mockRuntime.getActivationResponse.mockResolvedValue(activation({
        report: newReport({ scanned: 7, migrated: 6, done: false }),
        error: { code: 'ERROR_BAD_CREDENTIALS', message: 'storage limit reached' }
      }, 'application error'))

      const error = await command.run().catch(e => e)

      expect(error.message).toBe('storage limit reached')
      expect(error.code).toBe('ERROR_BAD_CREDENTIALS')
      expect(error.migrationReport).toEqual(expect.objectContaining({ scanned: 7 }))
      expect(stdout.output).toMatch(/migrated: +6/)
      expect(mockRuntime.deleteAction).toHaveBeenCalledWith(ACTION)
    })

    test('a migration that stops with --json only fails', async () => {
      await init(['--force', '--json'])
      mockRuntime.getActivationResponse.mockResolvedValue(activation({ report: newReport({ scanned: 3 }), error: { message: 'stopped' } }))
      await expect(command.run()).rejects.toThrow('stopped')
      expect(stdout.output).toBe('')
    })

    test('the action rejects the request: no report', async () => {
      await init(['--force'])
      mockRuntime.getActivationResponse.mockResolvedValue(activation({ error: { code: 'MigrationAuthError', status: 401, message: 'token expired' } }, 'application error'))
      await expect(command.run()).rejects.toThrow('token expired')
      expect(stdout.output).toBe('')
      expect(mockRuntime.deleteAction).toHaveBeenCalled()
    })

    test('I/O Runtime error, e.g. timeout', async () => {
      await init(['--force'])
      mockRuntime.getActivationResponse.mockResolvedValue(activation({ error: 'The action exceeded its time limits' }, 'developer error'))
      await expect(command.run()).rejects.toThrow('the migration action failed (developer error): The action exceeded its time limits')
    })

    test('empty result', async () => {
      await init(['--force'])
      mockRuntime.getActivationResponse.mockResolvedValue({ status: 'whisk internal error', success: false })
      await expect(command.run()).rejects.toThrow('the migration action failed (whisk internal error): no result')
    })

    test('polling survives transient errors', async () => {
      await init(['--force'])
      const network = new Error('fetch failed')
      mockRuntime.getActivationResponse
        .mockRejectedValueOnce(network).mockRejectedValueOnce(network).mockResolvedValueOnce(null)
        .mockRejectedValueOnce(network).mockRejectedValueOnce(network).mockRejectedValueOnce(network).mockRejectedValueOnce(network)
        .mockResolvedValueOnce(activation({ report: newReport({ scanned: 1, migrated: 1 }) }))
      await expect(command.run()).resolves.toEqual(total({ scanned: 1, migrated: 1 }))
    })

    test('polling gives up after 5 errors in a row, the action is still deleted', async () => {
      await init(['--force'])
      mockRuntime.getActivationResponse.mockRejectedValue(new Error('fetch failed'))
      await expect(command.run()).rejects.toThrow('could not get the result of the migration action (activation act1): fetch failed')
      expect(mockRuntime.getActivationResponse).toHaveBeenCalledTimes(5)
      expect(mockRuntime.deleteAction).toHaveBeenCalled()
    })

    test('no result before the deadline', async () => {
      await init(['--force'])
      await expect(command.runRound(mockRuntime, ACTION, {}, -3 * 60 * 1000)).resolves.toEqual({
        error: { code: 'ERROR_MIGRATION_ACTION', message: 'no result from the migration action (activation act1)' }
      })
      expect(mockRuntime.getActivationResponse).not.toHaveBeenCalled()
    })

    test('deploy fails', async () => {
      await init(['--force'])
      mockRuntime.createAction.mockRejectedValue(new Error('status 401: the namespace auth (AIO_RUNTIME_AUTH) is invalid'))
      await expect(command.run()).rejects.toThrow('the namespace auth (AIO_RUNTIME_AUTH) is invalid')
      expect(mockRuntime.invoke).not.toHaveBeenCalled()
    })

    test('invoke fails: the action is still deleted', async () => {
      await init(['--force'])
      mockRuntime.invoke.mockRejectedValue(new Error('status 429'))
      await expect(command.run()).rejects.toThrow('status 429')
      expect(mockRuntime.deleteAction).toHaveBeenCalledWith(ACTION)
    })

    test('the action cannot be deleted: warning', async () => {
      await init(['--force'])
      mockRuntime.deleteAction.mockRejectedValue(new Error('status 502'))
      await command.run()
      expect(stderr.output).toEqual(expect.stringContaining(`could not delete the temporary action '${ACTION}'`))
      expect(stderr.output).toEqual(expect.stringContaining(`aio rt action delete ${ACTION}`))
    })

    test('Ctrl+C deletes the action and exits', async () => {
      await init(['--force'])
      const listenersBefore = process.listenerCount('SIGINT')
      const exit = jest.spyOn(process, 'exit').mockImplementation(() => {})
      let interrupted
      mockRuntime.getActivationResponse.mockImplementation(async () => {
        if (!interrupted) {
          interrupted = new Promise(resolve => process.listeners('SIGINT').at(-1)().then(resolve))
          await interrupted
        }
        return activation({ report: newReport() })
      })

      await command.run()

      expect(exit).toHaveBeenCalledWith(130)
      expect(mockRuntime.deleteAction).toHaveBeenCalledTimes(1)
      expect(process.listenerCount('SIGINT')).toBe(listenersBefore)
      exit.mockRestore()
    })

    test('Ctrl+C during the final delete: exits only once the action is deleted', async () => {
      await init(['--force'])
      const exit = jest.spyOn(process, 'exit').mockImplementation(() => {})
      let finishDelete
      let deleteStarted
      const started = new Promise(resolve => { deleteStarted = resolve })
      mockRuntime.deleteAction.mockImplementation(() => new Promise(resolve => {
        finishDelete = resolve
        deleteStarted()
      }))
      const run = command.run()
      // interrupt once the delete started
      await started
      const interrupt = process.listeners('SIGINT').at(-1)()
      expect(exit).not.toHaveBeenCalled()
      finishDelete()
      await interrupt
      await run
      expect(exit).toHaveBeenCalledWith(130)
      expect(mockRuntime.deleteAction).toHaveBeenCalledTimes(1)
      exit.mockRestore()
    })

    test('Ctrl+C during the deploy: the action is deleted once deployed', async () => {
      await init(['--force'])
      const listenersBefore = process.listenerCount('SIGTERM')
      const exit = jest.spyOn(process, 'exit').mockImplementation(() => {})
      mockRuntime.createAction.mockImplementation(async () => {
        await process.listeners('SIGTERM').at(-1)()
        expect(mockRuntime.deleteAction).not.toHaveBeenCalled()
        return {}
      })

      await command.run()

      expect(exit).toHaveBeenCalledWith(130)
      expect(mockRuntime.deleteAction).toHaveBeenCalledTimes(1)
      expect(process.listenerCount('SIGTERM')).toBe(listenersBefore)
      exit.mockRestore()
    })

    test('deploy fails: nothing to delete', async () => {
      await init(['--force'])
      mockRuntime.createAction.mockRejectedValue(new Error('status 500'))
      await expect(command.run()).rejects.toThrow('status 500')
      expect(mockRuntime.deleteAction).not.toHaveBeenCalled()
    })
  })
})
