import { randomBytes } from "node:crypto"
import { chmod, lstat, mkdir, open, readFile, readdir, rename, rm, unlink } from "node:fs/promises"
import { join, resolve } from "node:path"
import type { HarDocument, HarFileInfo, HarSummary, ScrapeResult } from "@trawl/types"
import { HAR_DIR } from "./config"
import { log, safeMessage } from "./logger"

export const HAR_RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const HAR_FILE = "recording.har"
const METADATA_FILE = "metadata.json"
const MAX_LIST = 200
const MAX_READ_BYTES = 128 * 1024 * 1024

export interface HarSaveInput {
  har: HarDocument
  runId?: string
  url?: string
  requestId?: string
  tier?: number
  sessionId?: string
  source: "scrape" | "session" | "api"
}

interface HarMetadata {
  run_id: string
  url?: string
  har_file: string
  start_time?: string
  end_time: string
  entries: number
  bytes: number
  source?: string
  request_id?: string
  tier?: number
  session_id?: string
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

function assertRunId(runId: string): void {
  if (!HAR_RUN_ID_PATTERN.test(runId)) throw new Error("invalid HAR run id")
}

async function writePrivate(path: string, data: string): Promise<void> {
  const temp = `${path}.tmp-${randomBytes(6).toString("hex")}`
  const handle = await open(temp, "wx", 0o600)
  try {
    await handle.writeFile(data, "utf8")
    await handle.sync?.().catch(() => {})
  } finally {
    await handle.close()
  }
  try {
    await rename(temp, path)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
  await chmod(path, 0o600).catch(() => {})
}

/**
 * On-disk HAR storage in RAE's run layout:
 *
 *   <root>/<runId>/recording.har
 *   <root>/<runId>/metadata.json
 *
 * Recording files contain cookies and tokens, so directories are created 0700 and files
 * 0600. Every path component is validated and symlinked roots or entries are refused.
 */
export class HarStore {
  readonly root: string

  constructor(directory: string) {
    this.root = resolve(directory)
  }

  private pathFor(runId: string, file: string): string {
    assertRunId(runId)
    const dir = join(this.root, runId)
    return file ? join(dir, file) : dir
  }

  private async ensureRoot(): Promise<void> {
    try {
      const info = await lstat(this.root)
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("HAR directory must be a real directory")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      await mkdir(this.root, { recursive: true, mode: 0o700 })
    }
    await chmod(this.root, 0o700).catch(() => {})
  }

  private async ensureRunDir(runId: string): Promise<string> {
    await this.ensureRoot()
    const dir = this.pathFor(runId, "")
    try {
      const info = await lstat(dir)
      if (info.isSymbolicLink() || !info.isDirectory())
        throw new Error("HAR capture directory must be a real directory")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      await mkdir(dir, { mode: 0o700 })
    }
    await chmod(dir, 0o700).catch(() => {})
    return dir
  }

  private async unusedRunId(): Promise<string> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const runId = randomBytes(6).toString("hex")
      try {
        await lstat(this.pathFor(runId, ""))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return runId
        throw error
      }
    }
    throw new Error("could not allocate a HAR run id")
  }

  async save(input: HarSaveInput): Promise<HarFileInfo> {
    const runId = input.runId ?? (await this.unusedRunId())
    await this.ensureRunDir(runId)
    const harPath = this.pathFor(runId, HAR_FILE)
    const serialized = JSON.stringify(input.har, null, 2)
    const bytes = Buffer.byteLength(serialized, "utf8")
    if (bytes > MAX_READ_BYTES) throw new Error(`HAR is too large to save (${bytes} bytes)`)
    await writePrivate(harPath, serialized)

    const entries = input.har.log?.entries?.length ?? 0
    const first = entries > 0 ? input.har.log.entries[0]?.startedDateTime : undefined
    const metadata: HarMetadata = {
      run_id: runId,
      ...(input.url ? { url: input.url } : {}),
      har_file: harPath,
      ...(first ? { start_time: first } : {}),
      end_time: new Date().toISOString(),
      entries,
      bytes,
      source: input.source,
      ...(input.requestId ? { request_id: input.requestId } : {}),
      ...(input.tier !== undefined ? { tier: input.tier } : {}),
      ...(input.sessionId ? { session_id: input.sessionId } : {}),
    }
    await writePrivate(this.pathFor(runId, METADATA_FILE), JSON.stringify(metadata, null, 2))
    return { runId, path: harPath, url: `/hars/${runId}`, entries, bytes }
  }

