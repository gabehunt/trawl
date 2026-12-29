import { randomBytes } from "node:crypto"
import type { HarCookie, HarDocument, HarEntry, HarHeader, HarPage, HarPostData, HarQueryString } from "@trawl/types"
import type { Page, Request, Response } from "patchright"
import { captureLimit } from "./captureConfig"
import { isTextContentType } from "./response"
import { RequestValidationError } from "./sanitize"

// A HAR keeps every exchange's headers and (for useful types) bodies, so each dimension
// is bounded separately. Like the other capture modules, limits are env-tunable and an
// entry past a cap is kept without its body rather than silently truncated.
const MAX_ENTRIES = captureLimit(process.env.HAR_MAX_ENTRIES, 1_000)
const MAX_BODY_BYTES = captureLimit(process.env.HAR_MAX_BODY_BYTES, 2_097_152)
const MAX_TOTAL_BYTES = captureLimit(process.env.HAR_MAX_TOTAL_BYTES, 16_777_216)
const BODY_TIMEOUT_MS = captureLimit(process.env.HAR_BODY_TIMEOUT_MS, 3_000)

const BODY_RESOURCE_TYPES = new Set(["document", "xhr", "fetch"])
const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const DEFAULT_HTTP_VERSION = "HTTP/1.1"
const UNREAD_NOTE = "body was not captured"

export function validateHarRunId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !RUN_ID_PATTERN.test(value)) {
    throw new RequestValidationError("harRunId must contain 1-64 letters, numbers, underscores or hyphens", 400)
  }
}

