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
  } else if (which === "code") {
    // the email-code sign-in, as magpie runs it: authorize with the email,
    // then the callback with the code the person pasted
    const m = plugin.auth.methods.find((x) => x.type === "oauth")
    const a = await m.authorize({ email }, {})
    const out = { prompts: (m.prompts ?? []).map((p) => p.key), label: m.label }
    if (a.type === "failed") {
      out.result = "failed"
      out.error = a.error
    } else {
      Object.assign(out, { method: a.method, url: a.url, instructions: a.instructions })
      const res = await a.callback(process.env.INFINALL_CODE, {})
      out.result = res.type
      if (res.type === "failed") out.error = res.error
      else Object.assign(out, { refresh: res.refresh, access: res.access, expires: res.expires, accountId: res.accountId })
    }
    const log = await (await fetch(`${process.env.INFINALL_BASE}/__log`)).json()
    out.paths = (log.requests ?? []).map((r) => r.path)
    out.verifyBody = (log.requests ?? []).find((r) => r.path === "/api/v1/auth/verify")?.body ?? ""
    process.stdout.write(JSON.stringify(out) + "\n")
  } else if (which === "refresh") {
    const auth = { type: "oauth", refresh, access: "", expires: 0 }
    const got = await plugin.auth.refresh(auth, { id: "infinall" })
    process.stdout.write(JSON.stringify({ renewed: !!got, refresh: got?.refresh, expires: got?.expires }) + "\n")
  } else if (which === "refresh-twice") {
    // A second auth snapshot can still carry the cookie just spent.
    const auth = { type: "oauth", refresh, access: "", expires: 0 }
    const r1 = await plugin.auth.refresh(auth, { id: "infinall" })
    if (!r1) throw new Error("first renewal failed")
    const r2 = await plugin.auth.refresh({ ...auth }, { id: "infinall" })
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
    let text = ""
    let error = ""
    try {
      text = await res.text()
    } catch (err) {
      error = String(err?.message ?? err)
    }
    const log = await (await fetch(`${process.env.INFINALL_BASE}/__log`)).json()
    const chatRequest = log.requests.find((r) => r.path === "/api/v1/chat/api/chat")
    process.stdout.write(JSON.stringify({ status: res.status, text, error, chatRequest }) + "\n")
  } else if (which === "thread") {
    // Seven turns pin down which tier ties a turn to its conversation. The
    // second echoes the first turn's answer under a *different* chat id, so
    // only the transcript hash chain can match it. The third starts from one
    // message under the first chat's id, so only the chat-keyed entry can
    // match it. The fourth is another chat. The fifth is a subagent of the
    // first chat, which owns its own thread. The last two carry magpie's own
    // conversation header, which names the chat even for a client that sends
    // no session id — and outranks the one that client did send.
    const auth = { type: "oauth", refresh, access: "", expires: 0 }
    const loader = await plugin.auth.loader(async () => auth, { id: "infinall" })
    const send = (messages, headers) =>
      loader.fetch(`${process.env.INFINALL_BASE}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ model: "claude-opus-5-5", messages, stream: false }),
      }).then((res) => res.text())
    const answer = process.env.INFINALL_ANSWER ?? "Hello, world!"
    await send([{ role: "user", content: "hi" }], { "x-magpie-session": "chat-a" })
    await send(
      [
        { role: "user", content: "hi" },
        { role: "assistant", content: answer },
        { role: "user", content: "again" },
      ],
      { "x-magpie-session": "chat-a-2" },
    )
    await send([{ role: "user", content: "carry on" }], { "x-magpie-session": "chat-a" })
    await send([{ role: "user", content: "hi" }], { "x-magpie-session": "chat-b" })
    await send([{ role: "user", content: "hi" }], { "x-magpie-session": "chat-a", "x-magpie-subagent": "sub-1" })
    await send([{ role: "user", content: "solo" }], { "x-magpie-conversation": "magpie-xyz", "x-magpie-session": "chat-c" })
    await send([{ role: "user", content: "solo again" }], { "x-magpie-conversation": "magpie-xyz", "x-magpie-session": "chat-c-2" })
    const log = await (await fetch(`${process.env.INFINALL_BASE}/__log`)).json()
    const ids = (log.requests ?? [])
      .filter((r) => r.path === "/api/v1/chat/api/chat")
      .map((r) => /name="conversation_id"\r\n\r\n([^\r]*)/.exec(r.body ?? "")?.[1] ?? "")
    process.stdout.write(JSON.stringify({ ids }) + "\n")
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
    const got = await plugin.auth.refresh(auth0, { id: "infinall" })
    const auth = { ...auth0, ...got }
    const models = await plugin.provider.models({ id: "infinall" }, { auth })
    process.stdout.write(JSON.stringify({ models }) + "\n")
  } else {
    throw new Error(`unknown step ${which}`)
  }
} catch (err) {
  fail(which, err)
}
