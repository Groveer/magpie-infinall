// The Infinall provider for magpie.
//
// One account is an email, and one sign-in is one refresh_token cookie on
// app.infinall.ai. There is no OAuth page to sit and wait for: the plugin
// signs in itself — the email and password to /auth/login, or a code
// mailed to the email (/auth/identify, then /auth/verify) — keeps the
// session of its own that comes back, and from then on
// turns that cookie into a short-lived access JWT and keeps it renewed as
// magpie's own auth.refresh does. Speaking for the account goes through
// its own translation layer (OpenAI in, Infinall multipart + SSE out).
//
// The plugin logs in on its own rather than reusing the browser's cookie: a
// refresh_token is single-use, so a plugin that rotated the browser's value
// would sign the browser out on every request.

import { join } from "node:path"
import { BASE, NPM, PROVIDER, PROVIDER_NAME, accountOfAuth, metadataOf } from "./base.mjs"
import { createConversationStore, defaultStateDir } from "./conversations.mjs"
import { jsonOf } from "./http.mjs"
import { checkAccount, normalizeCode, normalizeEmail, normalizePassword, sendCode, signIn, verifyCode } from "./login.mjs"
import { jwtExp, makeSession } from "./session.mjs"
import { creditWindow, fetchCatalog, fetchCredits, fetchGranted } from "./chat.mjs"
import { buildModels, locked } from "./models.mjs"
import { isChatCompletion, isEmbeddings, translateCompletion } from "./translate.mjs"

// CHAT_HEADER carries magpie's conversation id (chat.headers' sessionID)
// from our chat.headers hook to our own fetch. It is ours alone: signedFetch
// reads it and never sends it on, upstream or through the pass-through.
const CHAT_HEADER = "x-infinall-chat"

// OPTIONS are the switches magpie shows for this provider.
const OPTIONS = [
  {
    key: "reuse-conversation",
    label: "沿用上游会话",
    labels: { en: "Reuse the upstream conversation" },
    description: "同一对话的多轮请求共用一个 Infinall 会话，而不是每轮新建。新建会话的开销要计在更紧的配额上，每个请求都新建很快就触发 429。",
    descriptions: {
      en: "Keep one Infinall conversation for a chat instead of opening a new one on every turn — opening conversations is what makes the account hit 429.",
    },
    default: true,
  },
  {
    key: "include-image-models",
    label: "列出图像模型",
    labels: { en: "List image models" },
    description: "除对话模型外，一并列出 Infinall 的图像生成模型（走 /chat/completions 翻译为图像调用）。",
    descriptions: {
      en: "List Infinall's image models alongside the chat ones (translated through /chat/completions).",
    },
    default: true,
    filtersModels: true,
  },
]

// scan is the account's own step, asked for from its card: read the
// catalogs again.
const SCAN_ACTION = "refresh-catalog"
const SCAN_LABEL = "刷新模型列表"

// EMAIL_PROMPT asks for the account's address: both ways in start there.
const EMAIL_PROMPT = {
  type: "text",
  key: "email",
  message: "Infinall 邮箱",
  messages: { en: "Infinall email" },
  placeholder: "you@example.com",
  validate: (value) => {
    try {
      normalizeEmail(value)
      return undefined
    } catch (err) {
      return err.message
    }
  },
}

const PASSWORD_PROMPT = {
  type: "password",
  key: "password",
  message: "Infinall 密码",
  messages: { en: "Infinall password" },
  placeholder: "在 app.infinall.ai 的「设置 → 安全」里设置的密码",
  validate: (value) => {
    try {
      normalizePassword(value)
      return undefined
    } catch (err) {
      return err.message
    }
  },
}

const PROMPTS = [EMAIL_PROMPT, PASSWORD_PROMPT]

// keep turns a fresh sign-in — the refresh_token a login or a code left,
// and the access it may have handed back — into what magpie saves. The
// answer usually carries a live access; when it does not, the session buys
// one with the cookie. Either way magpie saves a live sign-in rather than
// an empty access it has to renew before the first request.
async function keep({ email, refresh, access, signal }) {
  const held = { type: "oauth", refresh, access, expires: jwtExp(access) }
  const session = makeSession(() => held, { signal })
  let expires
  try {
    const got = await session.now()
    access = got.access
    expires = got.expires
    // the refresh call may have rotated the cookie: keep the new value, or
    // magpie saves the stale one
    if (got.refresh) refresh = got.refresh
  } catch (err) {
    return { type: "failed", error: err.message }
  }
  return {
    type: "success",
    refresh,
    access,
    expires,
    accountId: email,
    metadata: metadataOf({ email }),
  }
}

