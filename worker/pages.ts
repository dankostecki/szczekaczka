// The copy of the owner's files of the news on GitHub Pages (.github/workflows/pages.yml copies them there): workers.dev answers some
// agents with Cloudflare's error 1010, GitHub Pages does not. GitHub's schedule cannot be relied on (it may run late, or not at all),
// so when the Poller has made a new file it asks GitHub to run the workflow at once. It needs a GitHub token allowed to run the
// repository's workflows (a fine-grained token, this repository only, "Actions: Read and write"), the Worker's secret PAGES_DISPATCH_TOKEN;
// without it nothing is asked, and the copy is made only on a deploy of the page and on GitHub's schedule.
export const PAGES_REPO = 'dankostecki/szczekaczka'
export const PAGES_WORKFLOW = 'pages.yml'
export const PAGES_REF = 'main'
export const DISPATCH_RETRY_MS = 10 * 60_000 // after a failed request: again in 10 minutes
export const DISPATCH_GIVE_UP_MS = 6 * 3600_000 // a request still failing this long after the file: left (the next file asks again)

// The request that runs the workflow (GitHub REST: "Create a workflow dispatch event"; it answers 204)
export function dispatchRequest(token: string): Request {
  return new Request(`https://api.github.com/repos/${PAGES_REPO}/actions/workflows/${PAGES_WORKFLOW}/dispatches`, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'szczekaczka-worker/1.0', // GitHub refuses requests without one
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ref: PAGES_REF }),
  })
}

// What is kept of a request to make: since when it waits (the file made), and not before when to try again
export interface PagesDispatch { since: number; tryAt: number }

// After an answer: done (null), or tried again later; given up after DISPATCH_GIVE_UP_MS. A token refused (401, 403) is not tried again
export function afterDispatch(d: PagesDispatch, status: number, now: number): PagesDispatch | null {
  if (status >= 200 && status < 300) return null
  if (status === 401 || status === 403 || status === 404 || status === 422) return null
  return now - d.since >= DISPATCH_GIVE_UP_MS ? null : { since: d.since, tryAt: now + DISPATCH_RETRY_MS }
}
