// Signing in: an Infinall account is an email and a password.
//
// Infinall signs people up with an email + OTP only, but the app's own
// settings can set a password (POST /auth/set-password), and from then on
// POST /auth/login {email, password} is a full sign-in: it answers with
// Set-Cookie: refresh_token=… — the durable credential, the same one the
// browser holds — and nothing else is needed.
//
// Signing in this way is what keeps the browser alone. The plugin gets a
// session of its own, so it never spends the browser's cookie, and the
// browser is never signed out underneath the person (a refresh_token is
// single-use: whoever rotates it first owns it, and everyone else is out).

import { APP_API } from "./base.mjs"
import { HttpError, errorOf, isHtml, jsonOf, request, REFRESH_TIMEOUT } from "./http.mjs"
import { newRefresh } from "./session.mjs"

// normalizeEmail reads what a person types: one address, lowercased, with
// the whitespace around it taken off.
export function normalizeEmail(raw) {
  const email = String(raw ?? "").trim().toLowerCase()
  if (!email) throw new Error("请填写 Infinall 的登录邮箱")
  if (email.length > 254) throw new Error("邮箱地址太长，请检查是否粘贴了别的内容")
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("邮箱地址格式不正确")
  return email
}

// normalizePassword keeps the password exactly as typed — a leading or
// trailing space is part of it — so only a blank one is refused.
export function normalizePassword(raw) {
  const password = String(raw ?? "")
  if (!password.trim()) {
    throw new Error("请填写 Infinall 的登录密码（先在 app.infinall.ai 的「设置 → 安全」里设置一个）")
  }
  return password
}

// The upstream answers a wrong password and a passwordless account with the
// same 401 INVALID_CREDENTIALS, so the two share one message, and it names
// the way out: Infinall's signup is email + OTP only, so a new account has
// no password until one is set in the app's settings.
const NO_PASSWORD = "若账户还没有密码，请先在 app.infinall.ai 的「设置 → 安全」里设置一个"

// loginError turns a login answer that isn't a success into an error a
// person can act on. A 401 or 403 here is a wrong email or password, not
// an expired sign-in: nothing has been kept yet, so there is nothing to
// sign out of — which is why the status table is errorOf's, called with
// signIn off. The upstream names the case in errorCode.
export function loginError(status, text) {
  const code = String(jsonOf(text)?.errorCode ?? "").toUpperCase()
  if (code === "ACCOUNT_LOCKED") {
    return new HttpError("登录失败，账户已被锁定，请稍后再试（或先在 app.infinall.ai 解锁）", { status })
  }
  // An HTML 403 is the gateway/WAF refusing the request, not the password
  // being wrong — errorOf reads that one as a block and it must not carry
  // the "set a password" hint, or the person retypes a good password.
  if ((status === 400 || status === 401 || status === 403) && !(status === 403 && isHtml(text))) {
    return errorOf(status, text, "登录", { signIn: false, rejected: `邮箱或密码不正确。${NO_PASSWORD}` })
  }
  return errorOf(status, text, "登录", { signIn: false })
}

// signIn logs in with the account's own email and password and returns
// what the answer left: the refresh_token it set (the account, and the
// caller's to keep) and, when it says so, a live access token.
export async function signIn({ email, password, signal }) {
  const res = await request(`${APP_API}/auth/login`, {
    method: "POST",
    body: { email, password },
    timeout: REFRESH_TIMEOUT,
    signal,
  })
  if (!res.ok) throw loginError(res.status, res.text)
  const body = jsonOf(res.text)
  const data = body?.data ?? body
  // The browser's answer is a Set-Cookie, and that is what Infinall does —
  // but a login that hands the token back in the body instead is the same
  // sign-in, so read it too rather than fail on the shape of the answer.
  const refresh =
    newRefresh(res.headers) || String(data?.refreshToken ?? data?.refresh_token ?? "").trim()
  if (!refresh) {
    throw new HttpError("登录成功，但上游没有给出 refresh_token（既没有 Set-Cookie，响应体里也没有），请稍后重试", {
      status: 200,
    })
  }
  const access = String(data?.accessToken ?? data?.access_token ?? "").trim()
  return { refresh, access }
}
