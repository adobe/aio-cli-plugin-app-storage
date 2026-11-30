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

import chalk from 'chalk'
import { Flags } from '@oclif/core'
import config from '@adobe/aio-lib-core-config'
import { getCliEnv } from '@adobe/aio-lib-env'
import aioLibIms from '@adobe/aio-lib-ims'
import { StateBaseCommand } from '../../../StateBaseCommand.js'
import { CONFIG_RUNTIME_AUTH } from '../../../constants/global.js'
import { assertUserCanAccessNamespace } from '../../../migration/auth.js'
import { DEFAULT_APIHOST, RuntimeClient, buildActionCode, newActionName } from '../../../migration/runtime.js'

// max problem keys printed per category, the full list is available with --json
const MAX_LISTED_KEYS = 20
const CONFIG_RUNTIME_APIHOST = 'runtime.apihost'
const DEFAULT_ROUND_SECONDS = 5 * 60
// margin for the page that is still processed when the round time is reached (rate limit retries can slow it down)
const ACTION_TIMEOUT_MARGIN_MS = 10 * 60 * 1000
// the action refuses to run after this time, in case it could not be deleted
const ACTION_LIFETIME_MS = 24 * 60 * 60 * 1000
// the stage State service only runs in this region
const STAGE_REGION = 'amer'
const MAX_POLL_ERRORS = 5
const LIST_FIELDS = ['invalidKeys', 'invalidValues', 'tooLarge', 'failed']
const COUNT_FIELDS = ['scanned', 'migrated', 'skippedNewerInV5', 'expired', 'infiniteTtlCapped']

export class Migrate extends StateBaseCommand {
  async run () {
    const { 'dry-run': dryRun, force, json } = this.flags
    const roundMs = this.flags['round-seconds'] * 1000
    const env = getCliEnv()
    if (env === 'stage' && this.region !== STAGE_REGION) {
      this.error(`the stage environment only supports the '${STAGE_REGION}' region`)
    }

    // 1. who runs it: the logged in user must be a developer or admin of the org that owns the namespace
    try {
      await assertUserCanAccessNamespace({ imsToken: await this.getUserToken(), namespace: this.rtNamespace, env })
    } catch (e) {
      this.error(e.message)
    }
    const code = await buildActionCode({ namespace: this.rtNamespace, env, expiresAt: Date.now() + ACTION_LIFETIME_MS })

    if (!dryRun && !force) {
      await this.confirm()
    }

    // 2. the legacy storage only accepts I/O Runtime: run the migration in a temporary action of the namespace
    const runtime = new RuntimeClient({
      apihost: config.get(CONFIG_RUNTIME_APIHOST) || DEFAULT_APIHOST,
      namespace: this.rtNamespace,
      auth: config.get(CONFIG_RUNTIME_AUTH)
    })
    const actionName = newActionName()
    const timeoutMs = roundMs + ACTION_TIMEOUT_MARGIN_MS

    let created = false
    let deletion
    // every caller (end of run, Ctrl+C) waits for the same deletion
    const deleteAction = () => {
      if (created && !deletion) {
        deletion = runtime.deleteAction(actionName).then(
          () => this.progress(json, `> deleted temporary action '${actionName}'`),
          (e) => this.warn(`could not delete the temporary action '${actionName}', please delete it with ` +
            `'aio rt action delete ${actionName}' (it stops working after 24 hours): ${e.message}`)
        )
      }
      return deletion
    }
    // Ctrl+C or termination: delete the action first. During the deploy, it is deleted once the deploy returns.
    let interrupted = false
    const exitAfterCleanup = async () => {
      await deleteAction()
      // eslint-disable-next-line no-process-exit
      process.exit(130)
    }
    const onInterrupt = async () => {
      interrupted = true
      if (created) {
        await exitAfterCleanup()
      }
    }
    const signals = ['SIGINT', 'SIGTERM']
    signals.forEach(signal => process.once(signal, onInterrupt))

    const total = newReport(dryRun)
    try {
      this.progress(json, `> deploying temporary action '${actionName}' in '${this.rtNamespace}'`)
      await runtime.createAction(actionName, code, timeoutMs)
      created = true
      if (interrupted) {
        await exitAfterCleanup()
      }

      let continuationToken
      let round = 0
      do {
        round++
        // a fresh token for every round: long migrations can outlast a token, aio-lib-ims renews it
        const imsToken = await this.getUserToken()
        const result = await this.runRound(runtime, actionName, {
          imsToken, region: this.region, dryRun, maxDurationMs: roundMs, continuationToken
        }, timeoutMs)
        if (result.report) {
          addReport(total, result.report)
          this.progress(json, `> round ${round}: scanned ${total.scanned}, ${dryRun ? 'to migrate' : 'migrated'} ` +
            `${total.migrated}, already in current storage ${total.skippedNewerInV5}, problems ${countProblems(total)}`)
        }
        if (result.error) {
          const error = new Error(result.error.message)
          error.code = result.error.code
          error.migrationReport = total
          throw error
        }
        continuationToken = result.report.continuationToken
        total.done = result.report.done
      } while (!total.done)
    } catch (e) {
      // only worth printing if some keys were processed
      if (total.scanned > 0 && !json) {
        this.logReport(total)
      }
      throw e
    } finally {
      await deleteAction()
      signals.forEach(signal => process.removeListener(signal, onInterrupt))
    }

    if (!json) {
      this.logReport(total)
    }
    if (total.failed.length > 0) {
      this.warn(`${total.failed.length} key-values failed to migrate, run the command again to retry`)
      process.exitCode = 1
    }
    return total // --json
  }

