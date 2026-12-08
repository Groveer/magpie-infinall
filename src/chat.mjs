// The upstream chat: multipart form, then a server-sent-event stream.
//
// POST /chat/api/chat with a multipart body (the message, the model, the
// history) answers { data: { run_id } }; GET /chat/api/runs/<run_id>/events
// then streams the answer as SSE. A chat has no OpenAI endpoint, no
// tool channel (tools are ignored) and no system role (the platform
// injects its own): the translation layer above this file copes with all
// three, and this file only speaks the upstream's own shape.

import { randomUUID } from "node:crypto"
import { BASE, CREDITS, modelsURL } from "./base.mjs"
import { CHAT_TIMEOUT, browserHeaders, errorOf, jsonOf, onceAgain, reasonOf, readLimited, readStream, request, transient } from "./http.mjs"

// multipart builds a multipart/form-data body and its Content-Type. Every
// field is sent as text, as the SPA sends them.
export function multipart(fields) {
  const boundary = `----infinall${randomUUID().replace(/-/g, "").slice(0, 12)}`
  const parts = []
  for (const [name, value] of Object.entries(fields ?? {})) {
    parts.push(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
        `${String(value ?? "")}\r\n`,
    )
  }
  parts.push(`--${boundary}--\r\n`)
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: parts.join(""),
  }
}

// sseEvents parses a server-sent-event stream into events, handing each
// to fn as it is complete (a blank line). Only `data:` lines are read;
// [DONE] ends the stream. It returns "done" once [DONE] was seen. A final
// event with no trailing blank line is flushed when the stream ends, so a
// [DONE] the upstream didn't newline still ends the run.
export function sseEvents(fn, { stop } = {}) {
  let buffer = ""
  let data = []
  let eventId = ""
  let ended = false
  const flush = () => {
    if (!data.length) return ""
    const payload = data.join("\n")
    const id = eventId
    data = []
    eventId = ""
    if (payload === "[DONE]") {
      ended = true
      return "done"
    }
    // the event's id is the cursor the upstream resumes from, so it is
    // handed over with the payload
    fn(payload, id)
    // the run can end before the connection does: the upstream replays a
    // finished run on the same stream, so once stop says so, drop the rest
    if (stop?.(payload)) {
      ended = true
      return "done"
    }
    return ""
  }
  const handle = (chunk) => {
    if (ended) return "done"
    buffer += chunk
    let at = 0
    for (;;) {
      const nl = buffer.indexOf("\n", at)
      if (nl < 0) break
      const line = buffer.slice(at, nl).replace(/\r$/, "")
      at = nl + 1
      if (!line) {
        if (flush() === "done") return "done"
        continue
      }
      const m = line.match(/^data:\s?(.*)$/)
      if (m) data.push(m[1])
      else {
        const id = line.match(/^id:\s?(.*)$/)
        if (id) eventId = id[1]
      }
    }
    buffer = ended ? "" : buffer.slice(at)
    return ended ? "done" : ""
  }
  // end closes whatever the last chunk left pending, in case the stream
  // ended on a final data line with no blank line after it. It answers
  // "done" when that pending event was [DONE].
  handle.end = () => (handle("\n") === "done" ? "done" : flush())
  return handle
}