  async read(runId: string): Promise<string | undefined> {
    const path = this.pathFor(runId, HAR_FILE)
    try {
      const info = await lstat(path)
      if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_READ_BYTES) return undefined
      return await readFile(path, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw error
    }
  }

  async info(runId: string): Promise<HarFileInfo | undefined> {
    const path = this.pathFor(runId, HAR_FILE)
    try {
      const info = await lstat(path)
      if (info.isSymbolicLink() || !info.isFile()) return undefined
      const metadata = await this.metadata(runId)
      return {
        runId,
        path,
        url: `/hars/${runId}`,
        entries: metadata?.entries ?? 0,
        bytes: info.size,
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw error
    }
  }

  private async metadata(runId: string): Promise<HarMetadata | undefined> {
    try {
      const raw = await readFile(this.pathFor(runId, METADATA_FILE), "utf8")
      const parsed = JSON.parse(raw) as Partial<HarMetadata>
      if (typeof parsed !== "object" || parsed === null) return undefined
      return parsed as HarMetadata
    } catch {
      return undefined
    }
  }

  async list(): Promise<HarSummary[]> {
    let entries
    try {
      entries = await readdir(this.root, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw error
    }
    const candidates = entries
      .filter((entry) => entry.isDirectory() && HAR_RUN_ID_PATTERN.test(entry.name))
      .slice(0, MAX_LIST)
    const summaries: HarSummary[] = []
    for (const candidate of candidates) {
      const runId = candidate.name
      try {
        const fileInfo = await this.info(runId)
        if (!fileInfo) continue
        const metadata = await this.metadata(runId)
        summaries.push({
          runId,
          url: `/hars/${runId}`,
          entries: metadata?.entries ?? 0,
          bytes: fileInfo.bytes,
          ...(metadata?.end_time ? { createdAt: metadata.end_time } : {}),
          ...(metadata?.url ? { targetUrl: metadata.url } : {}),
          ...(metadata?.session_id ? { sessionId: metadata.session_id } : {}),
        })
      } catch {
        // A concurrently removed or unreadable capture is skipped, not fatal to listing.
      }
    }
    summaries.sort((left, right) => (right.createdAt ?? "").localeCompare(left.createdAt ?? ""))
    return summaries
  }

  async delete(runId: string): Promise<boolean> {
    const dir = this.pathFor(runId, "")
    try {
      const info = await lstat(dir)
      if (info.isSymbolicLink() || !info.isDirectory()) return false
      await rm(dir, { recursive: true, force: false })
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
      throw error
    }
  }
}

export const hars = HAR_DIR ? new HarStore(HAR_DIR) : undefined

/** Writes a requested scrape HAR to disk, if it was captured and storage is configured. */
export async function persistScrapeHar(
  result: ScrapeResult,
  request: { har?: boolean; harRunId?: string; sessionId?: string },
  requestId: string,
  store: HarStore | undefined = hars,
): Promise<void> {
  if (!request.har) return
  if (!result.har) {
    if (!result.harError && result.tier === 1) {
      result.harError = "HAR recording requires a browser tier; use skipHttp: true, maxTier: 3 (or SCRAPE_MIN_TIER=3)"
    }
    return
  }
  if (!store) {
    if (request.harRunId) result.harError = "HAR_DIR is not configured, so no HAR file was written"
    return
  }
  try {
    result.harFile = await store.save({
      har: result.har,
      runId: request.harRunId,
      url: result.url,
      requestId,
      tier: result.tier,
      sessionId: request.sessionId,
      source: "scrape",
    })
  } catch (error) {
    result.harError = safeMessage(message(error))
    log("warn", "scrape", { event: "har.save-failed", request: requestId, reason: safeMessage(message(error)) })
  }
}
