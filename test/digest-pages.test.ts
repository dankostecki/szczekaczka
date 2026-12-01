// The owner's files of the news are copied to GitHub Pages (.github/workflows/pages.yml): workers.dev answers some agents with Cloudflare's
// error 1010, which cannot be turned off there. Every file of DIGESTS is copied, on a schedule after each span ends, in winter and in summer
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DIGESTS } from '../worker/digest'
import { warsawAt } from '../worker/briefing/time'

const yml = readFileSync(join(process.cwd(), '.github/workflows/pages.yml'), 'utf8') // npm test runs from the repository

test('every file of the news is copied, under the same name', () => {
  const names = yml.match(/for f in ([^;]+);/)![1].trim().split(/\s+/)
  assert.deepEqual(names.map((n) => `/api/${n}.json`).sort(), DIGESTS.map((d) => d.path).sort())
})

test('a copy runs 5 to 20 minutes after each span ends, in winter and in summer', () => {
  const runs: number[] = [] // UTC minutes of the day
  for (const [, min, hours] of yml.matchAll(/cron: '(\d+) ([\d,]+) \* \* \*'/g)) for (const h of hours.split(',')) runs.push(Number(h) * 60 + Number(min))
  for (const day of ['2026-01-15', '2026-07-15']) {
    for (const d of DIGESTS) {
      const end = new Date(warsawAt(day, d.to)), endMin = end.getUTCHours() * 60 + end.getUTCMinutes()
      assert.ok(runs.some((r) => r - endMin >= 5 && r - endMin <= 20), `${d.key} ${day}`)
    }
  }
})