// CODE_METHOD signs in with a code Infinall mails to the address, as the
// app's own sign-in does (POST /auth/identify, then /auth/verify), once
// /auth/methods says the address already has an account: no
// password is asked for or kept. It is an "oauth" method of the "code"
// kind because that is magpie's step for asking a code mid-sign-in:
// authorize mails the code, and the callback trades it for the cookie.
// There is no page to open, so the url is empty and the instructions say
// where the code went. A wrong or expired code ends the attempt (magpie
// finishes a sign-in once): starting again mails a new code.
const CODE_METHOD = {
  type: "oauth",
  label: "邮箱验证码",
  labels: { en: "Email code" },
  prompts: [EMAIL_PROMPT],
  authorize: async (inputs = {}, { signal } = {}) => {
    let email
    try {
      email = normalizeEmail(inputs?.email)
    } catch (err) {
      return { type: "failed", error: err.message }
    }
    let sessionId
    try {
      // asked first: a code for an address with no account signs it up,
      // and a mistyped one would be kept as an empty account
      await checkAccount({ email, signal })
      ;({ sessionId } = await sendCode({ email, signal }))
    } catch (err) {
      return { type: "failed", error: err.message }
    }
    return {
      url: "",
      method: "code",
      instructions: `验证码已发送到 ${email}，请填写邮件里的 6 位验证码`,
      callback: async (code, { signal: wait } = {}) => {
        let refresh
        let access
        try {
          ;({ refresh, access } = await verifyCode({ sessionId, code: normalizeCode(code), signal: wait }))
        } catch (err) {
          return { type: "failed", error: err.message }
        }
        return keep({ email, refresh, access, signal: wait })
      },
    }
  },
}