  /**
   * @returns {Promise<string>} the IMS access token of the logged in user
   */
  async getUserToken () {
    let token
    try {
      token = await aioLibIms.getToken('cli')
    } catch (e) {
      this.error(`this command requires a logged in user, please run 'aio login' (${e.message})`)
    }
    if (!token) {
      this.error('this command requires a logged in user, please run \'aio login\'')
    }
    return token
  }

  async confirm () {
    process.stderr.write(chalk.yellow(
`This moves all key-values stored by @adobe/aio-lib-state v3 (and below) in '${this.rtNamespace}'
to the current State storage in region '${this.region}':
  - moved key-values are deleted from the v3 storage
  - values that are not strings are stored as JSON strings
  - key-values that never expired now expire after 1 year
  - existing key-values are never overwritten
  - a temporary action is deployed to '${this.rtNamespace}' to run the migration, and deleted afterwards
Make sure no action of this namespace still uses @adobe/aio-lib-state v3.
`))
    // eslint-disable-next-line node/no-unsupported-features/es-syntax
    const { input } = await import('@inquirer/prompts')
    const res = await input(
      { message: `confirm migration by typing: '${this.rtNamespace}'` },
      // write prompt to stderr for clean --json output
      { output: process.stderr }
    )
    if (res !== this.rtNamespace) {
      this.error('confirmation did not match, aborted')
    }
  }

