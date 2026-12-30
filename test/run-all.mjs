// Run every public supervisor test suite, including the legacy tool mode.
// Usage: node test/run-all.mjs
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const suites = [
  { file: 'run-tests.mjs', label: 'run-tests (split default)', env: { DSH_SUPERVISOR_TOOLSET: 'split' } },
  { file: 'run-tests.mjs', label: 'run-tests (legacy)', env: { DSH_SUPERVISOR_TOOLSET: 'legacy' } },
  { file: 'split-tools-tests.mjs', label: 'split-tools-tests', env: {} },
  { file: 'report-and-purge-tests.mjs', label: 'report-and-purge-tests', env: {} },
  { file: 'reliability-tests.mjs', label: 'reliability-tests', env: {} },
  { file: 'message-delivery-tests.mjs', label: 'message-delivery-tests', env: {} },
  { file: 'queue-tests.mjs', label: 'queue-tests', env: {} },
  { file: 'schedule-tests.mjs', label: 'schedule-tests', env: {} },
  { file: 'restart-coordinator-tests.mjs', label: 'restart-coordinator-tests', env: {} },
  { file: 'restart-team-gate-tests.mjs', label: 'restart-team-gate-tests', env: {} },
  { file: 'restart-force-tests.mjs', label: 'restart-force-tests', env: {} },
  { file: 'approval-notification-tests.mjs', label: 'approval-notification-tests', env: {} },
  { file: 'session-overrides-tests.mjs', label: 'session-overrides-tests', env: {} },
]

for (const suite of suites) {
  console.log(`\n===== ${suite.label} =====`)
  const result = spawnSync(process.execPath, [path.join(here, suite.file)], {
    cwd: path.resolve(here, '..'),
    env: { ...process.env, ...suite.env },
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