export const InfinallPlugin = async (input = {}, options = {}) => {
  const option = (key, fallback) => {
    const value = input?.magpie?.option?.(PROVIDER, key)
    return typeof value === "boolean" ? value : fallback
  }
  const includeImage = () => option("include-image-models", options["include-image-models"] ?? true)
  const reuseConversation = () => option("reuse-conversation", options["reuse-conversation"] ?? true)

  // One conversation id per chat, kept across turns. File backed so the
  // cache survives a plugin host reload — a plugin update, a host recycled
  // for memory, the next start — instead of starting over on every one.
  // Only hashes and conversation ids are written, never message text.
  let conversationStore
  const conversations = () => {
    if (!reuseConversation()) return undefined
    conversationStore ??= createConversationStore({ file: join(defaultStateDir(), "conversations.json") })
    return conversationStore
  }

  // Keep the account's loader session across requests.
  const sessions = new WeakMap()

  const sessionFor = (getAuth, extra = {}) => {
    if (!sessions.has(getAuth)) sessions.set(getAuth, makeSession(getAuth, extra))
    return sessions.get(getAuth)
  }

  return {
    // chat.headers is the one place magpie tells a plugin which chat a
    // request is a turn of: the gateway takes X-Magpie-Conversation off the
    // request and hands it here as sessionID (provider/plugins.go), so the
    // fetch never sees it. It is passed on to our own fetch in a header of
    // ours, which signedFetch reads and takes off again.
    "chat.headers": async (input, output) => {
      const provider = String(input?.message?.model?.providerID ?? input?.model?.providerID ?? "")
      if (provider !== PROVIDER && provider !== `${PROVIDER}-plugin`) return
      const chat = String(input?.sessionID ?? "").trim()
      if (chat && output && typeof output === "object") {
        output.headers ??= {}
        output.headers[CHAT_HEADER] = chat
      }
    },

    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: NPM,
        api: BASE,
        models: {},
      }
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: "api",
          label: "邮箱密码",
          labels: { en: "Email & password" },
          placeholder: "app.infinall.ai 的登录邮箱和密码",
          prompts: PROMPTS,
          authorize: async (inputs = {}, { signal } = {}) => {
            let email
            let password
            try {
              email = normalizeEmail(inputs.email)
              password = normalizePassword(inputs.password)
            } catch (err) {
              return { type: "failed", error: err.message }
            }
            // The login IS the sign-in: it hands back a refresh_token of
            // this plugin's own, so the browser's session is left alone.
            // Nothing else is read here — the catalog is a separate call
            // (the models hook), and a slow or throttled one must not fail
            // a login whose cookie has already been set.
            let refresh
            let access
            try {
              ;({ refresh, access } = await signIn({ email, password, signal }))
            } catch (err) {
              return { type: "failed", error: err.message }
            }
            return keep({ email, refresh, access, signal })
          },
        },
        CODE_METHOD,
      ],

      // Unlike loader, magpie passes the stored auth snapshot to refresh.
      refresh: async (auth, provider, { signal } = {}) => {
        const got = await makeSession(() => auth, { signal }).renew()
        if (!got) return undefined
        return {
          refresh: got.refresh,
          access: got.access,
          expires: got.expires,
          type: "oauth",
        }
      },

      // loader gives magpie the account's translation layer as its base
      // and the fetch that signs and translates every request.
      loader: async (getAuth, provider, { signal } = {}) => {
        const session = sessionFor(getAuth, { signal })
        return {
          apiKey: "",
          baseURL: BASE,
          fetch: async (input, init = {}) => signedFetch(input, init, session, conversations),
        }
      },

      // The account's own numbers: how much credit it has, and a button to
      // read the catalogs again.
      usage: async (getAuth, provider, { signal } = {}) => {
        const auth = (await getAuth()) ?? {}
        const account = accountOfAuth(auth) || PROVIDER_NAME
        const actions = [{ id: SCAN_ACTION, label: SCAN_LABEL }]
        const session = sessionFor(getAuth, { signal })
        try {
          const { access } = await session.now()
          const credits = await fetchCredits({ access, signal })
          const result = { user: account, actions }
          if (credits.balance !== undefined) {
            // the card reads balance (a string) and windows: a field by any
            // other name is dropped, and an account with no window that
            // tells a share is one routing knows nothing about
            result.balance = `${credits.balance.toLocaleString("zh-CN")} credits`
            const granted = await fetchGranted({ access, signal })
            const window = creditWindow({ balance: credits.balance, granted })
            if (window) result.windows = [window]
          }
          if (credits.error) result.error = credits.error
          return result
        } catch (err) {
          // say signIn only when the account really was turned away; a
          // network failure or 5xx is not a sign-in problem
          const result = { error: err.message, actions }
          if (err.signIn === "expired") result.signIn = "expired"
          return result
        }
      },

      action: async (getAuth, provider, { id, signal } = {}) => {
        if (id !== SCAN_ACTION) throw new Error(`不认识的操作：${id}`)
        const session = sessionFor(getAuth, { signal })
        const { access } = await session.now()
        const catalog = await fetchCatalog({ access, which: "chat", signal })
        const count = catalog.models.length
        const shut = catalog.models.filter(locked).length
        return { message: `账户当前列出 ${count} 个对话模型${shut ? `，其中 ${shut} 个当前套餐未解锁` : ""}` }
      },

      options: OPTIONS,
    },

    provider: {
      id: PROVIDER,
      models: async (provider, { auth, signal } = {}) => {
        const account = accountOfAuth(auth) || PROVIDER_NAME
        // magpie renews the sign-in before it lists (its auth.refresh), so
        // the auth snapshot here already carries a fresh access. Read it
        // straight off: going through a session that renews here would
        // leave a rotated cookie stranded in memory, off the account magpie
        // keeps.
        const access = auth?.type === "oauth" ? String(auth.access ?? "").trim() : ""
        if (!access) {
          const err = new Error("这个账户没有可用的 access，请重新登录")
          err.signIn = "expired"
          throw err
        }
        const chat = await fetchCatalog({ access, which: "chat", signal })
        const records = chat.models.slice()
        if (includeImage()) {
          try {
            const image = await fetchCatalog({ access, which: "image", signal })
            records.push(...image.models.map((m) => ({ ...m, kind: "image" })))
          } catch {
            // an image catalog that isn't there: the chat models stand
          }
        }
        if (!records.length) {
          const err = new Error(`${account} 没有返回任何模型`)
          err.signIn = ""
          throw err
        }
        const models = buildModels(records, { baseURL: BASE, account })
        if (!Object.keys(models).length) {
          const err = new Error(`${account} 列出的 ${records.length} 个模型当前套餐都未解锁`)
          err.signIn = ""
          throw err
        }
        return models
      },
    },
  }
}

