// The account's tokens: a short-lived access JWT the plugin keeps in
// memory, and a durable refresh_token cookie it does not own.
//
// Infinall's sign-in is an email and a password, or an email and a code
// mailed to it (login.mjs); what comes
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

import { BASE, accountOfAuth } from "./base.mjs"
import { errorOf, jsonOf, request, REFRESH_TIMEOUT } from "./http.mjs"

// An access is renewed when this much of its life is left.
const EXPIRY_MARGIN_MS = 120_000

// An access whose JWT carries no readable exp is taken to live this long:
// long enough not to spend a rotating cookie on every request, short
// enough to be renewed before the upstream turns it away.
const UNREADABLE_LIFE_MS = 10 * 60 * 1000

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
//
// A refresh_token is single-use and rotating, and magpie is not the only
// one holding it: magpie's auth.refresh renews on its own clock, and this
// session renews when the upstream turns an access away. Two authorities,
// one cookie — so a cookie this process has already spent is answered with
// the cookie that replaced it, whoever asks. Without that, magpie's next
// renewal presents the spent one, gets a 401, and marks the account signed
// out while the live cookie sits in memory here.
const ROTATIONS = new Map() // spent refresh_token -> the one that replaced it
const ROTATION_KEEP = 8

function remember(spent, next) {
  if (!spent || !next) return
  ROTATIONS.set(spent, next)
  while (ROTATIONS.size > ROTATION_KEEP) ROTATIONS.delete(ROTATIONS.keys().next().value)
}

export function makeSession(getAuth, { signal } = {}) {
  let held // { access, expires }
  let renewing // a renewal under way, so two callers wait on the one
  let rotatedRefresh = "" // a cookie a renewal turned, kept while this session lives

  const due = (expires) => !expires || Date.now() >= expires - EXPIRY_MARGIN_MS

  // lifeOf is when an access expires: what the sign-in says, else its own
  // JWT, else a conservative stand-in.
  const lifeOf = (access, said) => {
    if (Number.isFinite(said) && said > 0) return said
    return jwtExp(access) || (access ? Date.now() + UNREADABLE_LIFE_MS : 0)
  }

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
    const expires = lifeOf(access, auth.expires)
    return { refresh, access, expires }
  }

  const cached = () => (held && !due(held.expires) ? held.access : "")

  async function renew() {
    const auth = await fresh()
    if (!auth) return undefined
    if (!auth.refresh) throw new Error("这个账户没有 refresh_token，请重新登录")
    if (renewing) return renewing

    // the cookie presented may already have been spent — by magpie's own
    // renewal, or by this process while serving another request
    const spent = ROTATIONS.get(auth.refresh)
    const presented = spent?.refresh || rotatedRefresh || auth.refresh

    // A cookie that was spent is not spent again: an access it bought that
    // still holds is handed straight back, so magpie saves the live cookie
    // instead of turning a 401 on a dead one.
    if (spent && !due(spent.expires)) {
      held = { access: spent.access, expires: spent.expires }
      return { refresh: spent.refresh, access: spent.access, expires: spent.expires }
    }
    // same for a rotation this session made itself
    if (rotatedRefresh && cached()) {
      return { refresh: rotatedRefresh, access: held.access, expires: held.expires }
    }

    const task = (async () => {
      const res = await request(`${BASE}/auth/refresh`, {
        method: "POST",
        refresh: presented,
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
      // the rotated cookie comes back in Set-Cookie, or in the body as
      // data.refreshToken (the login answer does the same, login.mjs): a
      // rotation read from neither is lost, and the spent cookie kept in its
      // place signs the account out on the next renewal
      const rotated = newRefresh(res.headers) ||
        String(body?.data?.refreshToken ?? body?.data?.refresh_token ?? body?.refreshToken ?? "").trim()
      if (rotated) rotatedRefresh = rotated
      const out = {
        refresh: rotated || presented,
        access,
        expires: lifeOf(access, 0),
      }
      held = { access, expires: out.expires }
      remember(auth.refresh, out)
      remember(presented, out)
      return out
    })()

    renewing = task.finally(() => {
      if (renewing === task) renewing = undefined
    })
    return renewing
  }

  return {
    // now is the access to send on a request: the freshest one either side
    // holds, else a renewal. When the answer rotated the cookie, refresh
    // carries the new one — a caller that keeps the account (a sign-in)
    // must hand it back, or the rotation is lost.
    async now() {
      const auth = await fresh()
      if (!auth) throw new Error("这个账户没有保存登录状态，请重新登录")
      // magpie's copy and this session's cache are two views of one
      // account, and either can be the newer: magpie renews on a clock, we
      // renew on a refusal. Take whichever access lives longer — a renewal
      // anywhere replaces the access, and the older one is not accepted.
      let best = held
      if (auth.access && (!best || (auth.expires || 0) > (best.expires || 0))) {
        best = { access: auth.access, expires: auth.expires }
      }
      if (best && !due(best.expires)) {
        held = best
        return { access: best.access, expires: best.expires }
      }
      const got = await renew()
      return { access: got.access, expires: got.expires, refresh: got.refresh }
    },

    // renew is the same call magpie's auth.refresh makes, made on demand
    // by the fetch layer when the upstream turns an access away.
    renew,

    // account is who the sign-in belongs to. The conversation store is
    // namespaced by it, so two accounts on one magpie never continue each
    // other's upstream conversations.
    async account() {
      return accountOfAuth(await fresh())
    },
  }
}
