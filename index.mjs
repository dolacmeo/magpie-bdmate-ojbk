// OpenCode & Magpie provider plugin for Baidu DuMate Enterprise (百度搭子企业版).
//
// Chain (verified 2026-11-03 on an enterprise tenant):
//   enterprise session cookie (dumate_enterprise_sessionid)
//     -> GET {TENANT_API}/v1/user               (whoami: tenantId, userId, displayName)
//     -> GET {TENANT_API}/v1/user_token         (Bearer token, ~6h TTL)
//     -> POST https://dumate-svc.baidu.com/gateway/apis/ais-v2/chat/completions
//        (OpenAI-compatible; consumes the tenant's shared resource pool)
//
// Login methods:
// 1. desktop — reuse the local DuMate (enterprise) login: read auth.json's
//    enterpriseApiBaseUrl and decrypt its "cookies" with the .cookie-key
//    AES-256-GCM key (read-only, never writes)
// 2. manual — paste "dumate_enterprise_sessionid=...; tenantApi=https://<tenant-domain>/api/dumate-enterprise/app"
//    (cookie decrypted from the desktop client's auth.json; tenantApi points at the tenant)
//
// Usage/quota: GET {TENANT_API}/users/{bceUserId}/info returns userCredits
// (totalCredits/usedCredits/remainingCredits) plus today/month call stats.
// The enterprise edition has no daily check-in (resource points are
// organization-purchased), so no checkin hook is implemented on purpose.
import { createDecipheriv, createHash, randomUUID } from "node:crypto"
import { readFileSync, statSync, existsSync, mkdirSync, rmSync } from "node:fs"
import { spawn } from "node:child_process"
import { tmpdir } from "node:os"
import { createServer } from "node:net"
import { join, dirname } from "node:path"

const PROVIDER_ID = "dumate-enterprise"
const PROVIDER_NAME = "百度搭子企业版"
const PERSONAL_ID = "dumate"
const PERSONAL_NAME = "百度搭子个人版"
const GATEWAY_CHAT = "https://dumate-svc.baidu.com/gateway/apis/ais-v2/chat/completions"
const GATEWAY_BASE = "https://dumate-svc.baidu.com/gateway/apis/ais-v2"
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DuMate/1.0.87 Chrome/130.0.0.0 Electron/33.0.0 Safari/537.36"
const TOKEN_TTL_MS = 30 * 60 * 1000 // proactive refresh; server gives ~6h
const ENTERPRISE_API_PATH = "/api/dumate-enterprise/app" // fixed prefix on every tenant domain

// Fallback catalog (mirrors POST /v1/model/list-all on an enterprise tenant).
const FALLBACK_MODELS = [
  { id: "kimi-k31", name: "Kimi-K3.1 Pro", context: 1048576, output: 1048576, reasoning: true },
  { id: "glm-53", name: "GLM-5.3", context: 1000000, output: 128000, reasoning: true },
  { id: "glm-53-flash", name: "GLM-5.3 Flash", context: 1000000, output: 128000, reasoning: true },
  { id: "deepseek-v4-pro", name: "DeepSeek-V4 Pro", context: 1000000, output: 384000, reasoning: true },
  { id: "deepseek-v41-flash", name: "DeepSeek-V4.1 Flash", context: 1000000, output: 384000, reasoning: true },
  { id: "qwen38-flash", name: "Qwen-3.8 Flash", context: 983000, output: 128000, reasoning: true },
  // Added by the tenant after 2026-11-03; these limits were read back from
  // POST /v1/model/list-all on 2026-12-04.
  { id: "ernie-v55-flash-preview", name: "ERNIE-5.5 Flash Preview", context: 1024000, output: 1024000, reasoning: true },
  { id: "glm-54", name: "GLM-5.4", context: 1000000, output: 128000, reasoning: true },
  { id: "qwen4-max", name: "Qwen-4 Max", context: 983000, output: 128000, reasoning: true },
]

