import { afterEach, describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { type BrowserHandle, FINGERPRINT } from "@trawl/browser"
import type { HarDocument } from "@trawl/types"
import { BrowserSessions } from "../src/browserSessions"
import { RequestBudget } from "../src/utils/deadline"

const managers: BrowserSessions[] = []
const budgets: RequestBudget[] = []
afterEach(async () => {
  for (const budget of budgets.splice(0)) budget.dispose()
  await Promise.all(managers.splice(0).map((manager) => manager.shutdown()))
})
const budget = (ms = 1_000) => {
  const value = new RequestBudget(ms)
  budgets.push(value)
  return value
}

interface FakePage extends EventEmitter {
  url: () => string
  evaluate: (expression: string) => Promise<unknown>
  isClosed: () => boolean
  frames: () => unknown[]
  close: () => Promise<void>
}

function fakeRequest(url: string) {
  return {
    resourceType: () => "xhr",
    method: () => "GET",
    url: () => url,
    headers: () => ({ cookie: "sid=secret" }),
    headersArray: async () => [{ name: "Cookie", value: "sid=secret" }],
    postDataBuffer: () => null,
    timing: () => ({ startTime: Date.now() - 5 }),
    sizes: async () => ({ responseBodySize: 11, responseHeadersSize: 50 }),
    failure: () => null,
  }
}

function fakeResponse(request: ReturnType<typeof fakeRequest>, text: string) {
  return {
    request: () => request,
    status: () => 200,
    statusText: () => "OK",
    headers: () => ({ "content-type": "application/json" }),
    headersArray: async () => [{ name: "Content-Type", value: "application/json" }],
    serverAddr: async () => ({ ipAddress: "203.0.113.9", port: 443 }),
    body: async () => Buffer.from(text),
  }
}

function fixture() {
  const snapshots: Array<{ sessionId: string; runId: string; har: HarDocument; url?: string }> = []
  let page: FakePage | undefined
  const browser = {
    async newContext() {
      const context = Object.assign(new EventEmitter(), {
        async newPage() {
          const created: FakePage = Object.assign(new EventEmitter(), {
            url: () => "https://example.test/products",
            isClosed: () => false,
            frames: () => [],
            close: async () => {},
            evaluate: async (expression: string) => {
              if (expression === "mw:window.load()") {
                const request = fakeRequest("https://example.test/api/items?page=2")
                const response = fakeResponse(request, '{"items":[]}')
                created.emit("request", request)
                created.emit("response", response)
                created.emit("requestfinished", request)
                return 42
              }
              return null
            },
          })
          page = created
          return created
        },
        pages: () => (page ? [page] : []),
        cookies: async () => [],
        addInitScript: async () => {},
        async close() {
          context.emit("close")
        },
      })
      return context
    },
  }
  const handle = {
    id: 1,
    lease: 1,
    headful: false,
    browser,
    context: {},
    fingerprint: FINGERPRINT,
  } satisfies BrowserHandle
  const sessions = new BrowserSessions({
    acquireBrowser: async () => handle,
    releaseBrowser: () => {},
    onHarSnapshot: (snapshot) => {
      snapshots.push(snapshot)
    },
  })
  managers.push(sessions)
  return { sessions, snapshots, page: () => page }
}

describe("session HAR recording", () => {
  test("records retained-page traffic, persists snapshots and serves the cumulative HAR", async () => {
    const { sessions, snapshots } = fixture()
    const created = await sessions.create({ id: "flow", keepPage: true, har: true, harRunId: "flow01" })
    expect(created.harRunId).toBe("flow01")
    expect((await sessions.list())[0]).toMatchObject({ id: "flow", keepPage: true, harRunId: "flow01" })

    expect(await sessions.evaluate("flow", "window.load()", budget())).toBe(42)
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]).toMatchObject({ sessionId: "flow", runId: "flow01", url: "https://example.test/products" })
    const first = snapshots[0]!.har
    expect(first.log.entries).toHaveLength(1)
    expect(first.log.entries[0]).toMatchObject({
      request: { url: "https://example.test/api/items?page=2", method: "GET" },
      response: { status: 200, content: { text: '{"items":[]}', mimeType: "application/json" } },
      _resourceType: "xhr",
    })

    const read = await sessions.har("flow", budget())
    expect(read.runId).toBe("flow01")
    expect(read.har.log.entries).toHaveLength(1)
    // The same document was already snapshotted, so reading it does not write again.
    expect(snapshots).toHaveLength(1)

    await sessions.destroy("flow")
    expect(snapshots).toHaveLength(1)
  })

  test("generates a 12-hex capture id when harRunId is omitted and rejects non-HAR sessions", async () => {
    const { sessions } = fixture()
    const created = await sessions.create({ id: "auto", keepPage: true, har: true })
    expect(created.harRunId).toMatch(/^[a-f0-9]{12}$/)
    const recorded = await sessions.har("auto", budget())
    expect(created.harRunId).toBe(recorded.runId)
    expect(recorded.runId).toMatch(/^[a-f0-9]{12}$/)
    expect(recorded.har.log.entries).toEqual([])

    await sessions.create({ id: "plain", keepPage: true })
    await expect(sessions.har("plain", budget())).rejects.toThrow("Session was not created with HAR recording")
  })
})
