// One object for the whole site: checks the feeds one at a time and sends changes to the hubs.
// Checking one feed per call keeps each call far below the 10 ms of CPU of the free plan.
import { DurableObject } from 'cloudflare:workers'
import { FEEDS, feedKey, renamedKey, renamedId, renamedItem, HUBS, HEARTBEAT_SECONDS, type FeedConfig } from '../src/lib/sources'
import { checkSeconds } from '../src/lib/schedule'
import type { Delta, FeedSnapshot, Heartbeat } from '../src/lib/protocol'
import type { BriefingPointer } from '../src/lib/briefing'
import type { PollerItems } from './briefing/collect'
import { checkFeed, type FeedState } from './feeds'
import { checkMacro, macroDueAt } from './macro'
import { translateNew } from './translate'
import { rateConfig, ratedFeed, rateNew, topMeta, type RateConfig } from './rate'
import { type Env, hub } from './env'
import { buildDigest, DIGESTS, DIGEST_VERSION, digestDue, nextDigestAt, partsOf, spanOf, type DigestMeta, type DigestSpec } from './digest'
import { afterDispatch, dispatchRequest, type PagesDispatch } from './pages'

const MIN_GAP_MS = 2000 // never wake up more often than this
const RETRY_SECONDS = 60 // after a failed check: try again in 1, 2, 4… minutes (never later than usual)

