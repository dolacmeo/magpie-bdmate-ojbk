// Unit tests for the runtime model list (no network: fetch is stubbed).
import test from "node:test"
import assert from "node:assert/strict"
import { DuMateEnterpriseOjbkPlugin as DuMateEnterprisePlugin, _internal } from "../index.mjs"

const realFetch = globalThis.fetch
const items = [
  { id: "kimi-k31", apiName: "kimi-k31", modelID: "kimi-k31", modelName: "Kimi-K3.1 Pro", maxInputTokens: 1048576, maxOutputTokens: 1048576, enabled: true, accessStatus: "Running" },
  { id: "glm-53", apiName: "glm-53", modelName: "GLM-5.3", maxInputTokens: 1000000, maxOutputTokens: 128000, enabled: true, accessStatus: "Running" },
  { id: "glm-53-flash", apiName: "glm-53-flash", modelName: "GLM-5.3 Flash", maxInputTokens: 1000000, maxOutputTokens: 128000, enabled: true, accessStatus: "Running" },
  { id: "deepseek-v4-pro", apiName: "deepseek-v4-pro", modelName: "DeepSeek-V4 Pro", maxInputTokens: 1000000, maxOutputTokens: 384000, enabled: true, accessStatus: "Running" },
  { id: "deepseek-v41-flash", apiName: "deepseek-v41-flash", modelName: "DeepSeek-V4.1 Flash", maxInputTokens: 1000000, maxOutputTokens: 384000, enabled: true, accessStatus: "Running" },
  { id: "qwen38-flash", apiName: "qwen38-flash", modelName: "Qwen-3.8 Flash", maxInputTokens: 983000, maxOutputTokens: 128000, enabled: true, accessStatus: "Running" },
  { id: "ernie-v55-flash-preview", apiName: "ernie-v55-flash-preview", modelName: "ERNIE-5.5 Flash Preview", maxInputTokens: 1024000, maxOutputTokens: 1024000, enabled: true, accessStatus: "Running" },
  { id: "glm-54", apiName: "glm-54", modelName: "GLM-5.4", maxInputTokens: 1000000, maxOutputTokens: 128000, enabled: true, accessStatus: "Running" },
  { id: "qwen4-max", apiName: "qwen4-max", modelName: "Qwen-4 Max", maxInputTokens: 983000, maxOutputTokens: 128000, enabled: true, accessStatus: "Running" },
  // must be dropped: switched off / not serving
  { id: "old-model", apiName: "old-model", modelName: "Old", enabled: false, accessStatus: "Running" },
  { id: "paused-model", apiName: "paused-model", modelName: "Paused", enabled: true, accessStatus: "Stopped" },
  { modelName: "No id" },
]

function stubFetch(handler) {
  let calls = 0
  globalThis.fetch = async (url, init) => {
    calls++
    return handler(String(url), init ?? {})
  }
  return () => calls
}
const json = (payload, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })

const authFor = (tenantApi) => ({
  type: "oauth",
  source: "desktop",
  tenantApi,
  tenantId: "t-1",
  userId: "u-1",
  cookies: [{ name: "dumate_enterprise_sessionid", value: "s" }],
})

test.afterEach(() => { globalThis.fetch = realFetch })

test("tenantModelEntry: maps one item, drops what must not be listed", () => {
  const [id, model] = _internal.tenantModelEntry(items[1])
  assert.equal(id, "glm-53")
  assert.deepEqual(model.limit, { context: 1000000, output: 128000 })
  assert.equal(model.name, "GLM-5.3")
  assert.equal(model.reasoning, true)
  assert.deepEqual(model.modalities, { input: ["text"], output: ["text"] })

  assert.equal(_internal.tenantModelEntry({ id: "x", enabled: false }), null)
  assert.equal(_internal.tenantModelEntry({ id: "x", accessStatus: "Stopped" }), null)
  assert.equal(_internal.tenantModelEntry({ modelName: "no id" }), null)
})

test("modelsFromTenant: 9 usable models out of 12 items", () => {
  const models = _internal.modelsFromTenant(items)
  assert.equal(Object.keys(models).length, 9)
  assert.ok(models["qwen4-max"])
  assert.equal(models["old-model"], undefined)
})

test("FALLBACK_MODELS snapshot covers the same 9 ids", () => {
  const ids = _internal.FALLBACK_MODELS.map((m) => m.id).sort()
  const expected = items.filter((i) => i.accessStatus === "Running" && i.enabled !== false && i.apiName).map((i) => i.apiName).sort()
  assert.deepEqual(ids, expected)
})

test("models hook reads the tenant list, then serves it from cache", async () => {
  const calls = stubFetch(() => json({ items, totalCount: items.length }))
  const plugin = await DuMateEnterprisePlugin()
  const given = { models: { "glm-53": { name: "GLM-5.3 (snapshot)" } } }
  const auth = authFor("https://tenant-a.example/api/dumate-enterprise/app")

  const first = await plugin.provider.models(given, { auth })
  assert.equal(Object.keys(first).length, 9)
  assert.equal(first["glm-53"].name, "GLM-5.3")
  assert.equal(calls(), 1)

  // cached: no second request, same object
  const second = await plugin.provider.models(given, { auth })
  assert.equal(second, first)
  assert.equal(calls(), 1)

  // refresh bypasses the cache
  await plugin.provider.models(given, { auth, refresh: true })
  assert.equal(calls(), 2)
})

test("models hook hands the given list back unchanged when the tenant call fails", async () => {
  stubFetch(() => new Response("boom", { status: 500 }))
  const plugin = await DuMateEnterprisePlugin()
  const snapshot = { "glm-53": { name: "GLM-5.3" } }
  const given = { models: snapshot }
  const got = await plugin.provider.models(given, { auth: authFor("https://tenant-b.example/api/dumate-enterprise/app") })
  // magpie reads "same object" as fellBack and keeps the list it already had
  assert.equal(got, given.models)
})

test("models hook marks a refused sign-in as expired", async () => {
  stubFetch(() => new Response("", { status: 401 }))
  const plugin = await DuMateEnterprisePlugin()
  const given = { models: {} }
  await assert.rejects(
    () => plugin.provider.models(given, { auth: authFor("https://tenant-c.example/api/dumate-enterprise/app") }),
    (e) => e.signIn === "expired",
  )
})

test("models hook is a no-op without a signed-in account", async () => {
  const calls = stubFetch(() => json({ items }))
  const plugin = await DuMateEnterprisePlugin()
  const given = { models: { a: { name: "A" } } }
  assert.equal(await plugin.provider.models(given, {}), given.models)
  assert.equal(await plugin.provider.models(given, { auth: { type: "oauth", cookies: [] } }), given.models)
  assert.equal(await plugin.provider.models(given, { auth: { type: "oauth", cookies: [{ name: "c", value: "v" }] } }), given.models)
  assert.equal(calls(), 0)
})