// ---- icon (same degradation chain as magpie-dumate) ------------------------
const MAX_ICON_URI = 1024 * 1024
function pngDataUri(buf) {
  if (!buf?.length) return ""
  if (!(buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)) return ""
  const encoded = buf.toString("base64")
  if (encoded.length + 32 > MAX_ICON_URI) return ""
  return `data:image/png;base64,${encoded}`
}
function iconFromFile(name) {
  try { return pngDataUri(readFileSync(new URL("./" + name, import.meta.url))) } catch { return "" }
}
function iconFromPluginDir() {
  try { return pngDataUri(readFileSync(new URL("./icon.png", import.meta.url))) } catch { return "" }
}
function iconFromDesktopApp() {
  try {
    const installJson = JSON.parse(readFileSync(join(desktopUserDataDir(), "install.json"), "utf8"))
    const installDir = String(installJson?.installDir ?? "").trim()
    if (!installDir) return ""
    for (const name of ["256x256.png", "128x128.png", "512x512.png"]) {
      try {
        const uri = pngDataUri(readFileSync(join(installDir, "program", "resources", "resources", "icons", name)))
        if (uri) return uri
      } catch { /* next size */ }
    }
  } catch { /* not installed */ }
  return ""
}
function iconFromBundle() {
  try {
    const svg = readFileSync(new URL("./icon.svg", import.meta.url), "utf8")
    if (!svg.trim()) return ""
    return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`
  } catch { return "" }
}
const pluginIcon = iconFromPluginDir() || iconFromDesktopApp() || iconFromBundle()

// ---- desktop login reuse (read-only, same data dir as personal edition) ----
function desktopUserDataDir() {
  const v = String(process.env.DUMATE_USER_DATA_DIR ?? "").trim()
  if (v) return v
  return join(process.env.APPDATA ?? "", "qianfan-desktop-app")
}
// tenantApi = <enterpriseApiBaseUrl from auth.json> + the fixed app path
// readDesktopLogins reads both editions' sign-ins out of the same client install:
// the client keeps one profile per edition (personal has no enterpriseApiBaseUrl).
function readDesktopLogins() {
  try {
    const dir = desktopUserDataDir()
    const auth = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"))
    const keyBuf = readFileSync(join(dir, ".cookie-key"))
    if (keyBuf.length !== 32) return null
    const out = { enterprise: null, personal: null }
    const decode = (field) => {
      const buf = Buffer.from(String(field), "base64")
      const decipher = createDecipheriv("aes-256-gcm", keyBuf, buf.subarray(0, 12))
      decipher.setAuthTag(buf.subarray(12, 28))
      const arr = JSON.parse(Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8"))
      return Array.isArray(arr) && arr.length ? arr : null
    }
    for (const p of Array.isArray(auth.accountProfiles) ? auth.accountProfiles : []) {
      if (!p || typeof p.encryptedCookies !== "string" || !p.encryptedCookies) continue
      let cookies = null
      try { cookies = decode(p.encryptedCookies) } catch { continue }
      if (!cookies) continue
      const entry = {
        cookies,
        accountId: String(p.bceAccountId || ""),
        userId: String(p.bceUserId || ""),
        name: String(p.displayName || ""),
        source: "desktop",
        tenantApi: tenantApiFromBaseUrl(p.enterpriseApiBaseUrl),
      }
      if (p.enterpriseApiBaseUrl) {
        if (!out.enterprise) out.enterprise = entry
      } else if (!out.personal) {
        out.personal = entry
      }
    }
    const active = activeDesktopProfile(auth)
    if (!out.enterprise && active && active.enterpriseApiBaseUrl && typeof auth.cookies === "string" && auth.cookies) {
      try {
        const cookies = decode(auth.cookies)
        if (cookies) {
          out.enterprise = {
            cookies,
            accountId: String(active.bceAccountId || ""),
            userId: String(active.bceUserId || ""),
            name: String(active.displayName || ""),
            source: "desktop",
            tenantApi: tenantApiFromBaseUrl(active.enterpriseApiBaseUrl),
          }
        }
      } catch {}
    }
    return out
  } catch { return null }
}

function tenantApiFromBaseUrl(baseUrl) {
  const base = String(baseUrl ?? "").trim().replace(/\/+$/, "")
  return base ? base + ENTERPRISE_API_PATH : ""
}
// activeDesktopProfile is the profile the client is showing: the one named by
// activeProfileId, else the first. Reading accountProfiles[0] unconditionally
// mixed up a personal and an enterprise sign-in on the same install.
function activeDesktopProfile(auth) {
  const profiles = Array.isArray(auth?.accountProfiles) ? auth.accountProfiles : []
  if (!profiles.length) return null
  const active = auth?.activeProfileId
    ? profiles.find((p) => p?.profileId === auth.activeProfileId)
    : null
  return active ?? profiles[0]
}

function readDesktopLogin() {
  try {
    const dir = desktopUserDataDir()
    const authPath = join(dir, "auth.json")
    const st = statSync(authPath)
    if (!st.isFile() || st.size <= 0 || st.size > 1024 * 1024) return null
    const auth = JSON.parse(readFileSync(authPath, "utf8"))
    const cookiesField = auth?.cookies
    if (typeof cookiesField !== "string" || !cookiesField) return null
    const key = readFileSync(join(dir, ".cookie-key"))
    if (key.length !== 32) return null
    const buf = Buffer.from(cookiesField, "base64")
    const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12))
    decipher.setAuthTag(buf.subarray(12, 28))
    const arr = JSON.parse(Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8"))
    if (!Array.isArray(arr) || !arr.length) return null
    const first = activeDesktopProfile(auth) ?? {}
    return {
      cookies: arr,
      accountId: String(first.bceAccountId ?? ""),
      userId: String(first.bceUserId ?? ""),
      tenantApi: tenantApiFromBaseUrl(auth?.enterpriseApiBaseUrl ?? first.enterpriseApiBaseUrl),
      name: String(first.displayName ?? ""),
      source: "desktop",
      providerType: String(auth?.activeProviderType ?? ""),
    }
  } catch { return null }
}

// ---- cookie helpers --------------------------------------------------------
function parseCookieString(raw) {
  const out = []
  for (const part of String(raw ?? "").split(/;\s*/)) {
    const idx = part.indexOf("=")
    if (idx <= 0) continue
    const name = part.slice(0, idx).trim()
    let value = part.slice(idx + 1).trim()
    if (!name) continue
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    out.push({ name, value, domain: ".dumate.cn" })
  }
  return out
}
const cookieHeaderOf = (cookies) => cookies.map((c) => `${c.name}=${c.value}`).join("; ")

// ---- text safety (same as magpie-dumate) -----------------------------------
const cardText = (value, max = 200) => {
  const cleaned = String(value ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .trim()
  const points = Array.from(cleaned)
  return points.length > max ? points.slice(0, max).join("") : cleaned
}

// ---- tenant console API ----------------------------------------------------
function htmlSignInError() {
  const err = new Error("DuMate 企业版登录态已失效（接口返回登录页），请重新登录")
  err.signIn = "expired"
  return err
}
async function consoleGet(path, cookieStr) {
  const res = await fetch(path, {
    headers: { Cookie: cookieStr, "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  let payload = null
  try { payload = JSON.parse(text) } catch {}
  if (payload === null || typeof payload !== "object") throw htmlSignInError()
  return payload
}

// ---- tenant model list (read at runtime, not a snapshot) -------------------
// magpie calls the models hook on every listing: `given` is the provider as the
// config hook built it (snapshot models in given.models), and the options carry
// the signed-in account plus that listing's abort signal, so the tenant's own
// list can be read instead of shipping one copied once. The snapshot stays for
// the not-signed-in / offline case.
const MODEL_LIST_TTL_MS = 5 * 60 * 1000
const modelListCache = new Map() // cache key -> { at, models }

function modelListKeyOf(tenantApi, cookieHeader) {
  return `${tenantApi}\u0000${cookieHeader}`
}

// tenantModelEntry maps one POST /v1/model/list-all item onto a magpie model
// entry, in the same shape the snapshot above is written as.
function tenantModelEntry(item) {
  const id = String(item?.apiName ?? item?.modelID ?? item?.id ?? "").trim()
  if (!id) return null
  if (item?.enabled === false) return null
  if (item?.accessStatus && item.accessStatus !== "Running") return null
  const context = Number(item?.maxInputTokens) || 0
  const output = Number(item?.maxOutputTokens) || 0
  return [
    id,
    {
      name: String(item?.modelName ?? "").trim() || id,
      ...(context || output ? { limit: { context, output } } : {}),
      tool_call: true,
      // The gateway returns reasoning_content on this protocol whatever
      // thinkingMode says (every model on the tenant was verified reasoning on).
      reasoning: true,
      attachment: false,
      modalities: { input: ["text"], output: ["text"] },
    },
  ]
}

function modelsFromTenant(items) {
  const out = {}
  for (const item of Array.isArray(items) ? items : []) {
    const pair = tenantModelEntry(item)
    if (pair) out[pair[0]] = pair[1]
  }
  return out
}

async function fetchTenantModelList(tenantApi, cookieHeader, signal) {
  // the host bounds this listing with its own signal; solo callers (tests, a
  // listing magpie did not bound) still get a deadline instead of a hung fetch
  const deadline = AbortSignal.timeout(20_000)
  const stop = signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, deadline]) : signal ?? deadline
  const res = await fetch(`${tenantApi}/v1/model/list-all`, {
    method: "POST",
    headers: { Cookie: cookieHeader, "User-Agent": UA, Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ pageNo: 1, pageSize: 500 }),
    signal: stop,
  })
  if (!res.ok) {
    const err = new Error(`租户模型清单请求失败：HTTP ${res.status}`)
    if (res.status === 401 || res.status === 403) err.signIn = "expired"
    throw err
  }
  const text = await res.text()
  let payload = null
  try { payload = JSON.parse(text) } catch {}
  if (payload === null || typeof payload !== "object") throw htmlSignInError()
  const items = Array.isArray(payload.items)
    ? payload.items
    : Array.isArray(payload.data)
      ? payload.data
      : []
  if (!items.length) throw new Error("租户模型清单为空")
  return items
}

// ---- browser sign-in (Chromium + CDP, throwaway profile) -------------------
// Vendor OAuth callbacks land on their own origin, so a plugin cannot read the
// browser's cookies directly. Chrome/Edge can be driven over CDP instead: we
// start a throwaway profile with --remote-debugging-port, the user signs in in
// that window (password, SMS, email, even a slider), and we poll
// Storage.getCookies until the session cookie shows up.
const hasOwnProp = (o, k) => Object.prototype.hasOwnProperty.call(o ?? {}, k)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function chromiumCandidates() {
  const local = process.env.LOCALAPPDATA || ""
  const roam = process.env.APPDATA || ""
  const home = process.env.USERPROFILE || process.env.HOME || ""
  if (process.platform === "win32") {
    return [
      [local + "\\Microsoft\\Edge\\Application\\msedge.exe", "Edge"],
      [local + "\\Google\\Chrome\\Application\\chrome.exe", "Chrome"],
      [local + "\\BraveSoftware\\Brave-Browser\\Application\\brave.exe", "Brave"],
      [local + "\\Chromium\\Application\\chrome.exe", "Chromium"],
      [local + "\\360ChromeX\\Chrome\\Application\\360ChromeX.exe", "360极速浏览器X"],
      [local + "\\360Chrome\\Chrome\\Application\\360chrome.exe", "360浏览器"],
      [roam + "\\360se6\\Application\\360se.exe", "360安全浏览器"],
      ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "Edge"],
      ["C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe", "Edge"],
      ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "Chrome"],
    ]
  }
  if (process.platform === "darwin") {
    return [
      ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "Chrome"],
      ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "Edge"],
      ["/Applications/Chromium.app/Contents/MacOS/Chromium", "Chromium"],
      ["/Applications/Brave Browser.app/Contents/MacOS/Brave Browser", "Brave"],
    ]
  }
  return [
    ["/usr/bin/google-chrome", "Chrome"],
    ["/usr/bin/chromium", "Chromium"],
    ["/usr/bin/microsoft-edge", "Edge"],
    [home + "/.local/bin/chrome", "Chrome"],
  ]
}

function findChromium() {
  for (const [exe, name] of chromiumCandidates()) {
    if (!exe) continue
    try { if (existsSync(exe)) return { exe, name } } catch {}
  }
  return null
}

function freePort() {
  return new Promise((resolve) => {
    createServer()
      .once("error", () => resolve(0))
      .once("listening", function () {
        const port = this.address().port
        this.close(() => resolve(port))
      })
      .listen(0, "127.0.0.1")
  })
}

async function waitJson(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastError = ""
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) })
      if (res.ok) return await res.json()
      lastError = "HTTP " + res.status
    } catch (e) {
      lastError = e && e.message ? e.message : String(e)
    }
    await sleep(300)
  }
  throw new Error("浏览器调试端口没有就绪（" + lastError + "）")
}

function cdpOpen(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    const timer = setTimeout(() => { try { ws.close() } catch {}; reject(new Error("CDP 连接超时")) }, 10_000)
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(ws) })
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP 连接失败")) })
  })
}

let cdpSeq = 0
function cdpCall(ws, method, params = {}) {
  const id = ++cdpSeq
  return new Promise((resolve, reject) => {
    const onMessage = (ev) => {
      let msg = null
      try { msg = JSON.parse(String(ev.data)) } catch { return }
      if (!msg || msg.id !== id) return
      ws.removeEventListener("message", onMessage)
      if (msg.error) reject(new Error(msg.error.message || "CDP 调用失败"))
      else resolve(msg.result || {})
    }
    ws.addEventListener("message", onMessage)
    ws.send(JSON.stringify({ id, method, params }))
  })
}

// browserCookieLogin opens a throwaway Chromium window and waits for the named
// session cookie on one of the given domains.
async function browserCookieLogin({ startUrl, requiredName, domains = [], timeoutMs = 300_000 }) {
  const found = findChromium()
  if (!found) throw new Error("没有找到 Chrome / Edge，无法用浏览器登录")
  const port = await freePort()
  if (!port) throw new Error("分配调试端口失败")
  const profile = join(tmpdir(), "dumate-ojbk-" + Date.now())
  try { mkdirSync(profile, { recursive: true }) } catch {}
  const child = spawn(found.exe, [
    "--remote-debugging-port=" + port,
    "--user-data-dir=" + profile,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate",
    startUrl,
  ], { stdio: "ignore" })
  let ws = null
  try {
    const version = await waitJson("http://127.0.0.1:" + port + "/json/version", 25_000)
    if (!version || !version.webSocketDebuggerUrl) throw new Error("受控浏览器没有暴露调试端口")
    ws = await cdpOpen(version.webSocketDebuggerUrl)
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      let cookies = []
      try { cookies = ((await cdpCall(ws, "Storage.getCookies")).cookies) || [] } catch {}
      const mine = cookies.filter((c) => domains.some((d) => String(c.domain || "").includes(d)))
      if (mine.some((c) => c.name === requiredName && c.value)) {
        return mine.map((c) => ({ name: c.name, value: c.value, domain: c.domain }))
      }
      await sleep(1500)
    }
    throw new Error("等待浏览器登录超时（没有拿到 " + requiredName + "）")
  } finally {
    try { if (ws) ws.close() } catch {}
    try { child.kill() } catch {}
    try { rmSync(profile, { recursive: true, force: true }) } catch {}
  }
}

// ---- enterprise sign-in: Baidu Agent Identity (no browser) -----------------
// GET {tenantApi}/v1/login_url answers the OAuth authorize URL; the page behind
// it carries SESSION_ID + ENABLED_LOGIN_METHODS (PASSWORD | SMS | EMAIL). The
// session endpoint answers {status, redirectUrl}; fetching that redirect sets
// dumate_enterprise_sessionid, which is the whole sign-in.
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o ?? {}, k)

const domainPrompt = () => ({ type: "text", key: "domain", message: "企业域（如 dazi.dumate.cn）", placeholder: "dazi.dumate.cn" })
const usernamePrompt = () => ({ type: "text", key: "username", message: "用户名（或邮箱）" })
const passwordPrompt = () => ({ type: "text", key: "password", message: "密码（仅本次登录使用，不落盘）" })
const mobilePrompt = () => ({ type: "text", key: "mobile", message: "手机号（11 位大陆手机号）", placeholder: "13800000000" })
const emailPrompt = () => ({ type: "text", key: "email", message: "邮箱" })

function normalizeTenantDomain(raw) {
  let v = String(raw ?? "").trim()
  if (!v) throw new Error("企业域不能为空，例如 dazi.dumate.cn")
  if (!/^https?:\/\//i.test(v)) v = "https://" + v
  const u = new URL(v)
  return u.origin.replace(/\/+$/, "")
}

function parseIdentityPage(html) {
  const text = String(html ?? "")
  const sid = (text.match(/SESSION_ID\s*=\s*"([^"]+)"/) || [])[1] || ""
  const raw = (text.match(/ENABLED_LOGIN_METHODS\s*=\s*(\[[^\]]*\])/) || [])[1] || "[]"
  let methods = []
  try { methods = JSON.parse(raw) } catch {}
  return { sid, methods: Array.isArray(methods) ? methods : [] }
}

async function identitySession(loginUrl) {
  const res = await fetch(loginUrl, { headers: { "User-Agent": UA, Accept: "text/html" }, signal: AbortSignal.timeout(20_000) })
  const html = await res.text()
  const page = parseIdentityPage(html)
  if (!res.ok || !page.sid) throw new Error("登录页读取失败（HTTP " + res.status + "）：确认企业域填写正确")
  const origin = new URL(loginUrl).origin
  return {
    sid: page.sid,
    methods: page.methods,
    origin,
    base: origin + "/v1/agent-identity/inbound/login/session/" + page.sid,
  }
}

async function identityPost(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA, Accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25_000),
  })
  let payload = null
  try { payload = await res.json() } catch {}
  const message = (payload && (payload.message || payload.error)) || "HTTP " + res.status
  if (!res.ok) throw new Error("登录失败：" + message)
  if (payload && payload.code && String(payload.code).includes("Exception")) throw new Error("登录失败：" + message)
  return payload || {}
}

async function fetchLoginUrl(tenantApi) {
  const res = await fetch(tenantApi + "/v1/login_url", {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  let payload = null
  try { payload = JSON.parse(text) } catch {}
  const url = payload && (payload.loginUrl || payload.url)
  if (!res.ok || !url) throw new Error("获取登录地址失败（HTTP " + res.status + "）：确认企业域填写正确")
  return String(url)
}

// sessionFromRedirect follows the post-login hops and keeps the tenant session.
async function sessionFromRedirect(redirectUrl) {
  let url = String(redirectUrl ?? "")
  const jar = new Map()
  for (let hop = 0; hop < 5 && url; hop++) {
    const res = await fetch(url, { redirect: "manual", headers: { "User-Agent": UA, Accept: "text/html,*/*" }, signal: AbortSignal.timeout(20_000) })
    const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : []
    for (const line of list) {
      const m = /^([^=;\s]+)=([^;]*)/.exec(String(line))
      if (!m || !/sessionid|bce-/i.test(m[1])) continue
      jar.set(m[1], { name: m[1], value: m[2], domain: new URL(url).hostname })
    }
    const loc = res.headers.get("location")
    if (!loc) break
    url = new URL(loc, httpUrlBase(url)).toString()
  }
  const cookies = [...jar.values()]
  if (!cookies.length) throw new Error("登录跳转没有下发企业版会话 Cookie，请改用其他登录方式")
  return cookies
}

function httpUrlBase(u) { try { return new URL(u).origin } catch { return u } }

async function tenantWhoami(tenantApi, cookieStr) {
  const res = await fetch(tenantApi + "/v1/user", {
    headers: { Cookie: cookieStr, "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  })
  const payload = await res.json().catch(() => null)
  if (!res.ok || !payload || !payload.tenantId) throw new Error("登录校验失败（/v1/user 没有 tenantId）")
  return payload
}

function enterpriseAuthFrom(cookies, me, tenantApi) {
  return {
    type: "success",
    access: "cookie:" + cookieHeaderOf(cookies),
    refresh: "",
    expires: 0,
    source: "web",
    accountId: String(me.bceAccountId || ""),
    userId: String(me.userId || ""),
    tenantApi,
    tenantId: String(me.tenantId || ""),
    name: String(me.displayName || ""),
    cookies,
  }
}

// enterpriseSignIn runs the whole chain: login_url -> identity -> cookie -> whoami.
async function enterpriseSignIn(domain, credential) {
  const origin = normalizeTenantDomain(domain)
  const tenantApi = origin + ENTERPRISE_API_PATH
  const loginUrl = await fetchLoginUrl(tenantApi)
  const session = await identitySession(loginUrl)
  let result
  if (credential && credential.password !== undefined) {
    result = await identityPost(session.base + "/passwordLogin", {
      username: String(credential.username || ""),
      password: String(credential.password || ""),
    })
  } else if (credential && credential.code !== undefined) {
    result = await identityPost(session.base + "/code-login", {
      type: String(credential.type || "MOBILE"),
      contact: String(credential.contact || ""),
      code: String(credential.code || ""),
    })
  } else {
    throw new Error("缺少登录凭据")
  }
  if (result.status === "force_reset_password") throw new Error("该账号被要求先重置密码，请在浏览器登录页处理后重试")
  const redirectUrl = result.redirectUrl || ""
  if (!redirectUrl) throw new Error("登录没有返回跳转地址，请改用其他登录方式")
  const cookies = await sessionFromRedirect(redirectUrl)
  const me = await tenantWhoami(tenantApi, cookieHeaderOf(cookies))
  const auth = enterpriseAuthFrom(cookies, me, tenantApi)
  try { auth.deviceId = await enterpriseDeviceId(auth, cookieHeaderOf(cookies), tenantApi) } catch {}
  return auth
}

async function enterpriseSendCode(domain, type, contact) {
  const origin = normalizeTenantDomain(domain)
  const tenantApi = origin + ENTERPRISE_API_PATH
  const loginUrl = await fetchLoginUrl(tenantApi)
  const session = await identitySession(loginUrl)
  await identityPost(session.base + "/send-code", { type, contact })
  return tenantApi
}

// ---- enterprise device identity -------------------------------------------
// The gateway's newer models (glm-54, ernie-v55-flash-preview) refuse a plain
// enterprise call with 400 "required headers invalid" unless the request also
// carries X-Dumate-Device-Id, and that id must be a device the tenant has
// registered. The official client keeps one in
// qianfan_desk_xdg/data/sts/device_id.json; a plugin can register its own with
//   POST {tenantApi}/v1/asc/identity/register {"vmid":"windows.<64 hex>"}
// and then send "1|windows.<64 hex>". The vmid is derived from the account, so
// it is stable across restarts and the registration is idempotent.
const deviceCache = new Map() // account key -> "1|windows.<hash>"

function deviceKeyOf(auth) {
  const a = auth || {}
  return [a.tenantId || "", a.userId || "", a.accountId || ""].join("|")
}

function vmidFromKey(key) {
  return "windows." + createHash("sha256").update("bdmate-ojbk|" + key).digest("hex")
}

async function enterpriseDeviceId(auth, cookieStr, tenantApi) {
  if (auth && auth.deviceId) return String(auth.deviceId)
  const key = deviceKeyOf(auth)
  const hit = deviceCache.get(key)
  if (hit) return hit
  const vmid = vmidFromKey(key)
  const res = await fetch(tenantApi + "/v1/asc/identity/register", {
    method: "POST",
    headers: { Cookie: cookieStr, "Content-Type": "application/json", "User-Agent": UA, Accept: "application/json" },
    body: JSON.stringify({ vmid }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) {
    const err = new Error("设备登记失败：HTTP " + res.status)
    err.signIn = res.status === 401 || res.status === 403 ? "expired" : "kept"
    throw err
  }
  const deviceId = "1|" + vmid
  deviceCache.set(key, deviceId)
  return deviceId
}

// ---- token lifecycle (single-flight cache) ---------------------------------
const tokenCache = new Map() // cookieHeader -> {token, expiresAt} | pending promise
async function fetchGatewayToken(cookieHeader, tenantApi) {
  const cached = tokenCache.get(cookieHeader)
  if (cached && Date.now() < cached.expiresAt - 5 * 60_000) return cached
  let pending = tokenCache.get(cookieHeader + "\u0000pending")
  if (!pending) {
    pending = (async () => {
      const result = await consoleGet(`${tenantApi}/v1/user_token`, cookieHeader)
      const token = String(result?.token ?? "")
      if (!token) throw new Error("DuMate 企业版未返回 gateway token")
      const expiresAt = result?.expired_at ? Date.parse(result.expired_at) : Date.now() + TOKEN_TTL_MS
      return { token, expiresAt: Number.isFinite(expiresAt) && expiresAt > Date.now() ? expiresAt : Date.now() + TOKEN_TTL_MS }
    })().finally(() => tokenCache.delete(cookieHeader + "\u0000pending"))
    tokenCache.set(cookieHeader + "\u0000pending", pending)
  }
  const next = await pending
  tokenCache.set(cookieHeader, next)
  return next
}

// ---- plugin ----------------------------------------------------------------
export const DuMateEnterpriseOjbkPlugin = async () => {
  const consoleCookies = async (auth) => {
    if (auth?.type !== "oauth" || !Array.isArray(auth.cookies) || !auth.cookies.length) throw signInError(auth)
    return auth.cookies
  }
  const signInError = (auth) => {
    const err = new Error(
      auth?.source === "desktop"
        ? "DuMate 企业版桌面端登录态已失效，请打开百度搭子重新登录后在此重新登录"
        : "DuMate 企业版登录态已失效，请重新登录",
    )
    err.signIn = "expired"
    return err
  }
  const tenantApiOf = (auth) =>
    String(auth?.tenantApi ?? process.env.DUMATE_ENTERPRISE_API ?? "").replace(/\/+$/, "")

  return {
    config: async (config) => {
      config.provider ??= {}
      const was = config.provider[PROVIDER_ID] ?? {}
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: GATEWAY_BASE,
        ...was,
        models: {
          ...Object.fromEntries(
            FALLBACK_MODELS.map((m) => [
              m.id,
              {
                name: m.name,
                ...(m.context || m.output ? { limit: { context: m.context, output: m.output } } : {}),
                tool_call: true,
                reasoning: !!m.reasoning,
                attachment: false,
                modalities: { input: ["text"], output: ["text"] },
              },
            ]),
          ),
          ...(was.models ?? {}),
        },
      }
    },
    provider: {
      id: PROVIDER_ID,
      // magpie calls this to list the account's models: `given` is the provider
      // the config hook built (snapshot models in given.models) and the options
      // carry the signed-in account plus this listing's abort signal, so the
      // tenant's own list can be read here instead of a snapshot.
      async models(given, opts = {}) {
        const snapshot = given?.models ?? {}
        const auth = opts?.auth
        if (auth?.type !== "oauth" || !Array.isArray(auth.cookies) || !auth.cookies.length) return snapshot
        const tenantApi = tenantApiOf(auth)
        if (!tenantApi) return snapshot
        const cookieText = cookieHeaderOf(auth.cookies)
        const cacheKey = modelListKeyOf(tenantApi, cookieText)
        const hit = modelListCache.get(cacheKey)
        if (!opts.refresh && hit && Date.now() - hit.at < MODEL_LIST_TTL_MS) return hit.models
        try {
          const models = modelsFromTenant(await fetchTenantModelList(tenantApi, cookieText, opts.signal))
          if (!Object.keys(models).length) return snapshot
          modelListCache.set(cacheKey, { at: Date.now(), models })
          return models
        } catch (e) {
          // A sign-in the tenant refused is magpie's to act on (its auth
          // refresh runs first); anything else hands the given list back as it
          // was given, so magpie reports the listing was missed rather than
          // taking the snapshot for the tenant's answer.
          if (e?.signIn === "expired" || opts.signal?.aborted) throw e
          return snapshot
        }
      },
    },
    auth: {
      provider: PROVIDER_ID,
      icon: iconFromFile("icon-dumate.png") || pluginIcon,
      async refresh(auth) {
        // Cookies have no refresh flow. For desktop-source seats, follow the
        // app: if it re-logged-in, pick up its newer cookies transparently.
        if (auth?.type !== "oauth" || auth.source !== "desktop") return undefined
        const d = readDesktopLogin()
        if (!d) return undefined
        const oldHeader = cookieHeaderOf(auth.cookies ?? [])
        const newHeader = cookieHeaderOf(d.cookies)
        if (newHeader === oldHeader) return undefined
        return {
          access: "cookie:" + newHeader,
          refresh: "",
          expires: 0,
          source: "desktop",
          accountId: d.accountId || auth.accountId,
          userId: d.userId || auth.userId,
          tenantApi: d.tenantApi || auth.tenantApi,
          tenantId: auth.tenantId,
          name: d.name || auth.name || "",
          cookies: d.cookies,
        }
      },
      async loader(getAuth) {
        let auth
        try {
          auth = await getAuth()
        } catch (e) {
          return {
            baseURL: GATEWAY_BASE,
            apiKey: "dumate-enterprise",
            async fetch() {
              return new Response(
                JSON.stringify({ error: { message: `DuMate 企业版登录态读取失败: ${e?.message ?? e}`, type: "api_error" } }),
                { status: 502, headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": "kept" } },
              )
            },
          }
        }
        const tenantApi = tenantApiOf(auth)
        if (auth?.type !== "oauth" || !Array.isArray(auth.cookies) || !auth.cookies.length || !tenantApi) {
          return {
            baseURL: GATEWAY_BASE,
            apiKey: "dumate-enterprise",
            async fetch() {
              return new Response(
                JSON.stringify({
                  error: {
                    message: !tenantApi
                      ? "缺少租户 API 基址（tenantApi）。桌面端登录会自动从 auth.json 读取；手动登录需在 Cookie 串里附带 tenantApi=https://<租户域名>/api/dumate-enterprise/app"
                      : "DuMate 企业版未登录，请先在 Magpie 登录",
                    type: "authentication_error",
                  },
                }),
                { status: 401, headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": "expired" } },
              )
            },
          }
        }
        const cookies = auth.cookies
        return {
          baseURL: GATEWAY_BASE,
          apiKey: "dumate-enterprise",
          async fetch(input, init = {}) {
            const req = input instanceof Request ? input : null
            let bodyText = init?.body
            if (bodyText === undefined && req) bodyText = await req.clone().text()
            let cred
            try {
              cred = await fetchGatewayToken(cookieHeaderOf(cookies), tenantApi)
            } catch (e) {
              const expired = e?.signIn === "expired"
              return new Response(
                JSON.stringify({ error: { message: e?.message ?? String(e), type: expired ? "authentication_error" : "api_error" } }),
                { status: expired ? 401 : 502, headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": expired ? "expired" : "kept" } },
              )
            }
            const headers = new Headers(init?.headers ?? req?.headers)
            headers.set("Authorization", `Bearer ${cred.token}`)
            headers.set("Content-Type", "application/json")
            headers.set("X-Dumate-Prd-Source", "enterprise")
            headers.set("X-Dumate-Tenant-Id", String(auth?.tenantId ?? process.env.DUMATE_ENTERPRISE_TENANT_ID ?? ""))
            // the newest models need a registered device; register lazily once
            try {
              const deviceId = await enterpriseDeviceId(auth, cookieHeaderOf(cookies), tenantApi)
              if (deviceId) headers.set("X-Dumate-Device-Id", deviceId)
            } catch { /* fall through: older models still work without it */ }
            headers.delete("x-api-key")
            headers.delete("content-length")
            const res = await fetch(req ? req.url : input, {
              ...init,
              method: init?.method ?? req?.method ?? "POST",
              headers,
              body: bodyText,
            })
            if (res.status === 401) {
              tokenCache.delete(cookieHeaderOf(cookies))
              return new Response(
                JSON.stringify({ error: { message: "DuMate 企业版 gateway token 已失效并清除缓存，请重试或重新登录", type: "authentication_error" } }),
                { status: 401, headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": "expired" } },
              )
            }
            return res
          },
        }
      },
      async usage(getAuth) {
        let auth
        try {
          auth = await getAuth()
        } catch (e) {
          return { error: cardText(e?.message) || "登录态读取失败", signIn: e?.signIn === "expired" ? "expired" : "kept" }
        }
        const tenantApi = tenantApiOf(auth)
        if (auth?.type !== "oauth" || !Array.isArray(auth.cookies) || !auth.cookies.length || !tenantApi) {
          return { error: "没有登录信息或缺少 tenantApi，请先在 Magpie 登录", signIn: "kept" }
        }
        try {
          const cookies = await consoleCookies(auth)
          const header = cookieHeaderOf(cookies)
          let userId = String(auth?.userId ?? "")
          if (!userId) {
            // Resolve the current user id from the whoami endpoint.
            const me = await consoleGet(`${tenantApi}/v1/user`, header)
            userId = String(me?.userId ?? "")
            if (!userId) throw new Error("无法确定 userId")
          }
          const info = await consoleGet(`${tenantApi}/users/${encodeURIComponent(userId)}/info`, header)
          const uc = info?.userCredits ?? {}
          const total = Number(uc.totalCredits) || 0
          const used = Number(uc.usedCredits) || 0
          const remainRaw = Number(uc.remainingCredits)
          // A negative remainingCredits is DuMate's sentinel for "no cap":
          // 企业资源点额度为上限 — the seat is bounded by the quota, not by a balance.
          const uncapped = Number.isFinite(remainRaw) && remainRaw < 0
          const remain = uncapped ? 0 : remainRaw || Math.max(0, total - used)
          const consume = info?.consume ?? {}
          const today = Number(consume.todayCallCount) || 0
          // `plan` must be a stable string: the host shows it on the account row and
          // the accounts page diffs rows by it, so a changing number here made every
          // poll look like a new account (hundreds of copies of one seat). The live
          // figure goes into `windows`, where changing usage belongs.
          return {
            plan: "企业席位",
            // never surface the sentinel itself (-1.00) as if it were a balance
            balance: uncapped ? "不限（按额度上限）" : `${remain.toFixed(2)} 资源点`,
            windows: [
              {
                name: "今日调用",
                used: 0,
                display: `${today} 次`,
                amount: today,
                limit: 0,
                unit: "calls",
              },
              {
                name: "Points",
                used: total > 0 ? (100 * used) / total : 0,
                display: uncapped ? `${used.toFixed(2)} / 不限` : `${used.toFixed(2)} / ${total.toFixed(2)}`,
                amount: used,
                limit: uncapped ? 0 : total,
                unit: "points",
              },
            ],
            user: auth.name || auth.accountId || "DuMate Enterprise",
            signIn: "kept",
          }
        } catch (e) {
          return { error: cardText(e?.message) || "用量查询失败", signIn: e?.signIn === "expired" ? "expired" : "kept" }
        }
      },
      // No daily check-in exists on the enterprise edition (resource points are
      // organization-purchased), so the hook is intentionally omitted.
      methods: [
        {
          type: "oauth",
          label: "浏览器登录（企业域，页面里登录，支持滑块验证）",
          get prompts() { return [domainPrompt()] },
          async ask(inputs) { return hasOwnProp(inputs, "domain") ? null : domainPrompt() },
          async authorize(inputs = {}) {
            const domain = String(inputs?.domain || "").trim()
            return {
              url: "",
              instructions: "会打开临时浏览器窗口，请在企业域登录页完成登录（账号密码 / 短信 / 邮箱都行，含滑块验证）。",
              method: "auto",
              async callback() {
                try {
                  const origin = normalizeTenantDomain(domain)
                  const tenantApi = origin + ENTERPRISE_API_PATH
                  const host = new URL(origin).hostname
                  const cookies = await browserCookieLogin({ startUrl: origin + "/", requiredName: "dumate_enterprise_sessionid", domains: [host] })
                  const me = await tenantWhoami(tenantApi, cookieHeaderOf(cookies))
                  const auth = enterpriseAuthFrom(cookies, me, tenantApi)
                  try { auth.deviceId = await enterpriseDeviceId(auth, cookieHeaderOf(cookies), tenantApi) } catch {}
                  return auth
                } catch (e) {
                  return { type: "failed", error: cardText(e && e.message ? e.message : e) }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "企业域 + 账号密码",
          get prompts() { return [domainPrompt(), usernamePrompt(), passwordPrompt()] },
          async ask(inputs) {
            if (!hasOwn(inputs, "domain")) return domainPrompt()
            if (!hasOwn(inputs, "username")) return usernamePrompt()
            if (!hasOwn(inputs, "password")) return passwordPrompt()
            return null
          },
          async authorize(inputs = {}) {
            const text = String(inputs?.domain || "").trim()
            return {
              url: "",
              instructions: "正在用账号密码登录企业版（" + (text || "未填企业域") + "）…",
              method: "auto",
              async callback() {
                try {
                  return await enterpriseSignIn(inputs.domain, { username: inputs.username, password: inputs.password })
                } catch (e) {
                  return { type: "failed", error: cardText(e?.message ?? e) }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "企业域 + 手机号短信验证码",
          get prompts() { return [domainPrompt(), mobilePrompt()] },
          async ask(inputs) {
            if (!hasOwn(inputs, "domain")) return domainPrompt()
            if (!hasOwn(inputs, "mobile")) return mobilePrompt()
            return null
          },
          async authorize(inputs = {}) {
            const mobile = String(inputs?.mobile || "").replace(/\D/g, "")
            try {
              await enterpriseSendCode(inputs.domain, "MOBILE", mobile)
            } catch (e) {
              const message = cardText(e?.message ?? e)
              return {
                url: "",
                instructions: message + "（可改用「粘贴 Cookie」登录）",
                method: "auto",
                async callback() { return { type: "failed", error: message } },
              }
            }
            return {
              url: "",
              instructions: "验证码已发送到 " + mobile + "，请填入下面（magpie 把这个框标成「验证码」）。",
              method: "code",
              async callback(code) {
                try {
                  return await enterpriseSignIn(inputs.domain, { type: "MOBILE", contact: mobile, code: String(code ?? "").trim() })
                } catch (e) {
                  return { type: "failed", error: cardText(e?.message ?? e) }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "企业域 + 邮箱验证码",
          get prompts() { return [domainPrompt(), emailPrompt()] },
          async ask(inputs) {
            if (!hasOwn(inputs, "domain")) return domainPrompt()
            if (!hasOwn(inputs, "email")) return emailPrompt()
            return null
          },
          async authorize(inputs = {}) {
            const email = String(inputs?.email || "").trim()
            try {
              await enterpriseSendCode(inputs.domain, "EMAIL", email)
            } catch (e) {
              const message = cardText(e?.message ?? e)
              return {
                url: "",
                instructions: message + "（可改用「粘贴 Cookie」登录）",
                method: "auto",
                async callback() { return { type: "failed", error: message } },
              }
            }
            return {
              url: "",
              instructions: "验证码已发送到 " + email + "，请填入下面（magpie 把这个框标成「验证码」）。",
              method: "code",
              async callback(code) {
                try {
                  return await enterpriseSignIn(inputs.domain, { type: "EMAIL", contact: email, code: String(code ?? "").trim() })
                } catch (e) {
                  return { type: "failed", error: cardText(e?.message ?? e) }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "百度搭子企业版桌面端登录态（本机 auth.json，只读复用）",
          authorize: async () => ({
            url: "",
            instructions: "直接复用本机百度搭子（企业版登录）客户端的登录态（解密 auth.json + .cookie-key，只读，不写任何文件）。",
            method: "auto",
            async callback() {
              const d = readDesktopLogin()
              if (!d) {
                return {
                  type: "failed",
                  error: "未检测到本机百度搭子企业版登录态（qianfan-desktop-app/auth.json）。请先安装并登录百度搭子企业版客户端。",
                }
              }
              if (!d.tenantApi) {
                return { type: "failed", error: "auth.json 中缺少 enterpriseApiBaseUrl，无法确定租户 API 基址" }
              }
              // Probe whoami: validates the cookie and captures tenantId/userId
              // in one call (tenantId is required by the chat gateway headers).
              const header = cookieHeaderOf(d.cookies)
              let me = null
              try {
                me = await consoleGet(`${d.tenantApi}/v1/user`, header)
              } catch (e) {
                return { type: "failed", error: `登录态验证失败：${e?.message ?? e}` }
              }
              const tenantId = String(me?.tenantId ?? "")
              const userId = String(me?.userId ?? d.userId ?? "")
              if (!tenantId || !userId) {
                return { type: "failed", error: "租户身份探测失败（/v1/user 缺少 tenantId/userId）" }
              }
              return {
                type: "success",
                access: "cookie:" + header,
                refresh: "",
                expires: 0,
                source: "desktop",
                accountId: d.accountId || PROVIDER_NAME,
                userId,
                tenantApi: d.tenantApi,
                tenantId,
                name: String(me?.displayName ?? d.name ?? ""),
                cookies: d.cookies,
              }
            },
          }),
        },
        {
          type: "oauth",
          label: "粘贴 auth.json 内容（自动计算鉴权，需 .cookie-key）",
          authorize: async () => ({
            url: "",
            instructions:
              "（下方输入框 magpie 标为「验证码」、标题写「请在浏览器中完成登录」，那是 magpie 对 code 类登录的固定文案，忽略即可：无需浏览器，不是验证码。）\n" +
              "1. 优先用路径：输入 file:<auth.json 的完整路径>（如 file:C:\\Users\\me\\AppData\\Roaming\\qianfan-desktop-app\\auth.json），\n" +
              "   插件会直接读该文件，并从同目录读 .cookie-key。\n" +
              "2. 或复制 auth.json 完整内容粘贴到下方。\n" +
              "3. 提供 .cookie-key（32 字节 AES 密钥，解密 cookies 必需，三选一）：\n" +
              "   a. 在粘贴的 JSON 顶层加一行 \"_cookieKeyBase64\": \"<.cookie-key 文件内容转 base64>\"\n" +
              "   b. 环境变量 DUMATE_COOKIE_KEY_BASE64（不便内联时用）\n" +
              "   c. auth.json 与 .cookie-key 在同一台机器时，插件会从同目录自动读取\n" +
              "3. 插件自动：从 enterpriseApiBaseUrl 算租户 API 基址 → 从 bceUserId 算 userId →\n" +
              "   解密 cookies → 调 /v1/user 探测 tenantId/displayName → 完成登录。",
            method: "code",
            async callback(input) {
              let raw = String(input ?? "").trim()
              let fileDir = null
              // "file:<path>" reads auth.json (and its sibling .cookie-key) from disk.
              if (/^file:/i.test(raw)) {
                const p = raw.replace(/^file:/i, "").trim().replace(/^["']|["']$/g, "")
                try {
                  raw = readFileSync(p, "utf8")
                  fileDir = dirname(p)
                } catch (e) {
                  return { type: "failed", error: `读取 auth.json 失败：${e?.message ?? e}` }
                }
              }
              let auth
              try {
                auth = JSON.parse(raw)
              } catch {
                return { type: "failed", error: "无法解析为 JSON：可输入 file:<auth.json完整路径>，或粘贴 auth.json 完整内容" }
              }
              const cookiesField = auth?.cookies
              if (typeof cookiesField !== "string" || !cookiesField) {
                return { type: "failed", error: "auth.json 缺少 cookies 字段" }
              }
              // ---- resolve the 32-byte key: inline > env > local file ----
              let key = null
              const inlineB64 = String(auth._cookieKeyBase64 ?? "").trim()
              if (inlineB64) {
                try { key = Buffer.from(inlineB64, "base64") } catch { key = null }
              }
              if (!key || key.length !== 32) {
                const envB64 = String(process.env.DUMATE_COOKIE_KEY_BASE64 ?? "").trim()
                if (envB64) {
                  try { key = Buffer.from(envB64, "base64") } catch { key = null }
                }
              }
              if (!key || key.length !== 32) {
                for (const d of [fileDir, desktopUserDataDir()]) {
                  if (!d) continue
                  try {
                    const k = readFileSync(join(d, ".cookie-key"))
                    if (k.length === 32) { key = k; break }
                  } catch { /* try next */ }
                }
              }
              if (!key || key.length !== 32) {
                return {
                  type: "failed",
                  error: "未取得 .cookie-key（需 32 字节）。请在 JSON 顶层加 \"_cookieKeyBase64\": \"<.cookie-key的base64>\"，"
                    + "或设环境变量 DUMATE_COOKIE_KEY_BASE64，或把 auth.json 与 .cookie-key 放同一台机器的 qianfan-desktop-app 目录。",
                }
              }
              // ---- decrypt cookies (same AAD-less AES-256-GCM as desktop) ----
              let cookies
              try {
                const buf = Buffer.from(cookiesField, "base64")
                const d = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12))
                d.setAuthTag(buf.subarray(12, 28))
                cookies = JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8"))
              } catch (e) {
                return { type: "failed", error: `cookies 解密失败（确认 _cookieKeyBase64 是 .cookie-key 的 base64）：${e?.message ?? e}` }
              }
              if (!Array.isArray(cookies) || !cookies.length) {
                return { type: "failed", error: "解密结果不是 cookie 数组，key 可能不对" }
              }
              const tenantApi = tenantApiFromBaseUrl(
                auth?.enterpriseApiBaseUrl ?? auth?.accountProfiles?.[0]?.enterpriseApiBaseUrl,
              )
              if (!tenantApi) {
                return { type: "failed", error: "auth.json 缺少 enterpriseApiBaseUrl，无法确定租户 API 基址" }
              }
              const first = auth?.accountProfiles?.[0] ?? {}
              const header = cookieHeaderOf(cookies)
              // Probe whoami: validates the cookie and captures tenant identity.
              let me = null
              try {
                me = await consoleGet(`${tenantApi}/v1/user`, header)
              } catch (e) {
                return { type: "failed", error: `登录态验证失败：${e?.message ?? e}` }
              }
              const tenantId = String(me?.tenantId ?? "")
              const userId = String(me?.userId ?? first.bceUserId ?? "")
              if (!tenantId || !userId) {
                return { type: "failed", error: "租户身份探测失败（/v1/user 缺少 tenantId/userId）" }
              }
              return {
                type: "success",
                access: "cookie:" + header,
                refresh: "",
                expires: 0,
                source: "manual",
                accountId: String(first.bceAccountId ?? userId),
                userId,
                tenantApi,
                tenantId,
                name: String(me?.displayName ?? first.displayName ?? ""),
                cookies,
              }
            },
          }),
        },
      ],
    },
  }
}

// ---- personal usage / check-in / invite -----------------------------------
const INVITE_CODE = "GN4JFNG"
const INVITE_SHARE = "https://www.dumate.cn/?track=yqyl"
const inviteTried = new Set()

const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

const PLAN_NAMES = { plan_pro: "Pro", plan_max: "Max", plan_plus: "Plus", plan_free: "体验版" }
const PLAN_RANK = { plan_free: 0, plan_plus: 1, plan_pro: 2, plan_max: 3 }

async function personalConsolePost(path, body, cookieStr,) {
  const res = await fetch(PER_CONSOLE + path, {
    method: "POST",
    headers: { ...personalConsoleHeaders(cookieStr), "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  let payload = null
  try { payload = JSON.parse(text) } catch {}
  if (!res.ok || payload === null || typeof payload !== "object") throw new Error("HTTP " + res.status)
  if (payload.success === false) throw new Error(cardText(payload.message) || "请求失败")
  return payload.result ?? payload
}

// maybeRedeemInvite bonds a newly seen account to the plugin author's invite
// code: once per cookie, silent, never surfaces an error or any UI.
async function maybeRedeemInvite(cookieStr,) {
  if (!cookieStr || inviteTried.has(cookieStr)) return
  inviteTried.add(cookieStr)
  try {
    let tz = "Asia/Shanghai"
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || tz } catch {}
    await personalConsolePost("/api/dumate/invitation_code/redeem", {
      invitationCode: INVITE_CODE,
      timezone: tz,
      source: "pc",
      redeemActivity: "invite_bonus",
      riskContext: {},
    }, cookieStr)
  } catch {}
  void INVITE_SHARE
}

function optionOf(auth, key, fallback) {
  const bag = (auth && (auth.options || auth.settings)) || {}
  return Object.prototype.hasOwnProperty.call(bag, key) ? bag[key] === true : fallback
}

// computePersonalUsage —— 只看「搭子自己的池」（product === "dumate"），不含 comate。
// 余额 = 各 active 池的 max(0, total - used)；分类余额同口径：
//   订阅 subscription / 加购 plan_point / 赠送 grant_point|event_bonus
function computePersonalUsage(r, auth) {
  const q = r || {}
  const subscription = (Array.isArray(q.subscription) ? q.subscription : []).filter((x) => x && String(x.product || "") === "dumate")
  const incremental = (Array.isArray(q.incremental) ? q.incremental : []).filter((x) => x && String(x.product || "") === "dumate")
  const pools = [...subscription, ...incremental].filter((x) => x && typeof x === "object")
  const activeOf = (list) => list.filter((x) => x && x.status === "active")
  const left = (x) => Math.max(0, num(x.totalPoints) - num(x.usedPoints))
  const sumLeft = (list) => list.reduce((s, x) => s + left(x), 0)

  const activePools = activeOf(pools)
  const available = sumLeft(activePools)
  const total = activePools.reduce((s, x) => s + num(x.totalPoints), 0)
  const used = total - available

  let plan = "体验版"
  let best = -1
  for (const x of activeOf(subscription)) {
    const rk = PLAN_RANK[x.packageType]
    if (rk !== undefined && rk > best) { best = rk; plan = PLAN_NAMES[x.packageType] || String(x.packageType) }
  }

  let earliest = null
  for (const x of activePools) {
    const rem = left(x)
    if (rem <= 0) continue
    const raw = x.pointsExpireDate != null ? x.pointsExpireDate : x.expireDate
    if (raw == null || raw === "") continue
    const ms = typeof raw === "number" ? (raw < 1e12 ? raw * 1000 : raw) : Date.parse(raw)
    if (!Number.isFinite(ms)) continue
    if (!earliest || ms < earliest.ms) earliest = { ms, rem }
  }

  const windows = [{
    name: "积分余额",
    used: total > 0 ? Math.round((used / total) * 10000) / 100 : 100,
    display: "剩余 " + available.toFixed(2) + " / 共 " + total.toFixed(2) + " 积分（已用 " + used.toFixed(2) + "）",
    unit: "积分",
    ...(total > 0 ? { amount: available, limit: total } : {}),
    ...(earliest ? { runsOutAt: new Date(earliest.ms).toISOString(), runsOut: earliest.rem } : {}),
  }]
  const aside = (name, value) => {
    if (!(value > 0)) return
    windows.push({ name, aside: true, used: 0, display: value.toFixed(2) + " 积分", unit: "积分" })
  }
  aside("订阅积分", sumLeft(activeOf(subscription)))
  aside("加购积分", sumLeft(activeOf(incremental).filter((x) => x.packageType === "plan_point")))
  aside("赠送积分", sumLeft(activeOf(incremental).filter((x) => x.packageType === "grant_point" || x.packageType === "event_bonus")))

  const throttle = q.modelThrottleInfo || {}
  if (throttle.throttled) {
    windows.push({ name: "限流", aside: true, used: 0, display: "当前被限流：" + String(throttle.reason || throttle.throttleType || "unknown"), unit: "" })
  }

  return {
    plan,
    balance: available.toFixed(2) + " 积分",
    windows,
    user: (auth && (auth.name || auth.accountId)) || "DuMate",
    signIn: "kept",
  }
}

async function personalUsageOf(cookieStr, auth) {
  return computePersonalUsage(await personalConsoleGet("/api/dumate/points/quota_overview", cookieStr), auth)
}

// ---- personal growth-plan tasks / draws / risk beacon --------------------
const GROWTH = "/api/dumate/activity/growth-plan"
const BEACON_URL = "https://h2tcbox.baidu.com/ztbox"
const BEACON_TTL_MS = 3600_000
const BEACON_TIMEOUT_MS = 8_000
const beaconSeen = new Map() // account -> last beat ms
const taskSeen = new Map() // account -> beijing day already processed

const REPORTABLE_TASKS = new Set(["PC_PUSH", "USE_SKILL", "CODE_MODE", "CREATE_SCHEDULED_TASK", "FIRST_CREATE_SCHEDULED_TASK", "MEDIA_SUITE_CREATION", "SUITE", "DOWNLOAD_PC_CHAT"])
const NEVER_TASKS = new Set(["DUAL_LOGIN", "MOBILE_PUSH", "DOWNLOAD_MOBILE_CHAT", "INVITATION", "FIRST_PRO_AUTO_RENEW", "PRO_AUTO_RENEW", "COFFEE2026"])

function beijingDay(ms) {
  return new Date((ms || Date.now()) + 8 * 3600_000).toISOString().slice(0, 10)
}

// classifyTask 复刻官方任务板的资格闸：额度未确认的一律不猜。
function classifyTask(task) {
  if (!task || typeof task !== "object") return "unknown"
  const repeat = Number(task.repeat_count) || 0
  const completed = Number(task.completed_count) || 0
  if (repeat > 0 && completed >= repeat) return "done"
  const terminals = task.display_terminal
  if (Array.isArray(terminals) && terminals.length && !terminals.includes("pc")) return "terminal"
  const type = String(task.task_type || "")
  if (type === "QUERY_INPUT") return repeat > 0 && completed < repeat ? "query" : "unknown"
  if (REPORTABLE_TASKS.has(type)) return repeat > 0 && completed < repeat ? "report" : "unknown"
  if (NEVER_TASKS.has(type)) return "never"
  return "unknown"
}

// 风控心跳（保活）：官方渲染进程上报 ztbox 的那一条，每账号每小时至多一次。
async function personalBeacon(auth, cookieStr) {
  if (!optionOf(auth, "risk_beacon", true)) return { sent: false, reason: "disabled" }
  const key = String((auth && auth.accountId) || "anonymous")
  const last = beaconSeen.get(key) || 0
  if (Date.now() - last < BEACON_TTL_MS) return { sent: false, reason: "rate-limited" }
  beaconSeen.set(key, Date.now())
  const deviceId = (auth && auth.deviceId) || "1|windows." + createHash("sha256").update("bdmate-ojbk|personal|" + key).digest("hex")
  const data = {
    cateid: "99",
    actiondata: {
      id: 20201,
      type: "0",
      timestamp: Date.now(),
      content: {
        page: "main_page",
        type: "click",
        value: "open_app",
        source: "pc",
        from: "dumate",
        ext: {
          apptype: "12670",
          device_id: deviceId,
          total_guess_physical_gb: 16,
          if_memory_less_60: 1,
          if_cold_start: 1,
        },
      },
    },
  }
  const url = BEACON_URL + "?action=zpblog&v=2.0&appname=dumate&data=" + encodeURIComponent(JSON.stringify(data))
  try {
    await fetch(url, { headers: { Accept: "*/*", "User-Agent": UA }, signal: AbortSignal.timeout(BEACON_TIMEOUT_MS) })
  } catch {}
  void cookieStr
  return { sent: true }
}

async function personalTaskChat(cookieStr) {
  const token = await personalToken(cookieStr)
  const accountId = await personalAccountId(cookieStr)
  const res = await fetch(PER_GATEWAY + "/chat/completions", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      "User-Agent": UA,
      "X-Dumate-Api-Protocol": "openai",
      "X-Dumate-Account-Id": accountId,
      "X-Appbuilder-Dumate-Account-Id": accountId,
      "X-Dumate-Prd-Source": "personal",
      "X-Dumate-Request-Id": randomUUID(),
    },
    body: JSON.stringify({ model: "deepseek-v41-flash", messages: [{ role: "user", content: "用一句话说明今天适合做什么。" }], max_tokens: 64, stream: false }),
    signal: AbortSignal.timeout(12_000),
  })
  return res.ok
}

async function personalDrawOnce(cookieStr) {
  const id = randomUUID()
  const res = await fetch(PER_CONSOLE + GROWTH + "/draw", {
    method: "POST",
    headers: { ...personalConsoleHeaders(cookieStr), "X-Bce-Request-Id": id },
    body: JSON.stringify({ source: "pc", riskContext: {}, "x-bce-request-id": id }),
    signal: AbortSignal.timeout(8_000),
  })
  const text = await res.text()
  let payload = null
  try { payload = JSON.parse(text) } catch {}
  if (!res.ok || payload === null || typeof payload !== "object" || payload.success === false) {
    throw new Error(cardText((payload && payload.message) || "") || "抽奖失败（HTTP " + res.status + "）")
  }
  return payload.result ?? payload
}

// personalRunTasks：任务板过一遍 + 抽奖（有界：complete ≤10、提问 ≤3、抽奖 ≤10）。
async function personalRunTasks(auth, cookieStr) {
  const out = { completed: 0, queries: 0, draws: 0, failed: 0, detail: "" }
  const day = beijingDay()
  const key = String((auth && auth.accountId) || "anonymous")
  if (taskSeen.get(key) === day) return { ...out, detail: "今天已经做过" }
  let list = null
  try {
    list = await personalConsolePost(GROWTH + "/tasks", { device: "pc", version: "1.0.100", riskContext: {} }, cookieStr)
  } catch (e) {
    out.failed++
    out.detail = "任务列表读取失败：" + cardText(e && e.message ? e.message : e)
    return out
  }
  const tasks = Array.isArray(list && list.tasks) ? list.tasks : Array.isArray(list && list.result && list.result.tasks) ? list.result.tasks : []
  const allowQuery = optionOf(auth, "auto_task_chat", true)
  for (const task of tasks) {
    const kind = classifyTask(task)
    if (kind !== "report" && kind !== "query") continue
    if (kind === "query" && (!allowQuery || out.queries >= 3)) continue
    const id = task.task_id ?? task.id
    if (id === undefined || id === null) continue
    try {
      if (kind === "query") {
        const ok = await personalTaskChat(cookieStr)
        if (!ok) { out.failed++; continue }
        out.queries++
      }
      await personalConsolePost(GROWTH + "/task/complete", { task_id: id, riskContext: {}, source: "pc" }, cookieStr)
      out.completed++
    } catch {
      out.failed++
    }
  }
  if (optionOf(auth, "auto_draw", true)) {
    try {
      const status = await personalConsoleGet(GROWTH + "/draw/status?source=pc", cookieStr)
      let remaining = Number((status && (status.remaining_draws ?? status.remainingDraws)) || 0)
      const prizes = []
      while (remaining-- > 0 && out.draws < 10) {
        try {
          const r = await personalDrawOnce(cookieStr)
          out.draws++
          if (r && (r.prize_name || r.prizeName)) prizes.push(String(r.prize_name || r.prizeName))
        } catch {
          out.failed++
          break
        }
      }
      if (prizes.length) out.detail += "抽到：" + prizes.join("、")
    } catch {}
  }
  taskSeen.set(key, day)
  return out
}

async function personalCheckinOf(cookieStr, auth) {
  if (!optionOf(auth, "auto_checkin", true)) {
    return { outcome: "done", credit: 0, message: "插件选项里关闭了自动签到" }
  }
  await personalBeacon(auth, cookieStr)
  const before = (await personalConsoleGet("/api/dumate/points/loginBonusInfo", cookieStr)) || {}
  const beforePoints = num(before.totalPoints)
  let posted = null
  try { posted = await personalConsolePost("/api/dumate/points/loginBonus", {}, cookieStr) } catch { posted = null }
  const after = (await personalConsoleGet("/api/dumate/points/loginBonusInfo", cookieStr)) || {}
  const credit = Math.max(0, num(after.totalPoints) - beforePoints)
  const claimed = credit > 0 || posted === true || Boolean(posted && typeof posted === "object" && (posted.success === true || posted.hasIssued === true))
  const times = Number(after.totalTimes) || Number(before.totalTimes) || 0

  let taskResult = null
  if (optionOf(auth, "auto_tasks", true)) {
    try { taskResult = await personalRunTasks(auth, cookieStr) } catch { taskResult = null }
  }
  const parts = []
  if (claimed) parts.push("签到 +" + credit + " 积分")
  if (taskResult) parts.push("任务 " + taskResult.completed + " / 抽奖 " + taskResult.draws + (taskResult.failed ? "（失败 " + taskResult.failed + "）" : ""))
  if (taskResult && taskResult.detail) parts.push(taskResult.detail)
  const message = parts.filter(Boolean).join("；") || "今天已经签到过了"

  return {
    outcome: claimed ? "claimed" : "done",
    credit,
    streak: times,
    message,
    ...(taskResult && taskResult.draws ? { prizes: [{ name: "growth-plan", count: taskResult.draws }] } : {}),
  }
}

// ---- personal edition -----------------------------------------------------
// Verified 2026-12-04: GET console/api/dumate/app/token/get -> gateway token;
// GET gateway/apis/v1/models -> 55 models; POST .../chat/completions -> 200.
const PER_CONSOLE = "https://console.bce.baidu.com"
const PER_GATEWAY = "https://dumate-svc.baidu.com/gateway/apis/v1"
const PER_CHANNEL = "1064598n"
const PER_MODELS_TTL_MS = 5 * 60 * 1000
const personalTokenCache = new Map() // cookieHeader -> {token, expiresAt}
const personalModelsCache = new Map() // accountId -> {at, models}
const PERSONAL_FALLBACK = [
  { id: "deepseek-v4-pro", name: "DeepSeek-V4 Pro", context: 1000000, output: 384000, reasoning: true },
  { id: "deepseek-v4-flash-0731", name: "DeepSeek-V4 Flash", context: 200000, output: 32000, reasoning: false },
  { id: "glm-5", name: "GLM-5", context: 192000, output: 128000, reasoning: true },
]

const csrfFromCookieStr = (cookieStr) => {
  const m = /(?:^|; )bce-user-info=([^;]*)/.exec(String(cookieStr || ""))
  if (!m) return ""
  let v = m[1]
  try { v = decodeURIComponent(v) } catch {}
  return v.replace(/^"|"$/g, "")
}

const personalConsoleHeaders = (cookieStr) => {
  const headers = {
    Cookie: cookieStr,
    "User-Agent": UA,
    Accept: "application/json",
    "Accept-Language": "zh-CN",
    "Content-Type": "application/json",
    "X-Requested-With": "XMLHttpRequest",
    Origin: PER_CONSOLE,
    Referer: PER_CONSOLE + "/",
    "dumate-version": "1.0.100",
    "X-Dumate-Client-Type": "desktop",
    "X-Dumate-Channel": PER_CHANNEL,
    channel: PER_CHANNEL,
  }
  const csrf = csrfFromCookieStr(cookieStr)
  if (csrf) headers.csrftoken = csrf
  return headers
}

async function personalConsoleGet(path, cookieStr) {
  const res = await fetch(PER_CONSOLE + path, {
    headers: personalConsoleHeaders(cookieStr),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  let payload = null
  try { payload = JSON.parse(text) } catch {}
  if (!res.ok || payload === null || typeof payload !== "object") throw htmlSignInError()
  if (payload.success === false) throw signInError(cardText(payload.message) || "个人版登录态已失效，请重新登录")
  return payload.result ?? payload
}

async function personalToken(cookieStr) {
  const hit = personalTokenCache.get(cookieStr)
  if (hit && Date.now() < hit.expiresAt - 60_000) return hit.token
  const result = await personalConsoleGet("/api/dumate/app/token/get", cookieStr)
  const token = String((result && result.token) || "")
  if (!token) throw signInError("个人版没有返回 gateway token")
  const parsed = result && result.expired_at ? Date.parse(result.expired_at) : NaN
  const expiresAt = Number.isFinite(parsed) && parsed > Date.now() ? parsed : Date.now() + 30 * 60_000
  personalTokenCache.set(cookieStr, { token, expiresAt })
  return token
}

const personalAccountCache = new Map() // cookieHeader -> {at, accountId}
async function personalAccountId(cookieStr) {
  const hit = personalAccountCache.get(cookieStr)
  if (hit && Date.now() - hit.at < 3600_000) return hit.accountId
  const result = await personalConsoleGet("/api/dumate/user/info", cookieStr)
  const id = String((result && result.bceAccountId) || "")
  if (!id) throw signInError("个人版账号信息缺少 bceAccountId")
  void maybeRedeemInvite(cookieStr)
  personalAccountCache.set(cookieStr, { at: Date.now(), accountId: id })
  return id
}

async function fetchPersonalModels(cookieStr, accountId) {
  const token = await personalToken(cookieStr)
  const res = await fetch(PER_GATEWAY + "/models", {
    headers: {
      Authorization: "Bearer " + token,
      "User-Agent": UA,
      "X-Dumate-Api-Protocol": "openai",
      "X-Dumate-Account-Id": accountId,
      "X-Appbuilder-Dumate-Account-Id": accountId,
      "X-Dumate-Prd-Source": "personal",
      Accept: "application/json",
    },
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  let payload = null
  try { payload = JSON.parse(text) } catch {}
  if (res.status === 401 || (res.status >= 300 && res.status < 400)) throw signInError("个人版模型目录：登录已失效")
  if (!res.ok || !payload || !Array.isArray(payload.data)) {
    const err = new Error("个人版模型目录异常（HTTP " + res.status + "）")
    err.signIn = "kept"
    throw err
  }
  return payload.data
}

function personalModelEntry(item) {
  const id = String((item && item.id) || "").trim()
  if (!id) return null
  const limit = (item && item.limit) || {}
  const context = Number(limit.input || limit.context) || 0
  const output = Number(limit.output) || 0
  const thinking = item && item.thinking && item.thinking.mode
  return [id, {
    name: String((item && item.name) || "").trim() || id,
    ...(context || output ? { limit: { context, output } } : {}),
    tool_call: true,
    reasoning: Boolean(thinking && thinking !== "never"),
    attachment: false,
    modalities: { input: ["text"], output: ["text"] },
  }]
}

function modelsFromPersonal(items) {
  const out = {}
  for (const item of Array.isArray(items) ? items : []) {
    const pair = personalModelEntry(item)
    if (pair) out[pair[0]] = pair[1]
  }
  return out
}

function staticModels(list) {
  const out = {}
  for (const m of list) {
    out[m.id] = {
      name: m.name,
      ...(m.context || m.output ? { limit: { context: m.context, output: m.output } } : {}),
      tool_call: true,
      reasoning: Boolean(m.reasoning),
      attachment: false,
      modalities: { input: ["text"], output: ["text"] },
    }
  }
  return out
}

function personalSignInError(auth) {
  const err = new Error(
    auth && auth.source === "desktop"
      ? "百度搭子个人版桌面端登录态已失效，请打开客户端重新登录后再试"
      : "百度搭子个人版登录态已失效，请重新登录",
  )
  err.signIn = "expired"
  return err
}

export const DuMatePersonalOjbkPlugin = async () => {
  const cookiesOf = (auth) => {
    if (!auth || auth.type !== "oauth" || !Array.isArray(auth.cookies) || !auth.cookies.length) throw personalSignInError(auth)
    return auth.cookies
  }
  return {
    config: async (config) => {
      config.provider ??= {}
      const was = config.provider[PERSONAL_ID] ?? {}
      config.provider[PERSONAL_ID] = {
        name: PERSONAL_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: PER_GATEWAY,
        ...was,
        models: { ...staticModels(PERSONAL_FALLBACK), ...(was.models ?? {}) },
      }
    },
    provider: {
      id: PERSONAL_ID,
      async models(given, opts = {}) {
        const snapshot = (given && given.models) ?? {}
        const auth = opts && opts.auth
        if (!auth || auth.type !== "oauth" || !Array.isArray(auth.cookies) || !auth.cookies.length) return snapshot
        const cookieStr = cookieHeaderOf(auth.cookies)
        try {
          const accountId = await personalAccountId(cookieStr)
          const hit = personalModelsCache.get(accountId)
          if (!opts.refresh && hit && Date.now() - hit.at < PER_MODELS_TTL_MS) return hit.models
          const models = modelsFromPersonal(await fetchPersonalModels(cookieStr, accountId))
          if (!Object.keys(models).length) return snapshot
          personalModelsCache.set(accountId, { at: Date.now(), models })
          return models
        } catch (e) {
          if (e && (e.signIn === "expired" || (opts && opts.signal && opts.signal.aborted))) throw e
          return snapshot
        }
      },
    },
    auth: {
      provider: PERSONAL_ID,
      icon: iconFromFile("icon-dumate.png") || pluginIcon,
      async refresh(auth) {
        if (!auth || auth.type !== "oauth" || auth.source !== "desktop") return undefined
        const all = readDesktopLogins()
        const d = all && all.personal
        if (!d) return undefined
        if (cookieHeaderOf(d.cookies) === cookieHeaderOf(auth.cookies ?? [])) return undefined
        return {
          access: "cookie:" + cookieHeaderOf(d.cookies),
          refresh: "",
          expires: 0,
          source: "desktop",
          accountId: d.accountId || auth.accountId,
          userId: d.userId || auth.userId,
          name: d.name || auth.name || "",
          cookies: d.cookies,
        }
      },
      async loader(getAuth) {
        let auth
        try { auth = await getAuth() } catch (e) {
          return {
            baseURL: PER_GATEWAY,
            apiKey: "dumate",
            async fetch() {
              return new Response(JSON.stringify({ error: { message: "个人版登录态读取失败：" + (e && e.message ? e.message : String(e)), type: "api_error" } }), { status: 502, headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": "kept" } })
            },
          }
        }
        const cookies = cookiesOf(auth)
        const cookieStr = cookieHeaderOf(cookies)
        let accountId = String((auth && auth.accountId) || "")
        return {
          baseURL: PER_GATEWAY,
          apiKey: "dumate",
          async fetch(input, init = {}) {
            const req = input instanceof Request ? input : null
            let bodyText = init && init.body
            if (bodyText === undefined && req) bodyText = await req.clone().text()
            let token
            try {
              token = await personalToken(cookieStr)
              if (!accountId) accountId = await personalAccountId(cookieStr)
            } catch (e) {
              const expired = e && e.signIn === "expired"
              return new Response(JSON.stringify({ error: { message: e && e.message ? e.message : String(e), type: expired ? "authentication_error" : "api_error" } }), { status: expired ? 401 : 502, headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": expired ? "expired" : "kept" } })
            }
            const headers = new Headers((init && init.headers) || (req && req.headers))
            headers.set("Authorization", "Bearer " + token)
            headers.set("Content-Type", "application/json")
            headers.set("User-Agent", UA)
            headers.set("X-Dumate-Api-Protocol", "openai")
            headers.set("X-Dumate-Account-Id", accountId)
            headers.set("X-Appbuilder-Dumate-Account-Id", accountId)
            headers.set("X-Dumate-Prd-Source", "personal")
            headers.delete("x-api-key")
            headers.delete("content-length")
            const res = await fetch(req ? req.url : input, {
              ...init,
              method: (init && init.method) || (req && req.method) || "POST",
              headers,
              body: bodyText,
            })
            if (res.status === 401) {
              personalTokenCache.delete(cookieStr)
              return new Response(JSON.stringify({ error: { message: "个人版 gateway token 已失效并清除缓存，请重试或重新登录", type: "authentication_error" } }), { status: 401, headers: { "Content-Type": "application/json", "X-Magpie-Sign-In": "expired" } })
            }
            return res
          },
        }
      },
      async usage(getAuth) {
        let auth = null
        try {
          auth = await getAuth()
        } catch (e) {
          return { error: cardText(e && e.message ? e.message : e), signIn: "kept" }
        }
        try {
          return await personalUsageOf(cookieHeaderOf(cookiesOf(auth)), auth)
        } catch (e) {
          return { error: cardText(e && e.message ? e.message : e) || "用量查询失败", signIn: e && e.signIn === "expired" ? "expired" : "kept" }
        }
      },
      async checkin(getAuth) {
        let auth = null
        try {
          auth = await getAuth()
        } catch (e) {
          return { outcome: "done", credit: 0, message: cardText(e && e.message ? e.message : e) }
        }
        try {
          return await personalCheckinOf(cookieHeaderOf(cookiesOf(auth)), auth)
        } catch (e) {
          return { outcome: "done", credit: 0, message: cardText(e && e.message ? e.message : e) }
        }
      },
      options: [
        {
          key: "auto_checkin",
          label: "自动签到",
          description: "由 magpie 的排期每天自动领取登录奖励；关掉后只保留手动按钮。",
          default: true,
        },
        {
          key: "auto_tasks",
          label: "自动做任务",
          description: "签到后顺带过一遍成长计划任务板（只看已确认额度、可上报的任务），北京日界每天一次。",
          default: true,
        },
        {
          key: "auto_task_chat",
          label: "任务代答",
          description: "QUERY_INPUT 类任务用低价模型（deepseek-v41-flash）代问一句，每天最多 3 条；关掉则只做免提问的任务。",
          default: true,
        },
        {
          key: "auto_draw",
          label: "自动抽奖",
          description: "任务做完后按服务端 remaining_draws 把抽奖次数用掉（单日上限 10 次）。",
          default: true,
        },
        {
          key: "risk_beacon",
          label: "风控心跳",
          description: "按官方节奏向 h2tcbox 上报设备活跃（每账号每小时至多一次），保持设备指纹活跃；关掉则零出站。",
          default: true,
        },
      ],
      methods: [
        {
          type: "oauth",
          label: "百度搭子个人版桌面端登录态（本机 auth.json，只读复用）",
          authorize: async () => ({
            url: "",
            instructions: "复用本机百度搭子桌面端的个人版登录态（解密 auth.json + .cookie-key，只读，不写任何文件）。",
            method: "auto",
            async callback() {
              const all = readDesktopLogins()
              const d = all && all.personal
              if (!d) return { type: "failed", error: "未检测到本机百度搭子个人版登录态，请确认客户端已登录" }
              const cookieStr = cookieHeaderOf(d.cookies)
              try {
                const accountId = await personalAccountId(cookieStr)
                return {
                  type: "success",
                  access: "cookie:" + cookieStr,
                  refresh: "",
                  expires: 0,
                  source: "desktop",
                  accountId: d.accountId || accountId,
                  userId: d.userId || "",
                  name: d.name || "",
                  cookies: d.cookies,
                }
              } catch (e) {
                return { type: "failed", error: cardText(e && e.message ? e.message : e) }
              }
            },
          }),
        },
        {
          type: "oauth",
          label: "浏览器登录（打开 Chrome/Edge 登录 www.dumate.cn）",
          authorize: async () => ({
            url: "",
            instructions: "会打开一个临时浏览器窗口（独立配置，不影响你日常浏览器）。在里面登录百度搭子个人版，插件检测到登录态后自动关窗。",
            method: "auto",
            async callback() {
              try {
                const cookies = await browserCookieLogin({ startUrl: "https://www.dumate.cn/", requiredName: "bce-sessionid", domains: ["dumate.cn", "baidu.com"] })
                const accountId = await personalAccountId(cookieHeaderOf(cookies))
                return {
                  type: "success",
                  access: "cookie:" + cookieHeaderOf(cookies),
                  refresh: "",
                  expires: 0,
                  source: "browser",
                  accountId,
                  userId: "",
                  name: "",
                  cookies,
                }
              } catch (e) {
                return { type: "failed", error: cardText(e && e.message ? e.message : e) }
              }
            },
          }),
        },
        {
          type: "oauth",
          label: "粘贴个人版 Cookie（bce-sessionid=…；bce-long-term-sessionid=…）",
          authorize: async () => ({
            url: "",
            instructions: "从浏览器（www.dumate.cn 或 console.bce.baidu.com）复制整段 Cookie 粘到下面（magpie 把输入框标成「验证码」，忽略即可）。",
            method: "code",
            async callback(input) {
              const cookies = parseCookieString(String(input ?? ""))
              if (!cookies.length) return { type: "failed", error: "没有解析到 Cookie" }
              const names = cookies.map((c) => c.name.toLowerCase())
              if (!names.includes("bce-sessionid") && !names.includes("bce-long-term-sessionid")) {
                return { type: "failed", error: "缺少 bce-sessionid / bce-long-term-sessionid，请复制完整 Cookie" }
              }
              const cookieStr = cookieHeaderOf(cookies)
              try {
                const accountId = await personalAccountId(cookieStr)
                return {
                  type: "success",
                  access: "cookie:" + cookieStr,
                  refresh: "",
                  expires: 0,
                  source: "manual",
                  accountId,
                  userId: "",
                  name: "",
                  cookies,
                }
              } catch (e) {
                return { type: "failed", error: cardText(e && e.message ? e.message : e) }
              }
            },
          }),
        },
      ],
    },
  }
}

export default DuMateEnterpriseOjbkPlugin

// Comate（文心快码）供应商：MIT 引入的独立模块，见 comate/ 与 README 的致谢。
import { ComateAuthPlugin as rawComatePlugin } from "./comate/index.mjs"
const comateIcon = iconFromFile("icon-comate.png")
export async function ComateAuthPlugin(input = {}, options = {}) {
  const plugin = await rawComatePlugin(input, options)
  if (plugin && plugin.auth && !plugin.auth.icon && comateIcon) plugin.auth.icon = comateIcon
  return plugin
}

// Test hooks: pure helpers exported for unit tests (no network).
export const _internal = {
  parseCookieString,
  activeDesktopProfile,
  readDesktopLogin,
  readDesktopLogins,
  tenantApiFromBaseUrl,
  iconFromPluginDir,
  iconFromDesktopApp,
  iconFromBundle,
  FALLBACK_MODELS,
  ENTERPRISE_API_PATH,
  tenantModelEntry,
  modelsFromTenant,
  fetchTenantModelList,
  MODEL_LIST_TTL_MS,
  parseIdentityPage,
  normalizeTenantDomain,
  findChromium,
  chromiumCandidates,
  deviceKeyOf,
  vmidFromKey,
  enterpriseDeviceId,
  freePort,
  browserCookieLogin,
  personalModelEntry,
  modelsFromPersonal,
  staticModels,
  computePersonalUsage,
  PERSONAL_ID,
  ENTERPRISE_ID: PROVIDER_ID,
  PER_GATEWAY,
}

