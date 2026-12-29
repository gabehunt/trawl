import { describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { HarRecorder, newHarRunId, validateHarRunId } from "../src/utils/har"

const MAX_BODY_BYTES = 2_097_152

interface FakeRequest {
  resourceType: () => string
  method: () => string
  url: () => string
  headers: () => Record<string, string>
  headersArray: () => Promise<Array<{ name: string; value: string }>>
  postDataBuffer: () => Buffer | null
  timing: () => { startTime: number }
  sizes: () => Promise<{ responseBodySize: number; responseHeadersSize: number }>
  failure: () => { errorText: string } | null
}

interface FakeResponse {
  request: () => FakeRequest
  status: () => number
  statusText: () => string
  headers: () => Record<string, string>
  headersArray: () => Promise<Array<{ name: string; value: string }>>
  serverAddr: () => Promise<{ ipAddress: string; port: number }>
  body: () => Promise<Buffer>
}

interface FakePage extends EventEmitter {
  url: () => string
}

function fakePage(): FakePage {
  return Object.assign(new EventEmitter(), { url: () => "https://example.test/" })
}

function fakeRequest(
  options: {
    url?: string
    method?: string
    resourceType?: string
    headers?: Record<string, string>
    headersArray?: Array<{ name: string; value: string }>
    postDataBuffer?: Buffer | null
    failure?: { errorText: string } | null
  } = {},
): FakeRequest {
  return {
    resourceType: () => options.resourceType ?? "xhr",
    method: () => options.method ?? "GET",
    url: () => options.url ?? "https://api.example.test/items",
    headers: () => options.headers ?? { accept: "application/json" },
    headersArray: async () =>
      options.headersArray ?? [
        { name: "Accept", value: "application/json" },
        { name: "Cookie", value: "sid=abc; theme=dark" },
      ],
    postDataBuffer: () => options.postDataBuffer ?? null,
    timing: () => ({ startTime: Date.now() - 20 }),
    sizes: async () => ({ responseBodySize: 10, responseHeadersSize: 100 }),
    failure: () => options.failure ?? null,
  }
}

function fakeResponse(
  request: FakeRequest,
  options: {
    status?: number
    statusText?: string
    headers?: Record<string, string>
    headersArray?: Array<{ name: string; value: string }>
    body?: Buffer | (() => Promise<Buffer>)
    serverAddr?: { ipAddress: string; port: number }
  } = {},
): FakeResponse {
  const status = options.status ?? 200
  const headers = options.headers ?? { "content-type": "application/json" }
  return {
    request: () => request,
    status: () => status,
    statusText: () => options.statusText ?? "OK",
    headers: () => headers,
    headersArray: async () => options.headersArray ?? Object.entries(headers).map(([name, value]) => ({ name, value })),
    serverAddr: async () => options.serverAddr ?? { ipAddress: "203.0.113.5", port: 443 },
    body: async () => {
      if (typeof options.body === "function") return options.body()
      return options.body ?? Buffer.from('{"items":[1,2]}')
    },
  }
}

describe("HarRecorder", () => {
  test("records requests, responses, headers, cookies, post data, bodies and timings", async () => {
    const page = fakePage()
    const recorder = new HarRecorder()
    recorder.attach(page as never)

    const requestBody = Buffer.from('{"name":"widget"}')
    const request = fakeRequest({
      method: "POST",
      url: "https://api.example.test/items?page=2&q=hello%20world",
      headers: { "content-type": "application/json", cookie: "sid=abc; theme=dark" },
      headersArray: [
        { name: "Content-Type", value: "application/json" },
        { name: "Cookie", value: "sid=abc; theme=dark" },
      ],
      postDataBuffer: requestBody,
    })
    const responseBody = Buffer.from('{"id":1,"name":"widget"}')
    const response = fakeResponse(request, {
      status: 201,
      statusText: "Created",
      headers: { "content-type": "application/json", "set-cookie": "sid=abc; Path=/; HttpOnly" },
      headersArray: [
        { name: "Content-Type", value: "application/json" },
        { name: "Set-Cookie", value: "sid=abc; Path=/; HttpOnly" },
        { name: "Set-Cookie", value: "theme=dark; Path=/" },
      ],
      body: responseBody,
    })

    page.emit("request", request as never)
    page.emit("response", response as never)
    page.emit("requestfinished", request as never)
    await recorder.flush(1_000)

    const doc = recorder.document()
    expect(doc.log.version).toBe("1.2")
    expect(doc.log.creator).toEqual({ name: "trawl", version: "2" })
    expect(doc.log.pages).toHaveLength(1)
    expect(doc.log.entries).toHaveLength(1)
    const entry = doc.log.entries[0]!
    expect(entry.pageref).toBe(doc.log.pages![0]!.id)
    expect(entry._resourceType).toBe("xhr")
    expect(entry.startedDateTime).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(entry.time).toBeGreaterThanOrEqual(0)
    expect(entry.timings.send).toBe(0)
    expect(entry.timings.wait).toBeGreaterThanOrEqual(0)
    expect(entry.timings.receive).toBeGreaterThanOrEqual(0)
    expect(entry.request).toMatchObject({
      method: "POST",
      url: "https://api.example.test/items?page=2&q=hello%20world",
      headersSize: -1,
      bodySize: requestBody.length,
    })
    expect(entry.request.cookies).toEqual([
      { name: "sid", value: "abc" },
      { name: "theme", value: "dark" },
    ])
    expect(entry.request.queryString).toEqual([
      { name: "page", value: "2" },
      { name: "q", value: "hello world" },
    ])
    expect(entry.request.postData).toEqual({
      mimeType: "application/json",
      text: '{"name":"widget"}',
      params: [],
    })
    expect(entry.request.headers).toContainEqual({ name: "Cookie", value: "sid=abc; theme=dark" })
    expect(entry.response).toMatchObject({
      status: 201,
      statusText: "Created",
      headersSize: -1,
      bodySize: -1,
      redirectURL: "",
      _transferSize: 110,
    })
    expect(entry.response.cookies).toEqual([
      { name: "sid", value: "abc" },
      { name: "theme", value: "dark" },
    ])
    expect(entry.response.headers.filter((header) => header.name === "Set-Cookie")).toHaveLength(2)
    expect(entry.response.content).toEqual({
      size: responseBody.length,
      mimeType: "application/json",
      text: '{"id":1,"name":"widget"}',
    })
    expect(entry.serverIPAddress).toBe("203.0.113.5")
    expect(entry.cache).toEqual({})

    recorder.detach()
    expect(page.listenerCount("request")).toBe(0)
    expect(page.listenerCount("response")).toBe(0)
  })

  test("remains valid after detach and ignores requests emitted afterwards", async () => {
    const page = fakePage()
    const recorder = new HarRecorder()
    recorder.attach(page as never)
    page.emit("request", fakeRequest({ url: "https://example.test/one" }) as never)
    await recorder.flush(0)
    recorder.detach()
    page.emit("request", fakeRequest({ url: "https://example.test/two" }) as never)
    await recorder.flush(0)
    expect(recorder.entryCount()).toBe(1)
    expect(recorder.document().log.entries.map((entry) => entry.request.url)).toEqual(["https://example.test/one"])
  })

  test("base64 encodes binary bodies, skips asset bodies and records failed requests", async () => {
    const page = fakePage()
    const recorder = new HarRecorder()
    recorder.attach(page as never)

    const binaryRequest = fakeRequest({ resourceType: "fetch", url: "https://api.example.test/file" })
    const binaryResponse = fakeResponse(binaryRequest, {
      headers: { "content-type": "application/octet-stream" },
      body: Buffer.from([0, 1, 2, 255]),
    })
    page.emit("request", binaryRequest as never)
    page.emit("response", binaryResponse as never)

    const imageRequest = fakeRequest({ resourceType: "image", url: "https://cdn.example.test/a.png" })
    const imageResponse = fakeResponse(imageRequest, {
      headers: { "content-type": "image/png" },
      body: Buffer.from([137, 80, 78, 71]),
    })
    page.emit("request", imageRequest as never)
    page.emit("response", imageResponse as never)

    const failedRequest = fakeRequest({
      url: "https://api.example.test/down",
      failure: { errorText: "net::ERR_ABORTED" },
    })
    page.emit("request", failedRequest as never)
    page.emit("requestfailed", failedRequest as never)

    await recorder.flush(1_000)
    const entries = recorder.document().log.entries
    expect(entries).toHaveLength(3)

    expect(entries[0]!.response.content).toEqual({
      size: 4,
      mimeType: "application/octet-stream",
      text: "AAEC/w==",
      encoding: "base64",
    })
    expect(entries[1]!.response.content).toEqual({
      size: 0,
      mimeType: "image/png",
      comment: "body omitted for an asset resource",
    })
    expect(entries[2]!.response).toMatchObject({
      status: -1,
      statusText: "",
      _failureText: "net::ERR_ABORTED",
      content: { size: 0, mimeType: "x-unknown" },
    })
  })

  test("omits a body over HAR_MAX_BODY_BYTES and notes it", async () => {
    const page = fakePage()
    const recorder = new HarRecorder()
    recorder.attach(page as never)
    const request = fakeRequest({ resourceType: "document", url: "https://example.test/huge" })
    const response = fakeResponse(request, {
      headers: { "content-type": "text/html" },
      body: Buffer.alloc(MAX_BODY_BYTES + 1, 65),
    })
    page.emit("request", request as never)
    page.emit("response", response as never)
    await recorder.flush(1_000)
    const content = recorder.document().log.entries[0]!.response.content
    expect(content.text).toBeUndefined()
    expect(content.size).toBe(0)
    expect(content.comment).toContain("exceeds HAR_MAX_BODY_BYTES")
  })

  test("flush times out while a body is still loading and marks the entry", async () => {
    const page = fakePage()
    const recorder = new HarRecorder()
    recorder.attach(page as never)
    const request = fakeRequest({ url: "https://example.test/stream" })
    const response = fakeResponse(request, {
      headers: { "content-type": "application/json" },
      body: () => new Promise<Buffer>(() => {}),
    })
    page.emit("request", request as never)
    page.emit("response", response as never)
    const started = Date.now()
    await recorder.flush(25)
    expect(Date.now() - started).toBeLessThan(1_000)
    const content = recorder.document().log.entries[0]!.response.content
    expect(content.comment).toBe("body was still loading at capture")
    expect(content.text).toBeUndefined()
  })

  test("records redirects with their target and supports multiple attached pages", async () => {
    const first = fakePage()
    const second = fakePage()
    const recorder = new HarRecorder()
    recorder.attach(first as never)
    recorder.attach(second as never)

    const redirectRequest = fakeRequest({ resourceType: "document", url: "https://example.test/old" })
    const redirectResponse = fakeResponse(redirectRequest, {
      status: 302,
      statusText: "Found",
      headers: { location: "https://example.test/new" },
    })
    first.emit("request", redirectRequest as never)
    first.emit("response", redirectResponse as never)

    const secondRequest = fakeRequest({ resourceType: "document", url: "https://example.test/new" })
    second.emit("request", secondRequest as never)

    await recorder.flush(100)
    const doc = recorder.document()
    expect(doc.log.pages).toHaveLength(2)
    expect(doc.log.pages!.map((page) => page.id)).toEqual(["page_1", "page_2"])
    expect(doc.log.entries[0]!.response.redirectURL).toBe("https://example.test/new")
    expect(doc.log.entries[1]!.pageref).toBe("page_2")
  })
})

describe("HAR run ids", () => {
  test("generates RAE-compatible 12-hex ids", () => {
    expect(newHarRunId()).toMatch(/^[a-f0-9]{12}$/)
    expect(newHarRunId()).not.toBe(newHarRunId())
  })

  test("accepts letters, numbers, underscores and hyphens within 64 characters", () => {
    for (const id of ["abc123", "my-run_1", "A".repeat(64)]) expect(() => validateHarRunId(id)).not.toThrow()
    for (const id of ["", ".", "..", "a/b", "a\\b", "a.b", "a b", "a".repeat(65), 42, null]) {
      expect(() => validateHarRunId(id)).toThrow("harRunId must contain 1-64 letters, numbers, underscores or hyphens")
    }
  })
})
