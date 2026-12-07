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

// readStream reads a streaming response body all the way through, handing
// each text chunk to fn. A streaming chat's body is the answer, so it is
// not bounded the way a catalog's is.
export async function readStream(res, fn, { limit = 16 * 1024 * 1024 } = {}) {
  const reader = res.body?.getReader?.()
  if (!reader) return ""
  const decoder = new TextDecoder()
  let text = ""
  try {
    while (text.length < limit) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = decoder.decode(value, { stream: true })
      text += chunk
      if (fn) fn(chunk, text)
    }
    text += decoder.decode()
  } finally {
    try {
      await reader.cancel()
    } catch {
      // already done
    }
  }
  return text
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

// reasonOf is a vendor's own words for a failure, short and one line.
export function reasonOf(text) {
  const body = jsonOf(text)
  const said = [
    body?.error?.message,
    typeof body?.error === "string" ? body.error : "",
    body?.message,
    body?.detail,
    body?.msg,
    body?.error_description,
    body?.data?.message,
  ].find((v) => typeof v === "string" && v.trim())
  const reason = said ?? String(text ?? "")
  return clip(redact(reason).replace(/\s+/g, " ").trim(), 200)
}

// errorOf turns an answer that isn't a success into an error a person can
// act on. 401/403 carry signIn "expired": the refresh_token was turned
// away for good, and magpie marks the account to be signed in again.
export function errorOf(status, text, what) {
  const reason = reasonOf(text)
  const tail = reason ? `：${reason}` : ""
  if (status === 401 || status === 403) {
    return new HttpError(`${what}被拒绝，refresh_token 无效或已过期（HTTP ${status}）${tail}`, { status, signIn: "expired" })
  }
  if (status === 404) return new HttpError(`${what}失败，地址或端点不存在（HTTP 404）${tail}`, { status })
  if (status === 429) return new HttpError(`${what}失败，请求过于频繁（HTTP 429）${tail}`, { status })
  if (status >= 500) return new HttpError(`${what}失败，服务端出错（HTTP ${status}）${tail}`, { status })
  return new HttpError(`${what}失败（HTTP ${status}）${tail}`, { status })
}

// request asks the service one thing and reads a bounded answer.
//   { status, ok, headers, text }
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
  const own = new Headers(headers ?? {})
  if (key) own.set("Authorization", `Bearer ${key}`)
  if (refresh) own.set("Cookie", refreshCookie(refresh))
  own.set("Accept", "application/json")
  if (!own.has("User-Agent")) own.set("User-Agent", USER_AGENT)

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