export class Poller extends DurableObject<Env> {
  private feeds = new Map<string, FeedState>()
  private v = 0
  private snapshotJson: string | null = null
  // JSON of each channel for the snapshot, so a change re-serialises one channel, not all
  private feedJson = new Map<string, string>()
  private lastPublish = 0
  // Sockets per hub as last reported; hubs with none are not sent anything. Unknown after a
  // restart, so every hub gets the first message.
  private sockets: number[] = Array(HUBS).fill(1)
  // Pages connected to each hub, as the hubs reported. Saved (when it changes), because the
  // object may be evicted from memory between two heartbeats.
  private online: number[] = Array(HUBS).fill(0)
  // The latest morning briefing (worker/briefing), as JSON for the snapshot: the page shows the way to it without asking
  private briefingJson: string | null = null
  // The ratings of importance (rate.ts): their settings, and what the snapshot says of them (null: none, the page has no "Top" tab)
  private rate: RateConfig
  private topJson: string | null
  // The technical files (digest.ts): what is kept of the latest one of each kind
  private digestMeta = new Map<string, DigestMeta>()
  // The copy of the files on GitHub Pages to ask for (pages.ts): since a file was made, until GitHub has the request
  private pagesDispatch: PagesDispatch | null = null

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.rate = rateConfig(env as unknown as Record<string, unknown>)
    if (this.rate.problems.length) console.log(`ratings: ${this.rate.problems.join('; ')}`)
    const top = topMeta(this.rate, !!env.AI)
    this.topJson = top ? JSON.stringify(top) : null
    ctx.blockConcurrencyWhile(async () => {
      const sql = ctx.storage.sql
      sql.exec('CREATE TABLE IF NOT EXISTS feeds (key TEXT PRIMARY KEY, state TEXT NOT NULL)')
      sql.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)')
      sql.exec('CREATE TABLE IF NOT EXISTS briefing (k TEXT PRIMARY KEY, v TEXT NOT NULL)')
      this.briefingJson = sql.exec<{ v: string }>("SELECT v FROM briefing WHERE k = 'latest'").toArray()[0]?.v ?? null
      // one file of each kind, in parts (the table of the single file before: gone)
      sql.exec('DROP TABLE IF EXISTS digest')
      sql.exec("DELETE FROM briefing WHERE k = 'digest'")
      sql.exec('CREATE TABLE IF NOT EXISTS digests (kind TEXT NOT NULL, part INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY (kind, part))')
      for (const row of sql.exec<{ k: string; v: string }>("SELECT k, v FROM briefing WHERE k LIKE 'digest:%'")) this.digestMeta.set(row.k.slice(7), JSON.parse(row.v))
      const dispatch = sql.exec<{ v: string }>("SELECT v FROM briefing WHERE k = 'pages:dispatch'").toArray()[0]?.v
      this.pagesDispatch = dispatch ? JSON.parse(dispatch) : null
      const known = new Set(FEEDS.map((f) => feedKey(f.source, f.label)))
      const removed: string[] = []
      const renamed: [string, string][] = []
      const rows = sql.exec<{ key: string; state: string }>('SELECT key, state FROM feeds').toArray()
      const stored = new Set(rows.map((r) => r.key))
      for (const row of rows) {
        const key = renamedKey(row.key)
        if (!known.has(key)) { removed.push(row.key); continue }
        if (key === row.key) { this.feeds.set(key, JSON.parse(row.state)); continue }
        if (stored.has(key)) { removed.push(row.key); continue } // already moved
        // A renamed channel ("ESPI:ESPI/EBI" -> "ESPI:BANKIER"): its news and ids move along, so
        // nothing comes back as new
        const s = JSON.parse(row.state) as FeedState
        this.feeds.set(key, { ...s, items: s.items.map(renamedItem), current: s.current?.map(renamedId) })
        renamed.push([row.key, key])
      }
      for (const [from, to] of renamed) {
        sql.exec('INSERT OR REPLACE INTO feeds (key, state) VALUES (?, ?)', to, JSON.stringify(this.feeds.get(to)))
        removed.push(from)
      }
      this.v = sql.exec<{ v: number }>("SELECT v FROM meta WHERE k = 'v'").toArray()[0]?.v ?? 0
      // The ratings switched on or off (or their languages changed) since the last start (kept beside the briefing's pointer): the version moves
      // on, so that open pages fetch the list again and show the "Top" tab, or stop showing it, without waiting for a news to change
      const topWas = sql.exec<{ v: string }>("SELECT v FROM briefing WHERE k = 'top'").toArray()[0]?.v ?? 'null'
      if (topWas !== (this.topJson ?? 'null')) {
        this.v++
        sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('v', ?)", this.v)
        sql.exec("INSERT OR REPLACE INTO briefing (k, v) VALUES ('top', ?)", this.topJson ?? 'null')
        console.log(`ratings: ${this.topJson ?? 'off'} (v${this.v})`)
      }
      for (const row of sql.exec<{ k: string; v: number }>("SELECT k, v FROM meta WHERE k LIKE 'online:%'")) {
        const i = Number(row.k.slice(7))
        if (i >= 0 && i < HUBS) this.online[i] = row.v
      }
      // A channel taken out of sources.ts: forget it, and move the version on so that
      // open pages fetch the list again (without its news)
      if (removed.length) {
        for (const key of removed) sql.exec('DELETE FROM feeds WHERE key = ?', key)
        this.v++
        sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('v', ?)", this.v)
        console.log(`removed channels: ${removed.join(', ')}${renamed.length ? ` (renamed: ${renamed.map(([a, b]) => `${a} -> ${b}`).join(', ')})` : ''} (v${this.v})`)
      }
    })
  }

  // ── Called by the Worker ──
  async snapshot(): Promise<string> {
    await this.ensureAlarm()
    if (!this.snapshotJson) {
      const feeds = FEEDS.map((f) => {
        const key = feedKey(f.source, f.label)
        let json = this.feedJson.get(key)
        if (json === undefined) {
          const s = this.feeds.get(key)
          json = JSON.stringify({ key, items: s?.items ?? [], error: s?.error ?? null } satisfies FeedSnapshot)
          this.feedJson.set(key, json)
        }
        return json
      })
      // Same shape as a Snapshot object (v first: the Worker reads it for the ETag)
      this.snapshotJson = `{"v":${this.v},"feeds":[${feeds.join(',')}]${this.briefingJson ? `,"briefing":${this.briefingJson}` : ''}` +
        `${this.topJson ? `,"top":${this.topJson}` : ''}}`
    }
    return this.snapshotJson
  }

  async kick(): Promise<void> { await this.ensureAlarm() }

  // A technical file (digest.ts) as it was made: the latest span of its kind that has ended (made at once when it is not there yet)
  async digest(spec: DigestSpec): Promise<string> {
    await this.ensureAlarm()
    const day = digestDue(spec, Date.now(), this.digestMeta.get(spec.key) ?? null)
    if (day) this.makeDigest(spec, day)
    return this.ctx.storage.sql.exec<{ text: string }>('SELECT text FROM digests WHERE kind = ? ORDER BY part', spec.key).toArray().map((r) => r.text).join('')
  }

  private makeDigest(spec: DigestSpec, forDay: string) {
    const now = Date.now()
    const parts = partsOf(buildDigest(this.feeds, now, spanOf(spec, forDay), spec))
    const sql = this.ctx.storage.sql
    sql.exec('DELETE FROM digests WHERE kind = ?', spec.key)
    parts.forEach((text, i) => sql.exec('INSERT INTO digests (kind, part, text) VALUES (?, ?, ?)', spec.key, i, text))
    const meta: DigestMeta = { forDay, builtAt: now, parts: parts.length, version: DIGEST_VERSION }
    this.digestMeta.set(spec.key, meta)
    sql.exec('INSERT OR REPLACE INTO briefing (k, v) VALUES (?, ?)', `digest:${spec.key}`, JSON.stringify(meta))
    console.log(`digest ${spec.key} ${forDay}: ${parts.reduce((n, p) => n + p.length, 0)} characters in ${parts.length} part(s)`)
    if (this.env.PAGES_DISPATCH_TOKEN) this.savePagesDispatch({ since: now, tryAt: now })
  }

  private savePagesDispatch(d: PagesDispatch | null) {
    this.pagesDispatch = d
    const sql = this.ctx.storage.sql
    if (d) sql.exec("INSERT OR REPLACE INTO briefing (k, v) VALUES ('pages:dispatch', ?)", JSON.stringify(d))
    else sql.exec("DELETE FROM briefing WHERE k = 'pages:dispatch'")
  }

  // Asks GitHub to copy the files to GitHub Pages (pages.ts): once the files due are all made, not once for each
  private async dispatchPages(now: number) {
    const d = this.pagesDispatch, token = this.env.PAGES_DISPATCH_TOKEN
    if (!d || d.tryAt > now || this.dueDigest(now)) return
    if (!token) return this.savePagesDispatch(null)
    let status = 0
    try {
      const res = await fetch(dispatchRequest(token))
      status = res.status
      if (!res.ok) console.log(`pages dispatch: HTTP ${status} ${(await res.text()).slice(0, 300)}`)
    } catch (e) {
      console.log(`pages dispatch failed: ${e}`)
    }
    if (status >= 200 && status < 300) console.log('pages dispatch: the copy on GitHub Pages is being made')
    this.savePagesDispatch(afterDispatch(d, status, Date.now()))
  }

  // The first file due, if any: one a turn
  private dueDigest(now: number): [DigestSpec, string] | null {
    for (const spec of DIGESTS) {
      const day = digestDue(spec, now, this.digestMeta.get(spec.key) ?? null)
      if (day) return [spec, day]
    }
    return null
  }

  // ── Called by the morning briefing (worker/briefing) ──
  // The items of every channel published in [from, to) as kept (each with the publication time its feed gave when it was
  // first read), without their reading-window text; how many were left out; and how the channels stand
  async briefingItems(from: number, to: number): Promise<PollerItems> {
    const items: PollerItems['items'] = [], feeds: PollerItems['feeds'] = []
    let undated = 0, outside = 0
    for (const f of FEEDS) {
      const key = feedKey(f.source, f.label)
      const s = this.feeds.get(key)
      if (!s) continue
      for (const it of s.items) {
        const t = it.pubDate ? Date.parse(it.pubDate) : NaN
        if (!Number.isFinite(t)) { undated++; continue }
        if (t < from || t >= to) { outside++; continue }
        const { body, ...rest } = it
        // MacroNext's calendars keep their rows (the pack for ChatGPT lists them); a news item does not need its text
        items.push({ ...rest, description: it.description.slice(0, 400), ...(it.source === 'MACRONEXT' && body ? { body: body.slice(0, 8000) } : {}) })
      }
      feeds.push({ key, error: s.error, failures: s.failures ?? 0, checkedAt: s.checkedAt })
    }
    return { items, feeds, at: Date.now(), undated, outside }
  }

  // A new latest edition (or none): in the snapshot from now on. The version moves on, so that pages fetch the list again
  // (with the pointer) at their next chance, without a message to every page now.
  async setBriefing(latest: BriefingPointer | null): Promise<void> {
    const json = latest ? JSON.stringify({ id: latest.id, publishedAt: latest.publishedAt }) : null
    if (json === this.briefingJson) return
    this.briefingJson = json
    const sql = this.ctx.storage.sql
    if (json) sql.exec("INSERT OR REPLACE INTO briefing (k, v) VALUES ('latest', ?)", json)
    else sql.exec("DELETE FROM briefing WHERE k = 'latest'")
    this.v++
    sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('v', ?)", this.v)
    this.snapshotJson = null
  }

  // A hub got its first browser: send it the next messages again. Returns the current
  // version, which the hub passes on to the browser.
  async joined(i: number): Promise<number> {
    this.sockets[i] = Math.max(1, this.sockets[i] ?? 0)
    await this.ensureAlarm()
    // With nobody connected the loop sends no heartbeat and may sleep for minutes (at night and at weekends 5): this page needs its first
    // heartbeat within HEARTBEAT_SECONDS, or Cloudflare closes the idle connection
    const at = await this.ctx.storage.getAlarm()
    const beat = Date.now() + HEARTBEAT_SECONDS * 1000
    if (at != null && at > beat) await this.ctx.storage.setAlarm(beat)
    return this.v
  }

  private async ensureAlarm() {
    if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now() + 500)
  }

  // Some hub has pages connected (as far as the hubs said at the last publish; all of them after a restart)
  private get connected(): boolean { return this.sockets.some((n) => n > 0) }

  // ── The loop ──
  async alarm() {
    try {
      // the day's technical file at its time, in a turn of its own (not with a feed's check)
      const due = this.dueDigest(Date.now())
      const feed = due ? undefined : this.mostOverdue(Date.now())
      if (due) this.makeDigest(...due)
      if (feed) await this.check(feed)
      await this.dispatchPages(Date.now())
      if (this.connected && Date.now() - this.lastPublish >= HEARTBEAT_SECONDS * 1000) await this.publish(this.heartbeat())
    } catch (e) {
      console.error('poller tick failed', e)
    } finally {
      await this.ctx.storage.setAlarm(this.nextWake())
    }
  }

  private interval(feed: FeedConfig, now: number): number {
    const usual = checkSeconds(feed, new Date(now)) * 1000
    const failures = this.feeds.get(feedKey(feed.source, feed.label))?.failures ?? 0
    return failures ? Math.min(usual, RETRY_SECONDS * 1000 * 2 ** (failures - 1)) : usual
  }

  private dueAt(feed: FeedConfig, now: number): number {
    const s = this.feeds.get(feedKey(feed.source, feed.label))
    if (feed.format?.startsWith('macronext')) return macroDueAt(s)
    return s ? s.checkedAt + this.interval(feed, now) : 0
  }

  // MacroNext's announcements are timed, so they go before any overdue feed
  private mostOverdue(now: number): FeedConfig | undefined {
    let best: FeedConfig | undefined, bestDue = Infinity
    for (const f of FEEDS) {
      const due = this.dueAt(f, now)
      if (due <= now && f.format?.startsWith('macronext')) return f
      if (due <= now && due < bestDue) { best = f; bestDue = due }
    }
    return best
  }

  // The next feed to check, or the next heartbeat; with no page connected there is no one to send a heartbeat to
  private nextWake(): number {
    const now = Date.now()
    let next = this.connected ? this.lastPublish + HEARTBEAT_SECONDS * 1000 : Infinity
    for (const f of FEEDS) next = Math.min(next, this.dueAt(f, now))
    next = Math.min(next, this.dueDigest(now) ? now : Math.min(...DIGESTS.map((d) => nextDigestAt(d, now))))
    if (this.pagesDispatch) next = Math.min(next, this.pagesDispatch.tryAt)
    return Math.max(next, now + MIN_GAP_MS)
  }

  private async check(feed: FeedConfig) {
    const key = feedKey(feed.source, feed.label)
    const url = this.env.FEED_ORIGIN ? `${this.env.FEED_ORIGIN}/${feed.url.replace(/^https?:\/\//, '')}` : feed.url
    const prev = this.feeds.get(key)
    const leads = feed.leads && this.env.FEED_ORIGIN ? `${this.env.FEED_ORIGIN}/${feed.leads.replace(/^https?:\/\//, '')}` : feed.leads
    const r = feed.format?.startsWith('macronext') ? await checkMacro(feed, prev, url, Date.now()) : await checkFeed(feed, prev, url, Date.now(), leads)
    // A channel in English: its new posts are translated before they go out (translate.ts)
    if (feed.translate && this.env.AI) {
      const said = await translateNew(this.env.AI, r, Date.now(), { usEveningInEnglish: feed.untranslatedUsEvening, perDay: feed.translatePerDay, leadOnly: feed.translateLeadOnly })
      if (said) console.log(`feed ${key}: ${said}`)
    }
    // Every news channel: its new news are rated by their importance before they go out (rate.ts)
    if (ratedFeed(feed, this.rate) && this.env.AI) {
      const said = await rateNew(this.env.AI, r, Date.now(), this.rate)
      if (said) console.log(`feed ${key}: ${said}`)
    }
    this.feeds.set(key, r.state)
    if (r.log) console.log(`feed ${key}: ${r.log}`)
    if (r.problem) console.log(`feed ${key}: failed check ${r.state.failures} in a row: ${r.problem}`)
    if (r.gap) console.log(`feed ${key}: all ${r.state.current?.length} entries are new, some may have been missed`)
    // The count of failures must survive the object being evicted from memory, or the
    // error would never be shown; it changes only around failures, so this is rare
    const sql = this.ctx.storage.sql
    const save = () => sql.exec('INSERT OR REPLACE INTO feeds (key, state) VALUES (?, ?)', key, JSON.stringify(r.state))
    if (!r.changed) {
      if (r.dirty || (prev?.failures ?? 0) !== (r.state.failures ?? 0)) save()
      return
    }

    this.v++
    save()
    sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('v', ?)", this.v)
    this.snapshotJson = null
    this.feedJson.delete(key)
    const delta: Delta = { t: 'd', v: this.v, key, add: r.add, remove: r.remove, error: r.state.error }
    console.log(`feed ${key}: +${r.add.length} -${r.remove.length}${r.state.error ? ` error: ${r.state.error}` : ''} (v${this.v})`)
    await this.publish(JSON.stringify(delta))
  }

  // How many pages are connected: the sum of what the hubs reported at the last publish. Costs
  // nothing extra (the hubs answer every publish with their count anyway); no data about who.
  private heartbeat(): string {
    return JSON.stringify({ t: 'h', n: this.online.reduce((a, b) => a + b, 0) } satisfies Heartbeat)
  }

  private async publish(message: string) {
    this.lastPublish = Date.now()
    const n = this.online.reduce((a, b) => a + b, 0)
    await Promise.all(this.sockets.map(async (count, i) => {
      let now = 0
      if (count > 0) {
        try { now = this.sockets[i] = await hub(this.env, i).publish(message, this.v, n) }
        catch (e) { console.error(`hub ${i}`, e); return }
      }
      if (now !== this.online[i]) {
        this.online[i] = now
        this.ctx.storage.sql.exec('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)', `online:${i}`, now)
      }
    }))
  }
}