/** A fresh capture id in the same shape as RAE's run ids (12 lowercase hex characters). */
export function newHarRunId(): string {
  return randomBytes(6).toString("hex")
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const bounded = (value: string): string => value.slice(0, 2_000)

const pairsFromRecord = (headers: Record<string, string>): HarHeader[] =>
  Object.entries(headers).map(([name, value]) => ({ name, value }))

const pairsFromArray = (headers: Array<{ name: string; value: string }>): HarHeader[] =>
  headers.map((header) => ({ name: header.name, value: header.value }))

const headerValue = (headers: HarHeader[], wanted: string): string =>
  headers.find((header) => header.name.toLowerCase() === wanted)?.value ?? ""

/** Cookies from a Cookie or Set-Cookie header without http.cookies, which drops unparseable values. */
const cookiesFrom = (headers: HarHeader[], name: "cookie" | "set-cookie"): HarCookie[] => {
  const found: HarCookie[] = []
  for (const header of headers) {
    if (header.name.toLowerCase() !== name) continue
    const parts = header.value.split(";")
    for (const part of name === "cookie" ? parts : parts.slice(0, 1)) {
      const equals = part.indexOf("=")
      if (equals <= 0) continue
      found.push({ name: part.slice(0, equals).trim(), value: part.slice(equals + 1).trim() })
    }
  }
  return found
}

const queryFrom = (url: string): HarQueryString[] => {
  try {
    const parsed = new URL(url)
    return [...parsed.searchParams.entries()].map(([name, value]) => ({ name, value }))
  } catch {
    return []
  }
}

const declaredLength = (headers: HarHeader[]): number | null => {
  const value = headerValue(headers, "content-length").trim()
  if (!/^\d+$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}

interface Exchange {
  request: Request
  pageId: string
  startedAt: number
  headersAt?: number
  endedAt?: number
  resourceType: string
  method: string
  url: string
  requestHeaders: HarHeader[]
  requestBody?: HarPostData
  requestBodySize: number
  requestComment?: string
  response?: Response
  responseStatus?: number
  responseStatusText?: string
  responseHeaders: HarHeader[]
  responseComment?: string
  responseBody?: string
  responseBodyEncoding?: "base64"
  responseBodySize: number
  reservedBytes: number
  responseBodyRead: boolean
  responseBodyPending?: boolean
  transferSize?: number
  serverIPAddress?: string
  failed?: string
}

interface Binding {
  page: Page
  pageId: string
  onRequest: (request: Request) => void
  onResponse: (response: Response) => void
  onRequestFinished: (request: Request) => void
  onRequestFailed: (request: Request) => void
  onClose: () => void
}

const appendComment = (existing: string | undefined, extra: string): string =>
  existing ? `${existing}; ${extra}` : extra

/**
 * Records one page's network exchanges into a HAR 1.2 document.
 *
 * Attach before navigation. `flush()` waits for in-flight header/body reads, and
 * `document()` serializes what has landed so far (so a session can snapshot after each
 * operation while continuing to record the same retained page). Nothing here throws into
 * page events: a body that cannot be read is noted on its entry instead.
 */
export class HarRecorder {
  private readonly exchanges: Exchange[] = []
  private readonly byRequest = new WeakMap<Request, Exchange>()
  private readonly bindings = new Map<Page, Binding>()
  private readonly pages = new Map<string, HarPage>()
  private readonly pending = new Set<Promise<unknown>>()
  private nextPage = 1
  private reservedBytes = 0
  private storedBytes = 0
  private dropped = 0
  private accepting = true

  attach(page: Page): void {
    if (this.bindings.has(page)) return
    const pageId = `page_${this.nextPage++}`
    let startedAt = Date.now()
    try {
      const current = page.url()
      if (current && current !== "about:blank") startedAt = Date.now()
    } catch {
      // Best-effort metadata or cleanup; never fail the page event.
    }
    this.pages.set(pageId, {
      id: pageId,
      startedDateTime: new Date(startedAt).toISOString(),
      title: "",
      pageTimings: {},
    })
    const binding: Binding = {
      page,
      pageId,
      onRequest: (request) => this.onRequest(pageId, request),
      onResponse: (response) => this.onResponse(response, pageId),
      onRequestFinished: (request) => this.onRequestFinished(request),
      onRequestFailed: (request) => this.onRequestFailed(request),
      onClose: () => this.detachPage(page),
    }
    this.bindings.set(page, binding)
    page.on("request", binding.onRequest)
    page.on("response", binding.onResponse)
    page.on("requestfinished", binding.onRequestFinished)
    page.on("requestfailed", binding.onRequestFailed)
    page.once("close", binding.onClose)
  }

  detachPage(page: Page): void {
    const binding = this.bindings.get(page)
    if (!binding) return
    this.bindings.delete(page)
    try {
      page.off("request", binding.onRequest)
      page.off("response", binding.onResponse)
      page.off("requestfinished", binding.onRequestFinished)
      page.off("requestfailed", binding.onRequestFailed)
      page.off("close", binding.onClose)
    } catch {
      // Best-effort metadata or cleanup; never fail the page event.
    }
  }

  detach(): void {
    for (const page of [...this.bindings.keys()]) this.detachPage(page)
  }

  entryCount(): number {
    return this.exchanges.length
  }

  private track(work: Promise<unknown>): void {
    this.pending.add(work)
    work.finally(() => this.pending.delete(work)).catch(() => {})
  }

  /** Waits up to `timeoutMs` for header and body reads still in flight. */
  async flush(timeoutMs = BODY_TIMEOUT_MS): Promise<void> {
    const until = Date.now() + Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : 0)
    while (this.pending.size > 0) {
      const left = until - Date.now()
      if (left <= 0) return
      await Promise.race([
        Promise.allSettled([...this.pending]),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, left)
          timer.unref?.()
        }),
      ])
    }
  }

  private onRequest(pageId: string, request: Request): void {
    if (!this.accepting) return
    if (this.byRequest.has(request)) return
    if (this.exchanges.length >= MAX_ENTRIES) {
      this.dropped++
      return
    }
    const now = Date.now()
    let startedAt = now
    try {
      const timing = request.timing()
      // Playwright reports epoch milliseconds; ignore a relative value from a patch build.
      if (Number.isFinite(timing.startTime) && timing.startTime > 1_000_000_000_000) startedAt = timing.startTime
    } catch {
      // Best-effort metadata or cleanup; never fail the page event.
    }
    const headers = pairsFromRecord(request.headers())
    const exchange: Exchange = {
      request,
      pageId,
      startedAt,
      resourceType: request.resourceType() || "other",
      method: request.method(),
      url: request.url(),
      requestHeaders: headers,
      requestBodySize: 0,
      responseHeaders: [],
      responseBodySize: 0,
      reservedBytes: 0,
      responseBodyRead: false,
    }
    const page = this.pages.get(pageId)
    if (page && !page.title && exchange.url.startsWith("http")) page.title = exchange.url
    try {
      const body = request.postDataBuffer()
      if (body && body.length > 0) {
        exchange.requestBodySize = body.length
        const mimeType = headerValue(headers, "content-type") || "application/octet-stream"
        if (body.length > MAX_BODY_BYTES) {
          exchange.requestComment = appendComment(
            exchange.requestComment,
            `request body of ${body.length} bytes exceeds HAR_MAX_BODY_BYTES`,
          )
        } else if (isTextContentType(mimeType)) {
          exchange.requestBody = { mimeType, text: body.toString("utf8") }
        } else {
          exchange.requestBody = { mimeType, text: body.toString("base64"), encoding: "base64" }
        }
      }
    } catch {
      exchange.requestComment = appendComment(exchange.requestComment, UNREAD_NOTE)
    }
    this.exchanges.push(exchange)
    this.byRequest.set(request, exchange)

    const hydrate = (async () => {
      try {
        const full = await request.headersArray()
        exchange.requestHeaders = pairsFromArray(full)
      } catch {
        // Best-effort metadata or cleanup; never fail the page event.
      }
    })()
    this.track(hydrate)
  }

  private onResponse(response: Response, pageId: string): void {
    const request = response.request()
    let exchange = this.byRequest.get(request)
    if (!exchange) {
      // A response whose request was never announced (or arrived past the entry cap).
      this.onRequest(pageId, request)
      exchange = this.byRequest.get(request)
      if (!exchange) return
      exchange.requestComment = appendComment(exchange.requestComment, "request started before HAR recording")
    }
    if (exchange.response) return
    exchange.response = response
    exchange.headersAt = Date.now()
    exchange.responseStatus = response.status()
    exchange.responseStatusText = response.statusText()
    try {
      exchange.responseHeaders = pairsFromRecord(response.headers())
    } catch {
      exchange.responseHeaders = []
    }

    const hydrate = (async () => {
      try {
        exchange.responseHeaders = pairsFromArray(await response.headersArray())
      } catch {
        // Best-effort metadata or cleanup; never fail the page event.
      }
      try {
        const address = await response.serverAddr()
        if (address?.ipAddress) exchange.serverIPAddress = address.ipAddress
      } catch {
        // Best-effort metadata or cleanup; never fail the page event.
      }
    })()
    this.track(hydrate)

    const status = exchange.responseStatus ?? 0
    if (status === 204 || status === 304 || exchange.method === "HEAD") {
      exchange.responseBodyRead = true
      return
    }
    if (status >= 300 && status < 400) {
      exchange.responseBodyRead = true
      return
    }
    const headers = exchange.responseHeaders
    const contentType = headerValue(headers, "content-type")
    const textLike = isTextContentType(contentType)
    if (!textLike && !BODY_RESOURCE_TYPES.has(exchange.resourceType.toLowerCase())) {
      exchange.responseComment = appendComment(exchange.responseComment, "body omitted for an asset resource")
      exchange.responseBodyRead = true
      return
    }
    const declared = declaredLength(headers)
    if (declared !== null && declared > MAX_BODY_BYTES) {
      exchange.responseComment = appendComment(
        exchange.responseComment,
        `body of ${declared} bytes exceeds HAR_MAX_BODY_BYTES`,
      )
      exchange.responseBodyRead = true
      return
    }
    if (this.storedBytes + this.reservedBytes + (declared ?? 0) > MAX_TOTAL_BYTES) {
      exchange.responseComment = appendComment(exchange.responseComment, "HAR body budget exhausted")
      exchange.responseBodyRead = true
      return
    }
    exchange.reservedBytes = declared ?? 0
    this.reservedBytes += exchange.reservedBytes
    exchange.responseBodyPending = true
    const read = (async () => {
      try {
        const raw = Buffer.from(await response.body())
        if (!this.accepting) return
        if (raw.length > MAX_BODY_BYTES) {
          exchange.responseComment = appendComment(
            exchange.responseComment,
            `body of ${raw.length} bytes exceeds HAR_MAX_BODY_BYTES`,
          )
          return
        }
        const otherReserved = this.reservedBytes - exchange.reservedBytes
        if (this.storedBytes + otherReserved + raw.length > MAX_TOTAL_BYTES) {
          exchange.responseComment = appendComment(exchange.responseComment, "HAR body budget exhausted")
          return
        }
        exchange.responseBodySize = raw.length
        if (textLike) exchange.responseBody = raw.toString("utf8")
        else {
          exchange.responseBody = raw.toString("base64")
          exchange.responseBodyEncoding = "base64"
        }
        exchange.responseBodyRead = true
        this.storedBytes += raw.length
      } catch (error) {
        if (this.accepting) {
          exchange.responseComment = appendComment(
            exchange.responseComment,
            bounded(`body read failed: ${message(error)}`),
          )
        }
      } finally {
        exchange.responseBodyPending = false
        this.reservedBytes -= exchange.reservedBytes
        exchange.reservedBytes = 0
      }
    })()
    this.track(read)
  }

  private onRequestFinished(request: Request): void {
    const exchange = this.byRequest.get(request)
    if (!exchange) return
    exchange.endedAt = Date.now()
    const sizes = (async () => {
      try {
        const measured = await request.sizes()
        exchange.transferSize = measured.responseBodySize + measured.responseHeadersSize
      } catch {
        // Best-effort metadata or cleanup; never fail the page event.
      }
    })()
    this.track(sizes)
  }

  private onRequestFailed(request: Request): void {
    const exchange = this.byRequest.get(request)
    if (!exchange) return
    exchange.endedAt = Date.now()
    try {
      exchange.failed = request.failure()?.errorText ?? "failed"
    } catch {
      exchange.failed = "failed"
    }
  }

  document(): HarDocument {
    const logPages = [...this.pages.values()].map((page) => ({ ...page, pageTimings: {} }))
    const entries = this.exchanges.map((exchange) => this.entry(exchange))
    const comments = []
    if (this.dropped > 0) comments.push(`${this.dropped} request(s) dropped past HAR_MAX_ENTRIES`)
    return {
      log: {
        version: "1.2",
        creator: { name: "trawl", version: "2" },
        pages: logPages,
        entries,
        ...(comments.length > 0 ? { comment: comments.join("; ") } : {}),
      },
    }
  }

  private entry(exchange: Exchange): HarEntry {
    const endedAt = exchange.endedAt ?? exchange.headersAt
    const total = endedAt !== undefined ? Math.max(0, endedAt - exchange.startedAt) : 0
    const wait = exchange.headersAt ? Math.min(Math.max(0, exchange.headersAt - exchange.startedAt), total) : total
    const receive = Math.max(0, total - wait)
    const contentType = headerValue(exchange.responseHeaders, "content-type")

    const request = {
      method: exchange.method,
      url: exchange.url,
      httpVersion: DEFAULT_HTTP_VERSION,
      cookies: cookiesFrom(exchange.requestHeaders, "cookie"),
      headers: exchange.requestHeaders.map((header) => ({ ...header })),
      queryString: queryFrom(exchange.url),
      ...(exchange.requestBody ? { postData: { ...exchange.requestBody, params: [] as [] } } : {}),
      headersSize: -1,
      bodySize: exchange.requestBodySize,
      ...(exchange.requestComment ? { comment: exchange.requestComment } : {}),
    }

    const status = exchange.responseStatus ?? -1
    const comment =
      exchange.responseComment ??
      (exchange.responseBodyPending && exchange.responseBody === undefined
        ? "body was still loading at capture"
        : undefined)
    const content = {
      size: exchange.responseBodySize,
      mimeType: contentType || "x-unknown",
      ...(exchange.responseBody !== undefined ? { text: exchange.responseBody } : {}),
      ...(exchange.responseBodyEncoding ? { encoding: exchange.responseBodyEncoding } : {}),
      ...(comment ? { comment } : {}),
    }
    const response = {
      status,
      statusText: exchange.responseStatusText ?? "",
      httpVersion: DEFAULT_HTTP_VERSION,
      cookies: cookiesFrom(exchange.responseHeaders, "set-cookie"),
      headers: exchange.responseHeaders.map((header) => ({ ...header })),
      content,
      redirectURL: status >= 300 && status < 400 ? headerValue(exchange.responseHeaders, "location") : "",
      headersSize: -1,
      bodySize: -1,
      _transferSize: exchange.transferSize ?? -1,
      ...(exchange.failed ? { _failureText: exchange.failed } : {}),
    }

    return {
      pageref: exchange.pageId,
      startedDateTime: new Date(exchange.startedAt).toISOString(),
      time: total,
      request,
      response,
      cache: {},
      timings: { send: 0, wait, receive },
      ...(exchange.serverIPAddress ? { serverIPAddress: exchange.serverIPAddress } : {}),
      _resourceType: exchange.resourceType.toLowerCase(),
    }
  }
}

export const harSettings = Object.freeze({
  HAR_MAX_ENTRIES: MAX_ENTRIES,
  HAR_MAX_BODY_BYTES: MAX_BODY_BYTES,
  HAR_MAX_TOTAL_BYTES: MAX_TOTAL_BYTES,
  HAR_BODY_TIMEOUT_MS: BODY_TIMEOUT_MS,
})
