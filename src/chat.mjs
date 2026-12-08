// The upstream chat: a multipart form, then the run's own record.
//
// POST /chat/api/chat with a multipart body (the message, the model, the
// history) answers { run_id }, and the answer is then read from
// GET /chat/api/runs/<run_id>, whose content grows as the run writes. A
// chat has no OpenAI endpoint, no tool channel (tools are ignored) and no
// system role (the platform injects its own): the translation layer above
// this file copes with all three, and this file only speaks the upstream's
// own shape.

import { randomUUID } from "node:crypto"
import { BASE, CREDITS, modelsURL } from "./base.mjs"
import { CHAT_TIMEOUT, errorOf, jsonOf, onceAgain, reasonOf, request, waitFor } from "./http.mjs"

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

// runChat asks one chat run and follows it through the run's own record.
//
// The event stream is not how an answer is read: on a long reply the
// connection drops after about half a minute — a context event, the model,
// a ping, then close — while the run goes on writing, and a finished run is
// replayed in full. The record grows steadily instead, so it is polled and
// only the part not handed on yet is passed along.
//
// It calls fn as:
//   { type: "text", text }          the part of the answer not yet handed on
//   { type: "model", model }        the model the run routed to, once known
//   { type: "run_end", status }     the run finished, with the record's status
//   { type: "done" }                the reading is over
// conversationId names the upstream conversation the run belongs to. The
// caller keeps one id for the whole chat (conversations.mjs): a fresh id per
// run made every turn a new conversation in the app, and opening
// conversations is what the account's budget is counted against.
//
// It resolves { status, text, model } when the run is done, and throws when
// the run failed.
export async function runChat({ access, message, history = [], model, title = "", timeZone = "", conversationId = "", signal, fn } = {}) {
  const form = multipart({
    message: String(message ?? ""),
    conversation_id: String(conversationId || `conversation-${randomUUID()}`),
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

  let text = ""
  let routedModel = ""
  let status = ""
  const deadline = Date.now() + RUN_WAIT_MS
  let step = 0
  for (;;) {
    const record = await readRun(access, runId, signal)
    // a look that was turned away for asking too often is not a failure of
    // the run: the service said how long to wait, so wait and look again
    if (record.throttled) {
      await pause(record.wait, signal)
      continue
    }
    if (record.model && record.model !== routedModel) {
      routedModel = record.model
      fn?.({ type: "model", model: routedModel })
    }
    // the record is the answer written so far: hand on only what is new
    if (record.content.length > text.length && record.content.startsWith(text)) {
      const delta = record.content.slice(text.length)
      text = record.content
      fn?.({ type: "text", text: delta })
    } else if (record.content && !record.content.startsWith(text)) {
      // the run rewrote what it had said: the record is what it said, so
      // take it whole rather than keep text it has since replaced
      text = record.content
    }
    status = record.status
    if (status === "error" || status === "failed") {
      const err = new Error(record.error || `对话出错（run 状态：${status}）`)
      err.signIn = ""
      throw err
    }
    if (status === "done" || Date.now() >= deadline) break
    await pause(RUN_STEPS[Math.min(step, RUN_STEPS.length - 1)], signal)
    step += 1
  }
  fn?.({ type: "run_end", status: status || "ok" })
  fn?.({ type: "done" })
  return { status: status || "ok", text, model: routedModel }
}

// readRun reads what the run has said so far. Its content is a prefix of
// the answer as it is being written, and its status says whether the run
// is still going.
async function readRun(access, runId, signal) {
  const res = await onceAgain(() =>
    request(`${BASE}/chat/api/runs/${encodeURIComponent(runId)}`, {
      method: "GET",
      key: access,
      signal,
    }),
    // the loop above does the waiting for a 429, so it is handed back as-is
    { retryThrottle: false },
  )
  if (res.status === 429) {
    // asking again too soon only spends more of the budget: the wait the
    // service named is handed up to the loop, which looks again after it
    return { throttled: true, wait: waitFor(res), content: "", status: "", model: "", error: "" }
  }
  if (!res.ok) throw errorOf(res.status, res.text, "读取对话状态")
  const body = jsonOf(res.text) ?? {}
  const data = body.data ?? body
  return {
    content: String(data.content ?? ""),
    status: String(data.status ?? ""),
    model: String(data.model ?? ""),
    error: String(data.error ?? data.error_message ?? ""),
  }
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

// RUN_WAIT_MS is how long a run is followed before the record is taken as
// final. A long answer takes minutes to write; giving up early is what made
// a good answer look like none at all.
const RUN_WAIT_MS = 280_000

// RUN_STEPS is how long to wait between looks at the record: close together
// at first, so a short answer shows at once, then a steady beat that reads
// as streaming without spending the account's request budget — the service
// allows a hundred requests a minute and the same budget is shared with the
// app open in a browser tab.
const RUN_STEPS = [250, 300, 400, 500, 700, 1000, 1500, 2000]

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
