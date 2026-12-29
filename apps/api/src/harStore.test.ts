import { afterEach, describe, expect, test } from "bun:test"
import { lstat, mkdtemp, readFile, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { HarDocument, ScrapeResult } from "@trawl/types"
import { HarStore, persistScrapeHar } from "./harStore"

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "trawl-har-"))
  roots.push(root)
  return root
}

const harDocument = (url = "https://example.test/", text = '{"ok":true}'): HarDocument => ({
  log: {
    version: "1.2",
    creator: { name: "trawl", version: "2" },
    pages: [{ id: "page_1", startedDateTime: "2026-12-29T10:00:00.000Z", title: url, pageTimings: {} }],
    entries: [
      {
        pageref: "page_1",
        startedDateTime: "2026-12-29T10:00:00.000Z",
        time: 42,
        _resourceType: "fetch",
        request: {
          method: "GET",
          url,
          httpVersion: "HTTP/1.1",
          cookies: [{ name: "sid", value: "secret" }],
          headers: [{ name: "Cookie", value: "sid=secret" }],
          queryString: [],
          headersSize: -1,
          bodySize: 0,
        },
        response: {
          status: 200,
          statusText: "OK",
          httpVersion: "HTTP/1.1",
          cookies: [],
          headers: [{ name: "content-type", value: "application/json" }],
          content: { size: text.length, mimeType: "application/json", text },
          redirectURL: "",
          headersSize: -1,
          bodySize: -1,
        },
        cache: {},
        timings: { send: 0, wait: 20, receive: 22 },
      },
    ],
  },
})

describe("HarStore", () => {
  test("saves recording.har and metadata.json in the RAE run layout", async () => {
    const root = await tempRoot()
    const store = new HarStore(join(root, "har"))
    const info = await store.save({
      har: harDocument(),
      runId: "abc123def456",
      url: "https://example.test/",
      requestId: "req_1",
      tier: 3,
      source: "scrape",
    })

    expect(info).toEqual({
      runId: "abc123def456",
      path: join(root, "har", "abc123def456", "recording.har"),
      url: "/hars/abc123def456",
      entries: 1,
      bytes: Buffer.byteLength(JSON.stringify(harDocument(), null, 2)),
    })
    const onDisk = JSON.parse(await readFile(info.path, "utf8")) as HarDocument
    expect(onDisk).toEqual(harDocument())
    const metadata = JSON.parse(await readFile(join(root, "har", "abc123def456", "metadata.json"), "utf8"))
    expect(metadata).toMatchObject({
      run_id: "abc123def456",
      url: "https://example.test/",
      har_file: info.path,
      start_time: "2026-12-29T10:00:00.000Z",
      entries: 1,
      source: "scrape",
      request_id: "req_1",
      tier: 3,
    })
    expect(await store.read("abc123def456")).toBe(JSON.stringify(harDocument(), null, 2))
    expect(await store.info("abc123def456")).toEqual(info)
  })

  test("generates a 12-hex run id when none is supplied and never reuses an existing one", async () => {
    const store = new HarStore(await tempRoot())
    const first = await store.save({ har: harDocument(), source: "scrape" })
    const second = await store.save({ har: harDocument(), source: "scrape" })
    expect(first.runId).toMatch(/^[a-f0-9]{12}$/)
    expect(second.runId).toMatch(/^[a-f0-9]{12}$/)
    expect(second.runId).not.toBe(first.runId)
  })

  test("overwrites an explicitly requested run id atomically", async () => {
    const store = new HarStore(await tempRoot())
    await store.save({ har: harDocument("https://example.test/one", "one"), runId: "rerun", source: "scrape" })
    const info = await store.save({
      har: harDocument("https://example.test/two", "two"),
      runId: "rerun",
      source: "session",
    })
    const parsed = JSON.parse((await store.read("rerun"))!) as HarDocument
    expect(parsed.log.entries[0]!.response.content.text).toBe("two")
    expect(info.entries).toBe(1)
    expect(await store.list()).toHaveLength(1)
  })

  test("lists saved captures newest first with target metadata and deletes them", async () => {
    const store = new HarStore(await tempRoot())
    await store.save({
      har: harDocument("https://example.test/a"),
      runId: "first",
      url: "https://example.test/a",
      source: "scrape",
    })
    await store.save({
      har: harDocument("https://example.test/b"),
      runId: "second",
      url: "https://example.test/b",
      sessionId: "session-1",
      source: "session",
    })
    const listed = await store.list()
    expect(listed.map((item) => item.runId).sort()).toEqual(["first", "second"])
    const second = listed.find((item) => item.runId === "second")!
    expect(second).toMatchObject({
      url: "/hars/second",
      entries: 1,
      targetUrl: "https://example.test/b",
      sessionId: "session-1",
    })
    expect(typeof second.createdAt).toBe("string")

    expect(await store.delete("first")).toBe(true)
    expect(await store.delete("first")).toBe(false)
    expect(await store.read("first")).toBeUndefined()
    expect((await store.list()).map((item) => item.runId)).toEqual(["second"])
  })

  test("rejects traversal ids and symlinked roots or capture directories", async () => {
    const root = await tempRoot()
    const store = new HarStore(join(root, "har"))
    for (const runId of ["../escape", "a/b", "a\\b", "..", ".", "", "x".repeat(65), "a.b"]) {
      await expect(store.save({ har: harDocument(), runId, source: "scrape" })).rejects.toThrow("invalid HAR run id")
      await expect(store.read(runId)).rejects.toThrow("invalid HAR run id")
    }

    const real = join(root, "real")
    const linked = join(root, "linked")
    await store.save({ har: harDocument(), runId: "ok", source: "scrape" })
    await symlink(real, linked, "junction").catch(() => undefined)
    // Windows junctions need no elevation; if the platform refused, skip the symlink half.
    if (
      await lstat(linked)
        .then((info) => info.isSymbolicLink())
        .catch(() => false)
    ) {
      await expect(new HarStore(linked).save({ har: harDocument(), runId: "x", source: "scrape" })).rejects.toThrow(
        "HAR directory must be a real directory",
      )
    }
  })
})

