// The account's tokens: a short-lived access JWT the plugin keeps in
// memory, and a durable refresh_token cookie it does not own.
//
// Infinall's sign-in is an email and a password (login.mjs); what comes
// back is a refresh_token cookie on app.infinall.ai. POST /auth/refresh
// with that cookie gives { data: { accessToken } } — a JWT the plugin
// sends as Bearer on every chat request. The refresh endpoint may rotate
// the cookie (a fresh refresh_token in Set-Cookie); the plugin keeps the
// new one if it sees it, and otherwise keeps the one it had — either way
// the account is the cookie, and losing it signs the account out.
//
// magpie's own auth.refresh renews the sign-in before it is due; this
// module is the same call, made on demand (an access that turns 401) so
// a long-lived process survives the token's short life.

import { BASE } from "./base.mjs"
import { errorOf, jsonOf, request, REFRESH_TIMEOUT } from "./http.mjs"

// An access is renewed when this much of its life is left.
const EXPIRY_MARGIN_MS = 120_000

// jwtExp reads when a JWT expires, in ms since the epoch, or 0 when it
// can't be told.
export function jwtExp(token) {
  const text = String(token ?? "").trim()
  if (!text) return 0
  const parts = text.split(".")
  if (parts.length < 2) return 0
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
    const exp = Number(payload?.exp)
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
  } catch {
    return 0
  }
}

// newRefresh reads a refresh_token off a refresh answer's Set-Cookie, if
// it rotated one.
export function newRefresh(headers) {
  if (!headers) return ""
  const list = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : []
  for (const line of list) {
    const m = String(line).match(/(?:^|[;\s,])refresh_token\s*=\s*([^;\s,]+)/i)
    if (m && m[1] && m[1] !== "deleted" && m[1] !== '""') return m[1]
  }
  return ""
}

// makeSession is the account's token manager. It reads the sign-in magpie
// keeps, caches an access, and renews it when it is due or refused.
//
//   session.now(): the access to send now (renewed if due), as { access }
//   session.renew(force): the sign-in's fields to keep over the old
//     ({ refresh, access, expires }), or undefined when there is nothing
//     to renew
export function makeSession(getAuth, { signal } = {}) {
  let held // { source, access, expires }
  let renewing // a renewal under way, so two callers wait on the one
  let rotatedRefresh = "" // a cookie a renewal turned, kept while this session lives

  const due = (expires) => !expires || Date.now() >= expires - EXPIRY_MARGIN_MS

  // fresh reads the sign-in's own access: magpie's auth.refresh keeps it
  // up to date, and what magpie saved is the account as it stands now. A
  // cookie this session rotated wins over magpie's copy: a rotation is a
  // one-way step, and renewing with the stale one can sign the account
  // out for good. It lives only as long as the session; magpie's own
  // auth.refresh is what keeps it across a restart.
  //
  // magpie hands these hooks an async getAuth (`async () => authCopy(key)`
  // in host.js, as its own fixtures read it with `await n()`), so the read
  // is awaited: a synchronous call would see a Promise, take its missing
  // type for a signed-out account, and fail every request.
  const fresh = async () => {
    const auth = (await getAuth()) ?? {}
    if (auth.type !== "oauth") return undefined
    const refresh = (rotatedRefresh || (typeof auth.refresh === "string" ? auth.refresh.trim() : ""))
    const access = typeof auth.access === "string" ? auth.access.trim() : ""
    const expires = Number.isFinite(auth.expires) && auth.expires > 0 ? auth.expires : jwtExp(access)
    return { refresh, access, expires }
  }

  const cached = () => (held && !due(held.expires) ? held.access : "")

  async function renew() {
    const auth = await fresh()
    if (!auth) return undefined
    if (!auth.refresh) throw new Error("这个账户没有 refresh_token，请重新登录")
    if (renewing) return renewing

    // A cookie this session already rotated is the account as it stands
    // now, and the one on disk was spent to get it. When the cached access
    // it bought still holds, do not spend anything further: hand back the
    // rotated cookie and the live access. Otherwise magpie's own auth.refresh
    // (which runs on its own clock, and saves what it gets) would renew with
    // the stale disk token, turn a 401 on the spent cookie, and mark the
    // account signed out while this session holds a perfectly good one —
    // two authorities rotating one single-use cookie.
    if (rotatedRefresh && cached()) {
      return { refresh: rotatedRefresh, access: held.access, expires: held.expires }
    }

    const task = (async () => {
      const res = await request(`${BASE}/auth/refresh`, {
        method: "POST",
        refresh: auth.refresh,
        timeout: REFRESH_TIMEOUT,
        signal,
      })
      if (!res.ok) throw errorOf(res.status, res.text, "续期 refresh_token")
      const body = jsonOf(res.text)
      const access = String(body?.data?.accessToken ?? body?.data?.access_token ?? body?.accessToken ?? "").trim()
      if (!access) {
        const err = new Error("续期没有返回 access token")
        err.signIn = "expired"
        throw err
      }
      const rotated = newRefresh(res.headers)
      if (rotated) rotatedRefresh = rotated
      const out = {
        refresh: rotated || auth.refresh,
        access,
        expires: jwtExp(access),
      }
      held = { access, expires: out.expires }
      return out
    })()

    renewing = task.finally(() => {
      if (renewing === task) renewing = undefined
    })
    return renewing
  }

  return {
    // now is the access to send on a request: the cached one, else the
    // sign-in's, renewed when it is due. When the answer rotated the
    // cookie, refresh carries the new one — a caller that keeps the account
    // (a sign-in) must hand it back, or the rotation is lost.
    async now() {
      const auth = await fresh()
      if (!auth) throw new Error("这个账户没有保存登录状态，请重新登录")
      if (cached()) return { access: cached(), expires: held.expires }
      if (auth.access && !due(auth.expires)) {
        held = { access: auth.access, expires: auth.expires }
        return { access: auth.access, expires: auth.expires }
      }
      const got = await renew()
      return { access: got.access, expires: got.expires, refresh: got.refresh }
    },

    // renew is the same call magpie's auth.refresh makes, made on demand
    // by the fetch layer when the upstream turns an access away.
    renew,
  }
}
