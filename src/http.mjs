// Talking to the service: bounded reads, one timeout, no token in a message.
//
// The rules are the ones magpie's own plugins keep: a response is read up
// to 64 KiB and no further (a streaming answer is read in full, as it is
// the chat itself), every request has a deadline, and an error carries the
// vendor's reason rather than the request's headers.

import { clip, USER_AGENT, refreshCookie } from "./base.mjs"

export const BODY_LIMIT = 64 * 1024
export const DEFAULT_TIMEOUT = 20_000
export const REFRESH_TIMEOUT = 15_000
export const CHAT_TIMEOUT = 300_000 // a chat stream runs long

// HttpError is a request that didn't answer as asked. status 0 is no
// answer at all (a timeout, a refused connection); signIn "expired" says
// the refresh_token was turned away, which magpie marks the account with.
export class HttpError extends Error {
  constructor(message, { status = 0, signIn = "" } = {}) {
    super(message)
    this.name = "HttpError"
    this.status = status
    this.signIn = signIn
  }
}

const BEARER = /(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi
// a token-shaped run: base64 and base64url both count, so + and = are in
// the class (a cookie value is base64 as often as base64url).
const TOKENISH = /[A-Za-z0-9_.+/-]{20,}={0,2}/g

// redact takes secrets out of a vendor's words before they are shown.
export function redact(text) {
  return String(text ?? "")
    .replace(BEARER, "$1***")
    .replace(TOKENISH, "***")
}

// readLimited reads a response body up to limit bytes, then stops reading.
export async function readLimited(res, limit = BODY_LIMIT) {
  const reader = res.body?.getReader?.()
  if (!reader) return ""
  const decoder = new TextDecoder()
  let text = ""
  let bytes = 0
  try {
    while (bytes < limit) {
      const { done, value } = await reader.read()
      if (done) break
      const part = decoder.decode(value, { stream: true })
      bytes += value.byteLength
      text += part
    }
    text += decoder.decode()
  } catch {
    // a body cut short is still worth what arrived
  } finally {
    try {
      await reader.cancel()
    } catch {
      // already done
    }
  }
  return text.slice(0, limit)
}

// transient says a status is worth asking about once more: the upstream
// answers 5xx now and then on a request that is perfectly fine, and a paid
// call should not fail on the first one.
export const transient = (status) => status >= 500 && status <= 599

// throttled says the account asked too often: the service counts requests
// against a budget (30 "expensive" requests a minute on the chat, with a
// gateway rule of its own in front of it), and a busy client —
// a streaming chat polls its run while the app in a browser tab polls the
// same account — can spend it.
export const throttled = (status) => status === 429

// waitFor is how long the service said to wait before asking again, off
// Retry-After (seconds or a date) or the rate-limit reset window. It is
// clamped: never a stall under half a second, never a wait that outlives
// the caller's patience.
export function waitFor(answer, fallback = 2000) {
  const headers = answer?.headers
  // a header that is present is the service's word, even "0" (it means
  // "as soon as you like"); a missing or unreadable one falls to the next
  const seconds = (name) => {
    const raw = headers?.get?.(name)
    if (raw === null || raw === undefined || String(raw).trim() === "") return NaN
    const n = Number(raw)
    return Number.isFinite(n) && n >= 0 ? n : NaN
  }
  const said = seconds("retry-after")
  // the chat counts against the "expensive" budget, which names its own
  // reset (x-ratelimit-reset-expensive); the general window's reset is read
  // too, and the longer of the two is the one to wait out
  const resets = [seconds("x-ratelimit-reset-expensive"), seconds("x-ratelimit-reset")].filter(Number.isFinite)
  const reset = resets.length ? Math.max(...resets) : NaN
  const ms = Number.isFinite(said) ? said * 1000
    : Number.isFinite(reset) ? reset * 1000
    : fallback
  return Math.min(Math.max(ms, 500), 30_000)
}

// onceAgain asks a second time when the first answer was a 5xx (or a 429,
// unless the caller would rather wait it out itself). attempt answers
// something with a status (a request's result, or a Response), and a
// second failure is handed back as-is.
export async function onceAgain(attempt, { tries = 2, wait = 400, retryThrottle = true } = {}) {
  let answer
  for (let i = 0; i < tries; i++) {
    if (i) {
      const asked = wait * i
      await new Promise((ok) => setTimeout(ok, throttled(answer?.status) ? Math.max(asked, waitFor(answer)) : asked))
    }
    answer = await attempt(i)
    if (!transient(answer?.status) && !(retryThrottle && throttled(answer?.status))) return answer
  }
  return answer
}

// jsonOf reads a body as JSON, undefined when it isn't one.
export function jsonOf(text) {
  const body = String(text ?? "").trim()
  if (!body) return undefined
  try {
    return JSON.parse(body)
  } catch {
    return undefined
  }
}

// isHtml tells a gateway block page from an API answer. A WAF/CDN turns a
// request away with an HTML page (Cloudflare: "The request could not be
// satisfied") instead of the JSON an endpoint would send, so a caller can
// tell "turned away by the network" from "rejected by the app".
export function isHtml(text) {
  const head = String(text ?? "").trim().slice(0, 200).toLowerCase()
  return head.startsWith("<!doctype html") || head.startsWith("<html")
}

// reasonOf is a vendor's own words for a failure, short and one line.
export function reasonOf(text) {
  const body = jsonOf(text)
  const said = [
    body?.error?.message,
    body?.message,
    body?.detail,
    body?.msg,
    body?.error_description,
    body?.data?.message,
    // a bare `error` string is usually the exception's name
    // ("UnauthorizedException"), which says nothing a person can act on —
    // it goes last, after every field that holds a sentence.
    typeof body?.error === "string" ? body.error : "",
  ].find((v) => typeof v === "string" && v.trim())
  const reason = said ?? String(text ?? "")
  return clip(redact(reason).replace(/\s+/g, " ").trim(), 200)
}

// errorOf turns an answer that isn't a success into an error a person can
// act on. 401/403 carry signIn "expired": the refresh_token was turned
// away for good, and magpie marks the account to be signed in again.
//
// BUT: a 403 whose body is an HTML page (not JSON) is not an auth
// rejection — it is the gateway/WAF refusing the request outright (rate
// limit, bot rule). Reporting that as "token 无效" would make the person
// fetch a fresh cookie they did not need, and signing the account out
// loses nothing but would re-login into the same block. So an HTML 403
// reads as "blocked, retry later" and keeps the sign-in.
//
// A 401/403 means different things to different callers: a rejected
// refresh_token signs the account out, while a rejected password has kept
// nothing yet and has nothing to sign out of. `rejected` is what the
// status turned away (the words for it), and `signIn` says whether magpie
// should mark the account — so both paths share one table of statuses
// instead of keeping two that drift apart.
export function errorOf(status, text, what, { signIn = true, rejected = "refresh_token 无效或已过期" } = {}) {
  const reason = reasonOf(text)
  const tail = reason ? `：${reason}` : ""
  const turned = { status, ...(signIn ? { signIn: "expired" } : {}) }
  if (status === 401) {
    return new HttpError(`${what}被拒绝，${rejected}（HTTP 401）${tail}`, turned)
  }
  if (status === 403) {
    if (isHtml(text)) {
      return new HttpError(`${what}被上游网关拦截（HTTP 403），可能是访问频率受限，请稍后再试`, { status })
    }
    return new HttpError(`${what}被拒绝，${rejected}（HTTP 403）${tail}`, turned)
  }
  if (status === 402) return new HttpError(`${what}失败，账户 credits 不足（HTTP 402），充值或等下一次发放后再试${tail}`, { status })
  if (status === 404) return new HttpError(`${what}失败，地址或端点不存在（HTTP 404）${tail}`, { status })
  if (status === 429) return new HttpError(`${what}失败，请求过于频繁（HTTP 429），账户的请求额度用完了，等待一分钟再试${tail}`, { status })
  if (status >= 500) return new HttpError(`${what}失败，服务端出错（HTTP ${status}）${tail}`, { status })
  return new HttpError(`${what}失败（HTTP ${status}）${tail}`, { status })
}

// request asks the service one thing and reads a bounded answer.
//   { status, ok, headers, text }
// browserHeaders is the header bag a browser carries when it calls the
// SPA: a real User-Agent plus Origin and Referer. Without them some
// gateway rules treat the call as a bot and answer a block page.
export function browserHeaders(url, headers) {
  const own = new Headers(headers ?? {})
  if (!own.has("User-Agent")) own.set("User-Agent", USER_AGENT)
  let origin = ""
  try {
    origin = new URL(url).origin
  } catch {
    // a bad url fails at fetch; leave the headers off
  }
  if (origin && !own.has("Origin")) own.set("Origin", origin)
  if (origin && !own.has("Referer")) own.set("Referer", `${origin}/`)
  return own
}

// A caller's signal ends it early; its own deadline ends it too. headers
// are set as given (Content-Type, Cookie, …) with no defaults beyond
// Accept and a Chrome User-Agent.
export async function request(url, {
  method = "GET",
  key = "",
  refresh = "",  // a refresh_token cookie value
  body,
  timeout = DEFAULT_TIMEOUT,
  signal,
  headers,
} = {}) {
  const own = browserHeaders(url, headers)
  if (key) own.set("Authorization", `Bearer ${key}`)
  if (refresh) own.set("Cookie", refreshCookie(refresh))
  own.set("Accept", "application/json")

  let payload = body
  if (body !== undefined && !(body instanceof ReadableStream) && typeof body !== "string" && !(body instanceof Uint8Array)) {
    payload = JSON.stringify(body)
    if (!own.has("Content-Type")) own.set("Content-Type", "application/json")
  }

  const signals = [AbortSignal.timeout(timeout)]
  if (signal) signals.push(signal)
  let res
  try {
    res = await fetch(url, {
      method,
      headers: own,
      body: payload,
      redirect: "manual",
      signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
    })
  } catch (err) {
    if (signal?.aborted) throw err
    const why = err?.name === "TimeoutError" ? `请求超时（${Math.round(timeout / 1000)} 秒）` : `连不上服务器（${redact(err?.message ?? err)}）`
    throw new HttpError(why, { status: 0 })
  }

  const text = await readLimited(res)
  return { status: res.status, ok: res.status >= 200 && res.status < 300, headers: res.headers, text }
}
