// The Infinall provider for magpie.
//
// One account is one refresh_token cookie on app.infinall.ai. There is no
// OAuth callback to sit and wait for and no per-account path to sign up by
// hand: a person signs in to Infinall in their browser, copies the
// refresh_token cookie, and pastes it into magpie's login. The plugin
// refreshes it into a short-lived access JWT and keeps it renewed as
// magpie's own auth.refresh does, and speaks for the account through its
// own translation layer (OpenAI in, Infinall multipart + SSE out).

import { BASE, NPM, PROVIDER, PROVIDER_NAME, accountOfAuth, metadataOf, normalizeRefresh } from "./base.mjs"
import { jsonOf } from "./http.mjs"
import { makeSession } from "./session.mjs"
import { fetchCatalog, fetchCredits } from "./chat.mjs"
import { buildModels } from "./models.mjs"
import { isChatCompletion, isEmbeddings, translateCompletion } from "./translate.mjs"

// OPTIONS are the switches magpie shows for this provider.
const OPTIONS = [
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

const PROMPTS = [
  {
    type: "password",
    key: "refreshToken",
    message: "refresh_token cookie",
    messages: { en: "refresh_token cookie" },
    placeholder: "从浏览器里 app.infinall.ai 的 cookie 复制",
    validate: (value) => {
      try {
        normalizeRefresh(value)
        return undefined
      } catch (err) {
        return err.message
      }
    },
  },
]

export const InfinallPlugin = async (input = {}, options = {}) => {
  const option = (key, fallback) => {
    const value = input?.magpie?.option?.(PROVIDER, key)
    return typeof value === "boolean" ? value : fallback
  }
  const includeImage = () => option("include-image-models", options["include-image-models"] ?? true)

  // The loader is run once per sign-in and holds the account's session, so
  // a renewal magpie's auth.refresh asked for and the account's own fetch
  // ask for share the one in memory.
  const sessions = new WeakMap()

  const sessionFor = (getAuth, extra = {}) => {
    if (!sessions.has(getAuth)) sessions.set(getAuth, makeSession(getAuth, extra))
    return sessions.get(getAuth)
  }

  return {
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
          label: "refresh_token",
          labels: { en: "refresh_token" },
          placeholder: "粘贴浏览器里 app.infinall.ai 的 refresh_token cookie",
          prompts: PROMPTS,
          authorize: async (inputs = {}, { signal } = {}) => {
            let refresh
            try {
              refresh = normalizeRefresh(inputs.refreshToken ?? inputs.refresh_token ?? inputs.token ?? "")
            } catch (err) {
              return { type: "failed", error: err.message }
            }
            // read the token in once: what it gives stands, and the catalog
            // the account answers says the cookie is good
            const held = { type: "oauth", refresh, access: "", expires: 0 }
            const session = makeSession(() => held, { signal })
            let access
            let expires
            try {
              const got = await session.now()
              access = got.access
              expires = got.expires
              // the refresh call may have rotated the cookie: keep the
              // new value, or magpie saves the stale one
              if (got.refresh) refresh = got.refresh
            } catch (err) {
              return { type: "failed", error: err.message }
            }
            // The refresh call IS the sign-in: it spent the pasted cookie
            // and handed back a live access plus the rotated value. The
            // catalog is a separate read and must not decide this — a slow
            // or throttled /chat/api/models would fail the login after the
            // cookie was already spent, so the user pasting the same value
            // again gets "expired", which is really a sign-in that stuck.
            // magpie lists the models through the models hook right after.
            return {
              type: "success",
              refresh,
              access,
              expires,
              accountId: "infinall",
              metadata: metadataOf({ accountId: "infinall" }),
            }
          },
        },
      ],

      // magpie renews the sign-in before the access is due: the refresh
      // call, the account's fetch and any 401 the upstream turns away all
      // share the session the loader holds.
      refresh: async (getAuth, provider, { signal } = {}) => {
        const session = sessionFor(getAuth, { signal })
        const got = await session.renew()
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
          fetch: async (input, init = {}) => signedFetch(input, init, session),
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
          if (credits.balance !== undefined) result.credits = String(credits.balance)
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
        return { message: `账户当前列出 ${count} 个对话模型` }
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
        return buildModels(records, { baseURL: BASE, account })
      },
    },
  }
}

// signedFetch is the account's own fetch: it translates OpenAI chat
// completions into Infinall's multipart + SSE upstream, and translates the
// stream back. An embeddings call is answered rather than forwarded — the
// upstream has no embeddings — and anything else is passed through to the
// network as-is so a real endpoint is not swallowed. A 401 the upstream
// turns away carries magpie's X-Magpie-Sign-In header, so magpie marks the
// account as needing a sign-in.
async function signedFetch(input, init, session) {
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
    try {
      return await translateCompletion({ json: parsed, access, signal: init?.signal })
    } catch (err) {
      if (err.signIn === "expired") {
        // the access was turned away: ask magpie to renew, then try once
        // more before giving the error back
        try {
          const renewed = await session.renew()
          if (renewed?.access) {
            return await translateCompletion({ json: parsed, access: renewed.access, signal: init?.signal })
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
  return fetch(input, init)
}

export default InfinallPlugin
