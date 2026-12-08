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

// LOCKED is the one answer a password and a code share: a locked account
// is locked whichever way the person signs in.
const LOCKED = "登录失败，账户已被锁定，请稍后再试（或先在 app.infinall.ai 解锁）"

// loginError turns a login answer that isn't a success into an error a
// person can act on. A 401 or 403 here is a wrong email or password, not
// an expired sign-in: nothing has been kept yet, so there is nothing to
// sign out of — which is why the status table is errorOf's, called with
// signIn off. The upstream names the case in errorCode.
export function loginError(status, text) {
  const code = String(jsonOf(text)?.errorCode ?? "").toUpperCase()
  if (code === "ACCOUNT_LOCKED") return new HttpError(LOCKED, { status })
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
  return sessionOf(res)
}

// sessionOf reads what a successful sign-in answer left: the refresh_token
// (the account, and the caller's to keep) and, when it says so, a live
// access token. A password login and a code sign-in answer alike.
function sessionOf(res, done = "登录成功") {
  const body = jsonOf(res.text)
  const data = body?.data ?? body
  // The browser's answer is a Set-Cookie, and that is what Infinall does —
  // but a login that hands the token back in the body instead is the same
  // sign-in, so read it too rather than fail on the shape of the answer.
  const refresh =
    newRefresh(res.headers) || String(data?.refreshToken ?? data?.refresh_token ?? "").trim()
  if (!refresh) {
    throw new HttpError(`${done}，但上游没有给出 refresh_token（既没有 Set-Cookie，响应体里也没有），请稍后重试`, {
      status: 200,
    })
  }
  const access = String(data?.accessToken ?? data?.access_token ?? "").trim()
  return { refresh, access }
}

// Signing in with a code: the app's own sign-in. POST /auth/identify
// {email} mails a 6-digit code and names the attempt (sessionId); POST
// /auth/verify {sessionId, code} trades the two for the same session a
// password login gives (Set-Cookie: refresh_token=…, plus an access). No
// password is needed, so an account that never set one signs in this way.

// normalizeCode reads a code as a person pastes it: the six digits, with
// any spaces or dashes between them taken out.
export function normalizeCode(raw) {
  const code = String(raw ?? "").replace(/[\s-]/g, "")
  if (!code) throw new Error("没有填写验证码，请重新开始登录")
  if (!/^\d{6}$/.test(code)) throw new Error("验证码是邮件里的 6 位数字，请检查后重新开始登录")
  return code
}

// The upstream names what went wrong with a code in errorCode. A wrong or
// expired code ends the attempt — magpie finishes a sign-in once — so the
// way out is a new sign-in, which mails a new code.
const CODE_ERRORS = {
  OTP_INVALID: "验证码不正确，请重新开始登录，用新收到的验证码再试",
  INVALID_OTP: "验证码不正确，请重新开始登录，用新收到的验证码再试",
  OTP_EXPIRED: "验证码已过期，请重新开始登录以获取新的验证码",
  OTP_RATE_LIMITED: "验证码请求或尝试过于频繁，请稍等一会儿再重新登录",
}

// codeError turns a code step's answer that isn't a success into an error
// a person can act on. As with a password, nothing is kept yet, so a 401
// or 403 signs nothing out. rejected is what that step's 401/403 turned
// away: mailing a code turns away the address, verifying turns away the
// code — the same words for both sent a person who had no code yet to
// retype one.
export function codeError(status, text, what, rejected) {
  const code = String(jsonOf(text)?.errorCode ?? "").toUpperCase()
  if (code === "ACCOUNT_LOCKED") return new HttpError(LOCKED, { status })
  if (CODE_ERRORS[code]) return new HttpError(CODE_ERRORS[code], { status })
  return errorOf(status, text, what, { signIn: false, rejected })
}

// checkAccount asks whether email has an Infinall account, and which ways
// in it takes (POST /auth/methods, the app's own first step). A code
// sign-in for an address with no account makes one — the app's signup is
// the same two steps — so the plugin asks first: a mistyped address is
// turned away rather than signed up and kept as an empty account.
export async function checkAccount({ email, signal }) {
  const res = await request(`${APP_API}/auth/methods`, {
    method: "POST",
    body: { email },
    timeout: REFRESH_TIMEOUT,
    signal,
  })
  if (!res.ok) throw codeError(res.status, res.text, "查询账户", "上游没有接受这个邮箱")
  const body = jsonOf(res.text)
  const data = body?.data ?? body
  // an answer that doesn't say is not taken for a yes: going on could sign
  // a new account up
  if (typeof data?.exists !== "boolean") {
    throw new HttpError("查询账户成功，但上游没有说明这个邮箱是否已注册，请稍后重试", { status: res.status })
  }
  if (!data.exists) {
    throw new HttpError(`${email} 还没有 Infinall 账户，请先在 app.infinall.ai 注册后再登录（也请检查邮箱是否填错）`, {
      status: res.status,
    })
  }
  const methods = Array.isArray(data.methods) ? data.methods.map(String) : []
  if (methods.length && !methods.includes("otp")) {
    const instead = methods.includes("password") ? "，请改用「邮箱密码」登录" : ""
    throw new HttpError(`${email} 的账户不支持邮箱验证码登录${instead}`, { status: res.status })
  }
  return { methods }
}

// sendCode asks Infinall to mail a code to email and returns the attempt
// it names. It is asked once: asking again mails another code.
export async function sendCode({ email, signal }) {
  const res = await request(`${APP_API}/auth/identify`, {
    method: "POST",
    body: { email },
    timeout: REFRESH_TIMEOUT,
    signal,
  })
  if (!res.ok) throw codeError(res.status, res.text, "发送验证码", "上游没有接受这个邮箱")
  const body = jsonOf(res.text)
  const data = body?.data ?? body
  const sessionId = String(data?.sessionId ?? data?.session_id ?? "").trim()
  if (!sessionId) {
    throw new HttpError("验证码已请求，但上游没有给出这次登录的 sessionId，请稍后重试", { status: res.status })
  }
  return { sessionId }
}

// verifyCode trades the attempt and the code for a session, as signIn
// does with a password.
export async function verifyCode({ sessionId, code, signal }) {
  const res = await request(`${APP_API}/auth/verify`, {
    method: "POST",
    body: { sessionId, code },
    timeout: REFRESH_TIMEOUT,
    signal,
  })
  if (!res.ok) throw codeError(res.status, res.text, "验证码登录", "验证码不正确或已过期，请重新开始登录")
  return sessionOf(res, "验证码登录成功")
}
