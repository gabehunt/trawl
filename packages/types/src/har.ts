// HTTP Archive (HAR) 1.2 types for the optional browser-tier network capture.
// The shape matches RAE's (reverse-api-engineer) own recorder closely enough that
// a `recording.har` written from these types can be handed straight to RAE.

export interface HarHeader {
  name: string
  value: string
}

export interface HarCookie {
  name: string
  value: string
}

export interface HarQueryString {
  name: string
  value: string
}

export interface HarPostData {
  mimeType: string
  text: string
  /** Present when `text` holds base64 instead of UTF-8 text. */
  encoding?: "base64"
  params?: []
}

export interface HarContent {
  size: number
  mimeType: string
  text?: string
  /** Present when `text` holds base64 instead of UTF-8 text. */
  encoding?: "base64"
  comment?: string
}

export interface HarRequest {
  method: string
  url: string
  httpVersion: string
  cookies: HarCookie[]
  headers: HarHeader[]
  queryString: HarQueryString[]
  postData?: HarPostData
  headersSize: number
  bodySize: number
  comment?: string
}

export interface HarResponse {
  status: number
  statusText: string
  httpVersion: string
  cookies: HarCookie[]
  headers: HarHeader[]
  content: HarContent
  redirectURL: string
  headersSize: number
  bodySize: number
  _transferSize?: number
  /** Why the exchange never produced a normal response, mirroring RAE's HAR. */
  _failureText?: string
  comment?: string
}

export interface HarTimings {
  send: number
  wait: number
  receive: number
  blocked?: number
  dns?: number
  connect?: number
  ssl?: number
}

export interface HarEntry {
  pageref?: string
  startedDateTime: string
  time: number
  request: HarRequest
  response: HarResponse
  cache: Record<string, never>
  timings: HarTimings
  serverIPAddress?: string
  comment?: string
  /** Lowercase Playwright resource type (`document`, `xhr`, `fetch`, ...). */
  _resourceType?: string
}

export interface HarPage {
  id: string
  startedDateTime: string
  title: string
  pageTimings: Record<string, never>
}

export interface HarLog {
  version: "1.2"
  creator: { name: string; version: string }
  pages?: HarPage[]
  entries: HarEntry[]
  comment?: string
}

/** Root object of a `.har` file. */
export interface HarDocument {
  log: HarLog
}

/** Where a completed HAR capture was written on the TRAWL host. */
export interface HarFileInfo {
  runId: string
  /** Absolute path of `recording.har` inside the TRAWL container/host. */
  path: string
  /** Download URL on the native API (`GET /hars/<runId>`). */
  url: string
  entries: number
  bytes: number
}

/** One saved HAR directory, as listed by `GET /hars`. */
export interface HarSummary {
  runId: string
  url: string
  entries: number
  bytes: number
  createdAt?: string
  targetUrl?: string
  sessionId?: string
}

/** Response of `GET /sessions/:id/har`. */
export interface SessionHarResponse {
  runId: string
  har: HarDocument
  harFile?: HarFileInfo
}
