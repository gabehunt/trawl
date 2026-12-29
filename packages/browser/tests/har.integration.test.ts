import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { runTier3 } from "../../tiers/src/tiers/3"
import type { BrowserHandle } from "../src/index"
import { launchAnubisBrowser } from "./helpers/anubisBrowser"

// Opt-in like the other real-browser tests: TRAWL_HAR_TESTS=1 bun test packages/browser/tests/har.integration.test.ts
const harTests = describe.skipIf(process.env.TRAWL_HAR_TESTS !== "1")

harTests("Tier 3 HAR capture with Camoufox", () => {
  let browser: Awaited<ReturnType<typeof launchAnubisBrowser>>
  let handle: BrowserHandle
  let server: ReturnType<typeof Bun.serve>

  beforeAll(async () => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname
        if (path === "/api/data") {
          return Response.json(
            { items: [1, 2, 3] },
            { headers: { "set-cookie": "session=abc; Path=/; HttpOnly", "content-type": "application/json" } },
          )
        }
        if (path === "/api/submit") {
          const received = await request.json()
          return Response.json({ ok: true, received })
        }
        return new Response(
          `<!doctype html><html><head><title>HAR fixture</title></head><body><p>${"real content ".repeat(20)}</p><script>
            fetch('/api/data')
              .then((r) => r.json())
              .then((data) => {
                const node = document.createElement('div')
                node.id = 'ready'
                node.textContent = JSON.stringify(data)
                document.body.append(node)
                return fetch('/api/submit', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ count: data.items.length }),
                })
              })
              .then((r) => r.json())
              .then(() => { document.body.dataset.done = '1' })
          </script></body></html>`,
          { headers: { "content-type": "text/html" } },
        )
      },
    })
    browser = await launchAnubisBrowser(false)
    handle = {
      id: 1,
      lease: 1,
      headful: false,
      browser,
      context: await browser.newContext(),
      fingerprint: { userAgent: "fixture-agent", platform: "Linux x86_64", locale: "en-US", timezone: "UTC" },
    }
  }, 180_000)

  afterAll(async () => {
    await browser?.close()
    server?.stop(true)
  })

  test("records the document, XHR/fetch exchanges, cookies and POST bodies", async () => {
    const url = `http://127.0.0.1:${server.port}/`
    const result = await runTier3(
      url,
      handle,
      20_000,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      { har: true, contentWaitForSelector: "body[data-done='1']" },
      undefined,
    )
    expect(result.status, result.reason).toBe("success")
    const entries = result.har?.log.entries ?? []
    expect(entries.length).toBeGreaterThanOrEqual(3)

    const dataEntry = entries.find((entry) => entry.request.url.endsWith("/api/data"))
    expect(dataEntry).toBeDefined()
    expect(dataEntry?._resourceType).toBe("fetch")
    expect(dataEntry?.response.status).toBe(200)
    expect(dataEntry?.response.headers.some((header) => header.name.toLowerCase() === "set-cookie")).toBe(true)
    expect(dataEntry?.response.cookies).toEqual([{ name: "session", value: "abc" }])
    expect(dataEntry?.response.content.text).toBe('{"items":[1,2,3]}')

    const submitEntry = entries.find((entry) => entry.request.url.endsWith("/api/submit"))
    expect(submitEntry).toBeDefined()
    expect(submitEntry?.request.method).toBe("POST")
    expect(submitEntry?.request.postData?.text).toBe('{"count":3}')
    expect(submitEntry?.response.content.text).toBe('{"ok":true,"received":{"count":3}}')

    const documentEntry = entries.find((entry) => entry._resourceType === "document")
    expect(documentEntry?.request.url).toBe(url)
    expect(documentEntry?.response.content.text).toContain("<title>HAR fixture</title>")
    expect(documentEntry?.response.content.mimeType).toContain("text/html")

    expect(result.har?.log.pages?.[0]?.title).toBe(url)
    expect(entries.every((entry) => entry.pageref === "page_1")).toBe(true)
    expect(entries.every((entry) => entry.timings.wait >= 0 && entry.timings.receive >= 0)).toBe(true)
  }, 60_000)
})