// runChat asks one chat run and reads its stream. It calls fn for each
// event the upstream sends, as:
//   { type: "text", text }           a chunk of the answer
//   { type: "model", model }         the model the run actually routed to
//   { type: "run_end", status }      the run finished
//   { type: "error", message }       the run failed
// It resolves { status, text, model } when the stream ends.
export async function runChat({ access, message, history = [], model, title = "", timeZone = "", signal, fn } = {}) {
  const conversationId = `conversation-${randomUUID()}`
  const form = multipart({
    message: String(message ?? ""),
    conversation_id: conversationId,
    model: String(model ?? ""),
    history: JSON.stringify(history ?? []),
    doc_ids: "[]",
    user_seq: String(history.length),
    brand_id: "",
    web_search: "false",
    title: String(title ?? ""),
    time_zone: String(timeZone ?? ""),
  })

  // a 5xx here is the upstream failing to start the run, not a run: asking
  // again costs nothing, while refusing the answer costs the whole turn
  const started = await onceAgain(() =>
    request(`${BASE}/chat/api/chat`, {
      method: "POST",
      key: access,
      headers: { "Content-Type": form.contentType },
      body: form.body,
      timeout: CHAT_TIMEOUT,
      signal,
    }),
  )
  if (!started.ok) throw errorOf(started.status, started.text, "开始对话")

  const body = jsonOf(started.text)
  const runId = String(body?.data?.run_id ?? body?.run_id ?? "").trim()
  if (!runId) {
    const err = new Error(`对话没有返回 run_id：${reasonOf(started.text) || "响应不是预期的形状"}`)
    throw err
  }

  // the events cursor: an id already seen lets a dropped connection pick
  // up where it stopped instead of replaying the whole run
  const eventsURL = (after) =>
    `${BASE}/chat/api/runs/${encodeURIComponent(runId)}/events?after=${encodeURIComponent(after)}`

  let status = ""
  let routedModel = ""
  let text = ""
  let failure = ""
  let lastId = ""
  const onEvent = (payload, id) => {
    if (id) lastId = id
    const trimmed = payload.trim()
    if (!trimmed) return
    // a bare string payload is a chunk of the answer: JSON-quoted, so a
    // quote inside the text arrives escaped and has to be read back
    if (trimmed[0] === '"') {
      const said = String(jsonOf(trimmed) ?? "")
      if (said) {
        text += said
        fn?.({ type: "text", text: said })
      }
      return
    }
    if (trimmed[0] !== "{" && trimmed[0] !== "[") {
      text += trimmed
      fn?.({ type: "text", text: trimmed })
      return
    }
    const event = jsonOf(trimmed)
    if (!event || typeof event !== "object") return
    const kind = String(event.type ?? "")
    if (kind === "model") {
      routedModel = String(event.model ?? routedModel)
      fn?.({ type: "model", model: routedModel })
    } else if (kind === "text" || kind === "delta" || kind === "content") {
      const said = String(event.text ?? event.delta ?? event.content ?? "")
      if (said) {
        text += said
        fn?.({ type: "text", text: said })
      }
    } else if (kind === "run_end" || kind === "done" || kind === "end") {
      status = String(event.status ?? "ok")
      fn?.({ type: "run_end", status })
    } else if (kind === "error") {
      // the upstream's own message can carry a secret the vendor echoed;
      // redact it the way every other error path does, instead of taking
      // the raw string verbatim
      failure = reasonOf(trimmed) || "对话出错"
      fn?.({ type: "error", message: failure })
    }
  }

  // readOnce reads one connection's worth of events from the cursor given,
  // answering "done" once the run's end was seen and "" when the
  // connection stopped before it.
  const readOnce = async (after) => {
    const url = eventsURL(after)
    const signals = [AbortSignal.timeout(CHAT_TIMEOUT)]
    if (signal) signals.push(signal)
    let res
    try {
      // the run may still be starting: a 5xx on the first look is worth
      // one more, and the body of a discarded answer has to be let go of
      res = await onceAgain(async () => {
        const got = await fetch(url, {
          method: "GET",
          headers: browserHeaders(url, {
            Authorization: `Bearer ${access}`,
            Accept: "text/event-stream",
          }),
          redirect: "manual",
          signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
        })
        if (transient(got.status)) await got.body?.cancel?.().catch(() => {})
        return got
      })
    } catch (err) {
      if (signal?.aborted) throw err
      throw errorOf(0, "", "读取对话流")
    }
    if (!res.ok) {
      const said = await readLimited(res).catch(() => "")
      throw errorOf(res.status, said, "读取对话流")
    }

    // the upstream replays a run it has already finished: the same events
    // arrive again after run_end and [DONE], so stop at the run's end
    // rather than at the end of the connection — reading on doubled every
    // answer
    const handle = sseEvents(onEvent, { stop: () => Boolean(status) })
    await readStream(res, (chunk) => (handle(chunk) === "done" ? "done" : ""))
    if (handle.end() === "done" || status) return "done"
    return ""
  }

  // A connection that ends before the run's end says nothing about the
  // run: it is opened again from the last event seen. The upstream does
  // this now and then, and a half-read answer is worse than a slow one.
  let ended = ""
  for (let attempt = 0; attempt < 4 && !ended; attempt += 1) {
    if (attempt) await pause(400 * attempt, signal)
    ended = await readOnce(lastId || "0")
  }
  if (failure) {
    const err = new Error(failure)
    err.signIn = ""
    throw err
  }
  fn?.({ type: "done" })

  // The stream can end without the answer having been said (the run is
  // still going, or the connection was dropped for good). The run's own
  // record knows what it answered: read it there rather than hand the
  // caller an empty reply, which reads as a failed turn everywhere above.
  if (!text) {
    const got = await answerOfRun(access, runId, signal).catch(() => ({ content: "", status: "" }))
    if (got.content) {
      text = got.content
      fn?.({ type: "text", text: got.content })
    }
    if (!status && got.status) status = got.status
  }

  return { status: status || "ok", text, model: routedModel }
}