  /**
   * Invokes one migration round and waits for its result.
   *
   * @param {RuntimeClient} runtime runtime client
   * @param {string} actionName action name
   * @param {object} params action params
   * @param {number} timeoutMs action timeout
   * @returns {Promise<object>} the action result: `report` and/or `error`
   */
  async runRound (runtime, actionName, params, timeoutMs) {
    const activationId = await runtime.invoke(actionName, params)
    const deadline = Date.now() + timeoutMs + 2 * 60 * 1000
    let pollErrors = 0
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, Migrate.pollIntervalMs))
      let response
      try {
        response = await runtime.getActivationResponse(activationId)
        pollErrors = 0
      } catch (e) {
        // the action keeps running, only give up if polling keeps failing (e.g. network down)
        if (++pollErrors >= MAX_POLL_ERRORS) {
          throw new Error(`could not get the result of the migration action (activation ${activationId}): ${e.message}`)
        }
        continue
      }
      if (response) {
        const result = response.result || {}
        // a string error comes from I/O Runtime itself, e.g. a timeout
        if (typeof result.error === 'string' || (!result.report && !result.error)) {
          return { error: { code: 'ERROR_MIGRATION_ACTION', message: `the migration action failed (${response.status}): ${result.error || 'no result'}` } }
        }
        return result
      }
    }
    return { error: { code: 'ERROR_MIGRATION_ACTION', message: `no result from the migration action (activation ${activationId})` } }
  }

  /**
   * @param {boolean} json true if --json
   * @param {string} message progress message, written to stderr
   */
  progress (json, message) {
    if (!json) {
      process.stderr.write(chalk.dim(`${message}\n`))
    }
  }

  /**
   * Prints a human readable migration report to stdout.
   *
   * @param {object} report the aio-lib-state migration report
   */
  logReport (report) {
    const title = report.dryRun
      ? `dry run for '${this.rtNamespace}' (region '${this.region}'), nothing was changed`
      : `migrated '${this.rtNamespace}' (region '${this.region}')`
    this.log(
`${title}
  scanned:                          ${report.scanned}
  ${report.dryRun ? 'to migrate:   ' : 'migrated:     '}                    ${report.migrated}
    of which now expire in 1 year:  ${report.infiniteTtlCapped}
  already in current storage:       ${report.skippedNewerInV5}
  expired:                          ${report.expired}
  not migrated (left in v3):        ${countProblems(report)}`
    )
    this.logKeys('invalid keys (allowed characters: a-zA-Z0-9-_.)', report, 'invalidKeys', k => `${k.key}`)
    this.logKeys('empty values', report, 'invalidValues', k => `${k.key}`)
    this.logKeys('values larger than 1MB', report, 'tooLarge', k => `${k.key} (${k.bytes} bytes)`)
    this.logKeys('failed', report, 'failed', k => `${k.key}: ${k.message}`)
  }

  /**
   * @param {string} label category label
   * @param {object} report the report
   * @param {string} field report list field
   * @param {Function} format formats one entry
   */
  logKeys (label, report, field, format) {
    const entries = report[field]
    const omitted = report.omitted[field] || 0
    if (entries.length + omitted === 0) {
      return
    }
    const lines = entries.slice(0, MAX_LISTED_KEYS).map(e => `    ${format(e)}`)
    const more = entries.length - lines.length
    if (more > 0) {
      lines.push(`    ... and ${more} more, use --json for the full list`)
    }
    if (omitted > 0) {
      lines.push(`    ... and ${omitted} more not listed (too many), they are reported again on the next run`)
    }
    this.log(`  ${label}: ${entries.length + omitted}\n${lines.join('\n')}`)
  }
}

/**
 * @param {boolean} dryRun dry run
 * @returns {object} an empty report
 */
function newReport (dryRun) {
  const report = { dryRun, done: false, omitted: {} }
  COUNT_FIELDS.forEach(f => { report[f] = 0 })
  LIST_FIELDS.forEach(f => { report[f] = [] })
  return report
}

/**
 * Adds the report of one round to the total.
 *
 * @param {object} total total report
 * @param {object} report round report
 */
function addReport (total, report) {
  COUNT_FIELDS.forEach(f => { total[f] += report[f] })
  LIST_FIELDS.forEach(f => { total[f].push(...report[f]) })
  Object.entries(report.omitted || {}).forEach(([f, n]) => { total.omitted[f] = (total.omitted[f] || 0) + n })
}

/**
 * @param {object} report the migration report
 * @returns {number} number of keys that were not migrated
 */
function countProblems (report) {
  return LIST_FIELDS.reduce((sum, f) => sum + report[f].length + (report.omitted[f] || 0), 0)
}

Migrate.pollIntervalMs = 3000

Migrate.description = `Migrate key-values from the legacy State storage (@adobe/aio-lib-state v3 and below)

The legacy storage only accepts connections from I/O Runtime, so the migration runs in a temporary action that is
deployed to your namespace and deleted afterwards. Requires a logged in user ('aio login') who is a developer or admin
of the organization that owns the namespace.`
Migrate.examples = [
  '$ aio app state migrate --dry-run',
  '$ aio app state migrate',
  '$ aio app state migrate --region emea',
  '$ aio app state migrate --json --force'
]

Migrate.flags = {
  ...StateBaseCommand.flags,
  'dry-run': Flags.boolean({
    description: 'only report what would be migrated, nothing is changed',
    default: false
  }),
  force: Flags.boolean({
    description: '[use with caution!] no confirmation prompt',
    default: false
  }),
  'round-seconds': Flags.integer({
    description: 'max duration of one migration round, large namespaces are migrated in several rounds',
    default: DEFAULT_ROUND_SECONDS,
    min: 10,
    max: 3600,
    hidden: true
  })
}
