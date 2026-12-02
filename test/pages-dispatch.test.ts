// The Worker asks GitHub to copy the owner's files of the news to GitHub Pages when it has made a new one (worker/pages.ts)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterDispatch, dispatchRequest, DISPATCH_GIVE_UP_MS, DISPATCH_RETRY_MS, PAGES_REF, PAGES_WORKFLOW } from '../worker/pages'

test('the request runs the workflow that copies the files, on the branch the page is deployed from', async () => {
  const req = dispatchRequest('secret-token')
  assert.equal(req.method, 'POST')
  assert.equal(req.url, 'https://api.github.com/repos/dankostecki/szczekaczka/actions/workflows/pages.yml/dispatches')
  assert.equal(req.headers.get('authorization'), 'Bearer secret-token')
  assert.ok(req.headers.get('user-agent'), 'GitHub refuses a request without a User-Agent')
  assert.deepEqual(await req.json(), { ref: 'main' })
  // that workflow can be run so, from that branch, and copies the files
  const yml = readFileSync(join(process.cwd(), '.github/workflows', PAGES_WORKFLOW), 'utf8')
  assert.match(yml, /^\s+workflow_dispatch:/m)
  assert.match(yml, new RegExp(`branches: \\[${PAGES_REF}\\]`))
  assert.match(yml, /api\/\$f\.json/)
})

test('after GitHub answers: done; a failure tried again later, then left; a token refused not tried again', () => {
  const d = { since: 1_000, tryAt: 1_000 }
  assert.equal(afterDispatch(d, 204, 2_000), null)
  assert.deepEqual(afterDispatch(d, 500, 2_000), { since: 1_000, tryAt: 2_000 + DISPATCH_RETRY_MS })
  assert.deepEqual(afterDispatch(d, 0, 2_000), { since: 1_000, tryAt: 2_000 + DISPATCH_RETRY_MS }, 'no answer at all')
  assert.equal(afterDispatch(d, 500, 1_000 + DISPATCH_GIVE_UP_MS), null)
  for (const status of [401, 403, 404, 422]) assert.equal(afterDispatch(d, status, 2_000), null, String(status))
})