// SESSION_HEADERS are the affinity ids a client stamps on every request of
// one chat, most specific first: the gateway's own (it names the conversation
// even when the client sends no session id at all, pi among them), then the
// ids OpenAI clients send. A per-request id (x-client-request-id) is left
// out: it names one request, so it would key a conversation to a request that
// never comes again.
const SESSION_HEADERS = [
  CHAT_HEADER,
  "x-magpie-conversation",
  "x-magpie-session",
  "session_id",
  "x-session-id",
  "x-session-affinity",
  "x-thread-id",
  "x-conversation-id",
]

// sessionKeyOf names the chat a request belongs to. A subagent's turns are
// their own thread inside that chat — same history prefix, different agent —
// so its id is appended; without that, a subagent's turn would claim the
// parent conversation.
const SUBAGENT_HEADER = "x-magpie-subagent"

function sessionKeyOf(input, init) {
  let headers
  try {
    headers = new Headers(init?.headers ?? input?.headers ?? undefined)
  } catch {
    return ""
  }
  const read = (name) => {
    const value = headers.get(name)
    return typeof value === "string" && value.trim() ? value.trim() : ""
  }
  const chat = SESSION_HEADERS.map(read).find(Boolean)
  if (!chat) return ""
  const subagent = read(SUBAGENT_HEADER)
  return subagent ? `${chat}|${subagent}` : chat
}

// signedFetch is the account's own fetch: it translates OpenAI chat
// completions into Infinall's multipart + SSE upstream, and translates the
// stream back. An embeddings call is answered rather than forwarded — the
// upstream has no embeddings — and anything else is passed through to the
// network as-is so a real endpoint is not swallowed. A 401 the upstream
// turns away carries magpie's X-Magpie-Sign-In header, so magpie marks the
// account as needing a sign-in.
async function signedFetch(input, init, session, conversations) {
  const url = typeof input === "string" || input instanceof URL ? String(input) : String(input?.url ?? "")

  if (isChatCompletion(url)) {
    const body = typeof init?.body === "string" ? init.body : typeof input?.body === "string" ? input.body : undefined
    const parsed = jsonOf(body)
    if (!parsed) {
      return new Response(JSON.stringify({ error: { message: "请求不是有效的 JSON" } }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      })
    }
    const { access } = await session.now()
    // who the conversation belongs to, and which chat this request is a
    // turn of: magpie stamps every request of a chat with x-magpie-session,
    // and other clients send their own affinity header. Both feed the
    // conversation lookup (conversations.mjs).
    const account = await session.account().catch(() => "")
    const sessionKey = sessionKeyOf(input, init)
    try {
      return await translateCompletion({ json: parsed, access, account, sessionKey, conversations: conversations(), signal: init?.signal })
    } catch (err) {
      if (err.signIn === "expired") {
        // the access was turned away: ask magpie to renew, then try once
        // more before giving the error back
        try {
          const renewed = await session.renew()
          if (renewed?.access) {
            return await translateCompletion({ json: parsed, access: renewed.access, account, sessionKey, conversations: conversations(), signal: init?.signal })
          }
        } catch {
          // the renewal failed: hand the original error back
        }
      }
      return new Response(
        JSON.stringify({ error: { message: err.message, type: "infinall_error" } }),
        {
          status: err.status && err.status >= 400 ? err.status : 502,
          headers: err.signIn === "expired" ? { "Content-Type": "application/json", "X-Magpie-Sign-In": "expired" } : { "Content-Type": "application/json" },
        },
      )
    }
  }

  // Not a chat completion. The upstream has no embeddings endpoint, so
  // answer rather than forwarding that one; anything else the SDK asks
  // for is not one of ours to answer.
  if (isEmbeddings(url)) {
    return new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }
  return fetch(...withoutChatHeader(input, init))
}

// withoutChatHeader takes our own CHAT_HEADER off a request that is passed
// through to the network: it was only ever meant for signedFetch.
function withoutChatHeader(input, init) {
  if (input instanceof Request && input.headers.has(CHAT_HEADER)) {
    const h = new Headers(input.headers)
    h.delete(CHAT_HEADER)
    input = new Request(input, { headers: h })
  }
  if (init?.headers) {
    const h = new Headers(init.headers)
    if (h.has(CHAT_HEADER)) {
      h.delete(CHAT_HEADER)
      init = { ...init, headers: h }
    }
  }
  return [input, init]
}

export default InfinallPlugin
