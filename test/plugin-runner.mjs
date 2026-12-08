// The child the plugin tests spawn: it imports the plugin against one mock
// (the env vars are set before the plugin's constants are read), runs the
// step the test named, and prints one JSON line with the result.
import process from "node:process"

const which = process.argv[2]
const refresh = process.env.INFINALL_REFRESH
const email = process.env.INFINALL_EMAIL
const password = process.env.INFINALL_PASSWORD
const { InfinallPlugin } = await import("../src/index.mjs")

const plugin = await InfinallPlugin({}, {})

const fail = (where, err) => {
  process.stdout.write(
    JSON.stringify({ where, error: String(err?.message ?? err), ...(err?.stack ? { stack: String(err.stack) } : {}) }) + "\n",
  )
  process.exit(1)
}

try {
  if (which === "load") {
    const cfg = {}
    await plugin.config(cfg)
    const res = await plugin.auth.methods[0].authorize({ email, password }, {})
    const out = {
      provider: plugin.provider.id,
      name: cfg.provider.infinall.name,
      method: plugin.auth.methods[0].type,
      authorize: res.type,
      ...(res.type === "failed" ? { authorizeError: res.error } : { access: res.access, expires: res.expires }),
    }
    if (res.type === "success") {
      const auth = { type: "oauth", refresh: res.refresh, access: res.access, expires: res.expires }
      out.models = await plugin.provider.models({ id: "infinall" }, { auth })
    }
    process.stdout.write(JSON.stringify(out) + "\n")
  } else if (which === "authorize-only") {
    // the sign-in alone, then the mock's request log: the login sets a
    // cookie and the refresh turns it into an access, so the login must
    // not depend on any other read (a slow catalog would fail the login
    // with the cookie already set).
    const res = await plugin.auth.methods[0].authorize({ email, password }, {})
    const log = await (await fetch(`${process.env.INFINALL_BASE}/__log`)).json()
    process.stdout.write(
      JSON.stringify({
        authorize: res.type,
        ...(res.type === "failed" ? { authorizeError: res.error } : { refresh: res.refresh, access: res.access }),
        paths: (log.requests ?? []).map((r) => r.path),
      }) + "\n",
    )
  } else if (which === "refresh") {
    const auth = { type: "oauth", refresh, access: "", expires: 0 }
    const got = await plugin.auth.refresh(async () => auth, { id: "infinall" })
    process.stdout.write(JSON.stringify({ renewed: !!got, refresh: got?.refresh, expires: got?.expires }) + "\n")
  } else if (which === "refresh-twice") {
    // magpie never re-saves the rotated value in the retry path: the session
    // (keyed by the getAuth function) keeps it in memory. Two renewals on
    // the SAME getAuth share one session, so the second must go through with
    // the rotated cookie — a mock that takes only the rotated value 401s a
    // stale one.
    const auth = { type: "oauth", refresh, access: "", expires: 0 }
    const getAuth = async () => auth
    const r1 = await plugin.auth.refresh(getAuth, { id: "infinall" })
    if (!r1) throw new Error("first renewal failed")
    const r2 = await plugin.auth.refresh(getAuth, { id: "infinall" })
    if (!r2) throw new Error("second renewal failed")
    process.stdout.write(JSON.stringify({ renewed: !!r2, refresh: r2?.refresh }) + "\n")
  } else if (which === "chat") {
    const auth = { type: "oauth", refresh, access: "", expires: 0 }
    const loader = await plugin.auth.loader(async () => auth, { id: "infinall" })
    const res = await loader.fetch(`${process.env.INFINALL_BASE}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }], stream: true }),
    })
    // a stream that breaks mid-answer throws here, as it does for magpie
    let text = ""
    let error = ""
    try {
      text = await res.text()
    } catch (err) {
      error = err?.message ?? String(err)
    }
    process.stdout.write(JSON.stringify({ status: res.status, text, error }) + "\n")
  } else if (which === "tools") {
    // one tool offered, streamed: the fenced call the model writes has to
    // come back as an OpenAI tool_call delta, not as answer text
    const auth = { type: "oauth", refresh, access: "", expires: 0 }
    const loader = await plugin.auth.loader(async () => auth, { id: "infinall" })
    const res = await loader.fetch(`${process.env.INFINALL_BASE}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-opus-5-5",
        stream: true,
        messages: [{ role: "user", content: "Read /etc/hostname" }],
        tools: [
          {
            type: "function",
            function: {
              name: "read_file",
              description: "Read a file from the user's machine",
              parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
            },
          },
        ],
      }),
    })
    const text = await res.text()
    const log = await (await fetch(`${process.env.INFINALL_BASE}/__log`)).json()
    const chatRequest = log.requests.find((r) => r.path === "/api/v1/chat/api/chat")
    process.stdout.write(JSON.stringify({ status: res.status, text, chatRequest }) + "\n")
  } else if (which === "multipart") {
    const auth = { type: "oauth", refresh, access: "", expires: 0 }
    const loader = await plugin.auth.loader(async () => auth, { id: "infinall" })
    await loader.fetch(`${process.env.INFINALL_BASE}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hello" }], stream: false }),
    })
    const log = await (await fetch(`${process.env.INFINALL_BASE}/__log`)).json()
    const chatRequest = log.requests.find((r) => r.path === "/api/v1/chat/api/chat")
    process.stdout.write(JSON.stringify({ chatRequest }) + "\n")
  } else if (which === "stale-cookie") {
    // magpie hands every hook its own getAuth closure, so the second call
    // site is given the cookie the first one already spent: it must not
    // spend it again, or the upstream kills the account
    const { makeSession } = await import("../src/session.mjs")
    const auth = { type: "oauth", refresh, access: "", expires: 0 }
    const first = makeSession(async () => auth)
    const a = await first.renew()
    const second = makeSession(async () => auth)
    const b = await second.renew()
    const log = await (await fetch(`${process.env.INFINALL_BASE}/__log`)).json()
    process.stdout.write(
      JSON.stringify({
        first: a?.refresh,
        second: b?.refresh,
        refreshes: (log.requests ?? []).filter((r) => r.path === "/api/v1/auth/refresh").length,
      }) + "\n",
    )
  } else if (which === "usage") {
    const auth = { type: "oauth", refresh, access: "", expires: 0 }
    const usage = await plugin.auth.usage(async () => auth, { id: "infinall" })
    process.stdout.write(JSON.stringify({ usage }) + "\n")
  } else if (which === "image") {
    // magpie renews the account before it lists models: simulate that by
    // calling auth.refresh first, then models with the renewed snapshot
    const auth0 = { type: "oauth", refresh, access: "", expires: 0 }
    const got = await plugin.auth.refresh(async () => auth0, { id: "infinall" })
    const auth = { ...auth0, ...got }
    const models = await plugin.provider.models({ id: "infinall" }, { auth })
    process.stdout.write(JSON.stringify({ models }) + "\n")
  } else {
    throw new Error(`unknown step ${which}`)
  }
} catch (err) {
  fail(which, err)
}