// pause waits, unless the caller gave up first.
const pause = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener?.("abort", () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })

// ANSWER_WAIT_MS is how long a run that said nothing on its stream is
// waited on before its record is taken as final. A long answer takes a
// minute or more to write; giving up early is what made a good answer look
// like none at all.
const ANSWER_WAIT_MS = 120_000

// answerOfRun waits for the run to finish and reads what it answered, from
// the run itself rather than from its stream. A run still going is waited
// on, not read as empty: the record ends up holding what the stream would
// have said.
async function answerOfRun(access, runId, signal, wait = ANSWER_WAIT_MS) {
  const deadline = Date.now() + wait
  let said = ""
  for (;;) {
    let state = ""
    try {
      const res = await request(`${BASE}/chat/api/runs/${encodeURIComponent(runId)}`, {
        method: "GET",
        key: access,
        signal,
      })
      if (res.ok) {
        const body = jsonOf(res.text)
        said = String(body?.content ?? body?.data?.content ?? "")
        state = String(body?.status ?? "")
        if (said) return { content: said, status: state }
        if (state === "done" || state === "error" || state === "failed") return { content: "", status: state }
      }
    } catch (err) {
      if (signal?.aborted) return { content: said, status: "" }
    }
    if (Date.now() >= deadline) return { content: said, status: "" }
    await pause(1500, signal)
  }
}

// fetchCatalog reads the models the upstream lists. which is "chat" (the
// default) or "image"; each answers a list under data.
export async function fetchCatalog({ access, which = "chat", signal } = {}) {
  const url = modelsURL(which)
  const res = await onceAgain(() =>
    request(url, {
      method: "GET",
      key: access,
      signal,
    }),
  )
  if (!res.ok) throw errorOf(res.status, res.text, "读取模型列表")
  const body = jsonOf(res.text)
  // the catalog is keyed by kind: chat lists under models, image under image
  const list = Array.isArray(body?.data) ? body.data
    : Array.isArray(body?.data?.models) ? body.data.models
    : Array.isArray(body?.models) ? body.models
    : Array.isArray(body?.image) ? body.image
    : []
  return { models: list }
}

// fetchCredits reads how much credit the account has, from its own host.
// It is a nicety the usage card shows; a failure is not an account's
// failure, and is reported as a message rather than thrown.
export async function fetchCredits({ access, signal } = {}) {
  try {
    const res = await onceAgain(() =>
      request(`${CREDITS}/api/v1/credits/balance`, {
        method: "GET",
        key: access,
        signal,
      }),
    )
    if (!res.ok) return { error: reasonOf(res.text) || `HTTP ${res.status}` }
    const body = jsonOf(res.text)
    const data = body?.data ?? body ?? {}
    // the account's balance is `total` (free + pro); the older fields are
    // read too so a tighter payload still shows something
    const amount = Number(data.total ?? data.balance ?? data.credits ?? data.amount)
    return Number.isFinite(amount) ? { balance: amount } : {}
  } catch (err) {
    return { error: err?.message ?? String(err) }
  }
}
