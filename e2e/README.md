# End-to-end tests

They run against real services and are not part of `npm test` or CI.

## State commands: `npm run e2e`

Runs `e2e.js` (put, get, list, delete) against the namespace configured in `.env` (`AIO_RUNTIME_NAMESPACE`,
`AIO_RUNTIME_AUTH`).

## Migration from the legacy (v3) State storage: `npm run e2e:migrate`

Runs [migrate.e2e.js](./migrate.e2e.js): `aio app state migrate` end to end, plus security checks of its temporary
action.

The legacy storage only accepts connections from I/O Runtime, so test data is written and checked by a helper action,
[runtime/seed-action.js](./runtime/seed-action.js), which uses the real `@adobe/aio-lib-state` v3 (`aio-lib-state-v3`
dev dependency). The test bundles and deploys it, and deletes it at the end.

Prerequisites:

1. A **dedicated** namespace with its auth in `.env` at the repo root. The test migrates the whole namespace. For
   stage, create a project in the stage Developer Console and add `AIO_CLI_ENV=stage`:

   ```sh
   AIO_RUNTIME_NAMESPACE=development-123456-myproject
   AIO_RUNTIME_AUTH=<auth>
   AIO_CLI_ENV=stage
   ```

2. A logged in user who is a developer or admin of the namespace's org: `aio login` (with `AIO_CLI_ENV=stage` for
   stage).

What it checks (takes ~8 minutes):

- seeds 606 v3 items: 600 strings, an object, a never-expiring key, a key that expires right away, a key that also has a
  newer value in v5, a key that is invalid in v5 and a 1.2 MB value
- `--dry-run --json`: report, nothing changed
- `--force --round-seconds 10`: several rounds, then both stores are checked (all keys in v5, none left in v3, object
  stored as JSON, never-expiring key expires in 365 days, newer v5 value kept, invalid key and large value left in v3)
- re-run: only the 2 keys that can't be migrated are found
- no temporary action is left
- a deployed migration action rejects: no or invalid user token (401), unknown params or invalid region (400), a
  different namespace (403), expiry (410), calls without or with a wrong namespace auth (401), its web URL (404); it
  accepts a valid user token; the token is not in the activation records