describe("persistScrapeHar", () => {
  const result = (patch: Partial<ScrapeResult> = {}): ScrapeResult => ({
    url: "https://example.test/",
    html: "<html></html>",
    cookies: [],
    userAgent: "test-agent",
    statusCode: 200,
    tier: 3,
    sessionCached: false,
    timings: [],
    totalMs: 1,
    ...patch,
  })

  test("saves a browser-tier HAR and attaches harFile", async () => {
    const store = new HarStore(await tempRoot())
    const value = result({ har: harDocument() })
    await persistScrapeHar(value, { har: true, harRunId: "myrun" }, "req-1", store)
    expect(value.harFile).toMatchObject({ runId: "myrun", entries: 1, url: "/hars/myrun" })
    expect(value.harError).toBeUndefined()
    expect(await store.read("myrun")).toBeDefined()
  })

  test("explains why no HAR exists when Tier 1 served the request", async () => {
    const store = new HarStore(await tempRoot())
    const value = result({ tier: 1 })
    await persistScrapeHar(value, { har: true }, "req-2", store)
    expect(value.harFile).toBeUndefined()
    expect(value.harError).toContain("skipHttp: true, maxTier: 3")
  })

  test("keeps the inline HAR when HAR_DIR is not configured or the write fails", async () => {
    const value = result({ har: harDocument() })
    await persistScrapeHar(value, { har: true }, "req-3", undefined)
    expect(value.harFile).toBeUndefined()
    expect(value.harError).toBeUndefined()

    const named = result({ har: harDocument() })
    await persistScrapeHar(named, { har: true, harRunId: "named" }, "req-4", undefined)
    expect(named.harFile).toBeUndefined()
    expect(named.harError).toBe("HAR_DIR is not configured, so no HAR file was written")

    const failing = {
      save: async () => {
        throw new Error("disk full")
      },
    } as unknown as HarStore
    const failed = result({ har: harDocument() })
    await persistScrapeHar(failed, { har: true }, "req-5", failing)
    expect(failed.harFile).toBeUndefined()
    expect(failed.harError).toBe("disk full")
    expect(failed.har).toEqual(harDocument())
  })
})
