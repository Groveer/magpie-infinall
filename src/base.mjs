// Where an account lives and who it is.
//
// An Infinall account is one durable credential: the refresh_token cookie
// app.infinall.ai sets. There is no per-account path (no account id in
// the URL), so one sign-in is one account and magpie keeps one per
// refresh_token. The API speaks multipart + SSE, not OpenAI, so the
// plugin ships its own translation layer (translate.mjs) and magpie's
// request layer is told @ai-sdk/openai-compatible so it sends OpenAI
// chat-completion shapes.

export const PROVIDER = "infinall"
export const PROVIDER_NAME = "Infinall"

// A seam tests use to point the plugin at a local mock: INFINALL_BASE
// overrides the app host (it is the origin), INFINALL_CREDITS_BASE the
// credits host.
const TEST_ORIGIN = (process.env.INFINALL_BASE ?? "").trim().replace(/\/+$/, "")
const TEST_CREDITS = (process.env.INFINALL_CREDITS_BASE ?? "").trim()

// The app origin: the chat catalog and chat endpoints sit on it.
export const ORIGIN = TEST_ORIGIN || "https://app.infinall.ai"
export const HOST = TEST_ORIGIN ? new URL(TEST_ORIGIN).host : "app.infinall.ai"
// The API base: the auth endpoints sit on the origin under /api/v1.
export const APP_API = `${ORIGIN}/api/v1`
export const BASE = APP_API
// The credits endpoint is on its own host.
export const CREDITS = TEST_CREDITS || "https://api.infinall.ai"

// The chat and image catalog endpoints, on the app origin.
export const modelsURL = (which) =>
  which === "image" ? `${APP_API}/chat/api/create/models` : `${APP_API}/chat/api/models`

// magpie is told an OpenAI-compatible package: it builds OpenAI-shaped
// requests (chat completions, embeddings) and sends them to the loader's
// fetch, which translates them to Infinall's multipart+SSE upstream.
export const NPM = "@ai-sdk/openai-compatible"

// A refresh_token is an opaque cookie value, usually long and base64-ish.
// It must not contain whitespace.

// The User-Agent to pretend to be: the upstream answers the SPA's Chrome
// UA; a bare UA (or none) is treated differently.
export const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"

// clip keeps a value sayable in an error: one line, at most max
// characters. It never carries a key: keys are never put in here.
export function clip(value, max = 80) {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
  return [...text].slice(0, max).join("")
}

// normalizeRefresh reads what a person pastes: the cookie value, with
// quotes, a "Bearer " prefix, or a whole "name=value" / Set-Cookie line
// taken off. It throws why it can't be one.
export function normalizeRefresh(raw) {
  let token = String(raw ?? "").trim()
  if (!token) throw new Error("请粘贴 refresh_token（浏览器里 app.infinall.ai 的 cookie）")
  token = token.replace(/^["']|["']$/g, "").trim()
  // a whole Set-Cookie line, "name=value", or a pasted cookie string that
  // happens to carry several cookies — pull the refresh_token out of it.
  const m = token.match(/refresh_token\s*=\s*([^;,\s]+)/i)
  if (m) token = m[1].trim()
  token = token.replace(/^Bearer\s+/i, "").trim()
  if (!token) throw new Error("请粘贴 refresh_token（浏览器里 app.infinall.ai 的 cookie）")
  if (/\s/.test(token)) throw new Error("refresh_token 里不能有空格或换行")
  if (token.length < 8) throw new Error("refresh_token 太短，请检查是否复制完整")
  // Infinall's refresh_token is a long opaque value; the ceiling is only
  // here to catch a whole page of text pasted by mistake.
  if (token.length > 4096) throw new Error("refresh_token 太长，请检查是否粘贴了别的内容")
  return token
}

// refreshCookie is the Cookie header a refresh request sends, carrying the
// account's durable refresh_token. It is built here so no call site holds
// the value in more than one place.
export function refreshCookie(refresh) {
  return "refresh_token=" + String(refresh ?? "")
}

// accountOfAuth is the name a sign-in is kept under: the email the plugin
// kept, else a placeholder from the token.
export function accountOfAuth(auth) {
  const md = auth?.metadata ?? {}
  for (const key of ["accountId", "account", "email"]) {
    if (typeof md[key] === "string" && md[key].trim()) return md[key].trim()
  }
  return ""
}

// metadataOf is what a sign-in keeps beside its refresh_token: flat
// strings only, as magpie's own sign-ins keep them.
export function metadataOf({ email = "", accountId = "" } = {}) {
  return {
    accountId: accountId || email || "infinall",
    email: email || accountId || "",
    baseURL: APP_API,
    host: HOST,
  }
}
