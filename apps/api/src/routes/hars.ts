import { PoolExhaustedError } from "@trawl/browser"
import { RequestValidationError } from "@trawl/tiers"
import { Elysia } from "elysia"
import { HAR_RUN_ID_PATTERN, type HarStore, hars } from "../harStore"

export function harsRoute(store: HarStore | undefined = hars) {
  const requireStore = () => {
    if (!store) throw new RequestValidationError("HAR storage is disabled; set HAR_DIR to enable saved HAR files", 503)
    return store
  }
  const checkId = (id: string) => {
    if (!HAR_RUN_ID_PATTERN.test(id)) throw new RequestValidationError("Invalid HAR run id", 400)
  }
  return new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof RequestValidationError || error instanceof PoolExhaustedError) {
        set.status = error instanceof RequestValidationError ? error.statusCode : 429
        return { error: error.message }
      }
      set.status = 500
      return { error: error instanceof Error ? error.message : String(error) }
    })
    .get("/hars", async () => ({ hars: await requireStore().list() }))
    .get("/hars/:id", async ({ params, set }) => {
      const harStore = requireStore()
      checkId(params.id)
      const raw = await harStore.read(params.id)
      if (raw === undefined) throw new RequestValidationError("HAR not found", 404)
      set.headers["content-type"] = "application/json; charset=utf-8"
      set.headers["content-disposition"] = `attachment; filename="${params.id}.har"`
      set.headers["x-trawl-har-id"] = params.id
      return raw
    })
    .delete("/hars/:id", async ({ params }) => {
      const harStore = requireStore()
      checkId(params.id)
      if (!(await harStore.delete(params.id))) throw new RequestValidationError("HAR not found", 404)
      return { status: "ok" }
    })
}
