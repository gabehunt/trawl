import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { HarDocument } from "@trawl/types"
import { HarStore } from "../harStore"
import { harsRoute } from "./hars"

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function store(): Promise<HarStore> {
  const root = await mkdtemp(join(tmpdir(), "trawl-hars-route-"))
  roots.push(root)
  return new HarStore(root)
}

const doc = (text: string): HarDocument => ({
  log: {
    version: "1.2",
    creator: { name: "trawl", version: "2" },
    pages: [],
    entries: [
      {
        startedDateTime: "2026-12-29T10:00:00.000Z",
        time: 1,
        request: {
          method: "GET",
          url: "https://example.test/",
          httpVersion: "HTTP/1.1",
          cookies: [],
          headers: [],
          queryString: [],
          headersSize: -1,
          bodySize: 0,
        },
        response: {
          status: 200,
          statusText: "OK",
          httpVersion: "HTTP/1.1",
          cookies: [],
          headers: [],
          content: { size: text.length, mimeType: "text/plain", text },
          redirectURL: "",
          headersSize: -1,
          bodySize: -1,
        },
        cache: {},
        timings: { send: 0, wait: 1, receive: 0 },
      },
    ],
  },
})

describe("HAR routes", () => {
  test("lists, downloads and deletes saved HAR files", async () => {
    const harStore = await store()
    const app = harsRoute(harStore)
    await harStore.save({ har: doc("hello"), runId: "abc123", url: "https://example.test/", source: "scrape" })

    const listed = await app.handle(new Request("http://localhost/hars"))
    expect(listed.status).toBe(200)
    const listBody = await listed.json()
    expect(listBody.hars).toEqual([
      expect.objectContaining({ runId: "abc123", url: "/hars/abc123", targetUrl: "https://example.test/", entries: 1 }),
    ])

    const download = await app.handle(new Request("http://localhost/hars/abc123"))
    expect(download.status).toBe(200)
    expect(download.headers.get("content-type")).toContain("application/json")
    expect(download.headers.get("content-disposition")).toBe('attachment; filename="abc123.har"')
    expect(download.headers.get("x-trawl-har-id")).toBe("abc123")
    expect(JSON.parse(await download.text())).toEqual(doc("hello"))

    const removed = await app.handle(new Request("http://localhost/hars/abc123", { method: "DELETE" }))
    expect(removed.status).toBe(200)
    expect(await removed.json()).toEqual({ status: "ok" })

    const missing = await app.handle(new Request("http://localhost/hars/abc123"))
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ error: "HAR not found" })
  })

  test("rejects invalid ids and reports disabled storage", async () => {
    const app = harsRoute(await store())
    for (const id of ["..%2Fescape", "a.b", "x".repeat(65)]) {
      const response = await app.handle(new Request(`http://localhost/hars/${id}`))
      expect([400, 404]).toContain(response.status)
    }
    const disabled = harsRoute(undefined)
    const response = await disabled.handle(new Request("http://localhost/hars"))
    expect(response.status).toBe(503)
    expect((await response.json()).error).toContain("HAR_DIR")
  })
})
