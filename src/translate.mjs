// The OpenAI <-> Infinall translation layer.
//
// magpie's request layer speaks OpenAI chat completions to the plugin's
// loader.fetch. Infinall speaks multipart + SSE. This file translates:
//
//   messages/tools/max_tokens/...  ->  multipart fields + a tool preamble
//   SSE text/model/context/run_end ->  an OpenAI chat.completions stream
//                                      (chunk deltas, tool_calls, finish)
//
// Infinall has no native tool channel: tools are ignored upstream. The
// translation instead asks the model to write ```tool_call``` blocks in
// its answer and parses them out into OpenAI tool_calls (the same shim
// the infinall-bridge uses). The preamble is folded into the message and
// stripped from the answer.
//
// The answer is streamed to magpie as it arrives: text goes out with the
// run's own events, holding back only a ```tool_call fence, which is not
// text but a call and is delivered as one when it closes. An answer that
// is a long document would otherwise appear all at once, a minute later,
// and read as no answer at all.
//
// The system message and the tool preamble are folded into the message
// that is sent, never into the history: OpenAI resends the system prompt
// and the tools on every request, so the upstream reads them from the
// current turn alone.

import { randomUUID } from "node:crypto"
import { PROVIDER } from "./base.mjs"
import { runChat } from "./chat.mjs"

// ---- message folding ---------------------------------------------------------

// splitMessages folds the system message into the last user turn and
// renders assistant tool_calls / tool results the way the upstream can
// read them, returning the fields a chat request carries:
//   { message, history, title }
//
// The platform ignores system messages, so the system (and the tool
// preamble) are folded into the message that is sent. Assistant messages
// are rendered back as "[Tool call: …]"; tool results as "[Tool result
// from NAME]: …", which the upstream reads as user text.
export function splitMessages(messages = [], toolPreamble = "") {
  const list = Array.isArray(messages) ? messages : []
  let system = ""
  const turns = []

  for (const m of list) {
    const role = String(m?.role ?? "")
    const content = m?.content ?? ""
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((p) => (p?.type === "text" ? p.text ?? "" : p?.text ?? "")).join("")
          : ""
    if (role === "system") {
      system = [system, text].filter(Boolean).join("\n")
      continue
    }
    if (role === "user") {
      turns.push({ role: "user", content: text })
      continue
    }
    if (role === "assistant") {
      const calls = Array.isArray(m?.tool_calls) ? m.tool_calls : []
      let rendered = text
      for (const call of calls) {
        const name = String(call?.function?.name ?? call?.name ?? "tool")
        const args = String(call?.function?.arguments ?? call?.arguments ?? "{}")
        rendered += `\n[Tool call: ${name} with arguments ${args}]`
      }
      turns.push({ role: "assistant", content: rendered })
      continue
    }
    if (role === "tool") {
      turns.push({ role: "user", content: `[Tool result from ${m?.name ?? "tool"}]: ${text}` })
      continue
    }
  }

  const prefix = [system, toolPreamble].filter(Boolean).join("\n\n")
  const last = turns[turns.length - 1]
  let message = ""
  if (last && last.role === "user") {
    message = prefix ? `${prefix}\n\n${last.content}` : last.content
  } else if (last) {
    // no user turn at the end (a chat that ends on an assistant): the
    // upstream wants a user message, so send the system as one
    message = prefix || "Continue."
  } else {
    message = prefix || "Hello."
  }
  const history = last ? turns.slice(0, -1) : turns
  const titleSource = (history.find((h) => h.role === "user")?.content ?? message ?? "").replace(/\s+/g, " ").trim()
  return {
    message,
    history,
    title: titleSource.slice(0, 60),
  }
}

// ---- the tool-call shim ------------------------------------------------------

// buildToolPreamble is what tells the model to write tool calls as
// fenced blocks: the upstream has no tool channel, so the translation
// asks for them in-band. It has to be emphatic: a model in this product
// otherwise answers "I have no tools in this chat" and stops there.
export function buildToolPreamble(tools = [], toolChoice) {
  if (!Array.isArray(tools) || !tools.length) return ""
  const defs = tools
    .map((t) => {
      const name = String(t?.function?.name ?? t?.name ?? "")
      const desc = String(t?.function?.description ?? t?.description ?? "")
      const params = t?.function?.parameters ?? t?.parameters ?? { type: "object", properties: {} }
      const schema = { type: params?.type ?? "object", properties: params?.properties ?? {}, ...(params?.required ? { required: params.required } : {}) }
      return `- ${name}: ${desc}  (parameters: ${JSON.stringify(schema)})`
    })
    .join("\n")
  const forced =
    toolChoice && toolChoice !== "auto" && toolChoice !== "none"
      ? ` This request requires it: call ${typeof toolChoice === "object" ? toolChoice.function?.name ?? "a tool" : String(toolChoice)} now, before any other text.`
      : ""
  return [
    "[tool protocol] You are running inside a client that executes tools FOR you. Your own code cannot touch the machine, but the client can, and it will: when you emit a tool call block the client runs that tool and sends the result back as the next message.",
    "",
    "Tools available to you:",
    defs,
    "",
    "To call one, end your reply with a fenced block in exactly this shape:",
    "```tool_call",
    '{"name":"<tool_name>","arguments":{<arguments>}}',
    "```",
    "",
    "Rules:",
    "- Emitting that block IS calling the tool. Never reply that you cannot read files, run commands, browse, or reach the user's machine, and never ask the user to do it by hand: you can, through the client.",
    "- Any prose you want goes before the block; the block is the last thing in the reply.",
    "- One JSON object per block, with the exact tool name and every required argument. Several blocks are allowed.",
    "- After a tool result arrives, keep going: call another tool or give the final answer." + forced,
  ].join("\n")
}

// parseToolCalls splits tool_call blocks out of a model's answer, returning
// the clean text and the calls it made. It supports several blocks and, as
// a fallback, an answer that is itself one JSON object.
export function parseToolCalls(text = "", toolNames = []) {
  const source = String(text ?? "")
  const names = new Set(toolNames)
  const calls = []
  let clean = source
  for (const m of source.matchAll(/```tool_call\n?([\s\S]*?)```/g)) {
    const raw = m[1].trim()
    clean = clean.slice(0, m.index) + clean.slice(m.index + m[0].length)
    if (!raw) continue
    try {
      const parsed = JSON.parse(raw)
      const name = String(parsed?.name ?? "")
      const args = parsed?.arguments ?? {}
      if (name && (names.size === 0 || names.has(name))) {
        calls.push({ name, arguments: typeof args === "string" ? args : JSON.stringify(args) })
      } else {
        clean += `\n${raw}`
      }
    } catch {
      // not JSON: keep it as text
      clean += `\n${raw}`
    }
  }
  if (!calls.length) {
    const trimmed = source.trim()
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed)
        const name = String(parsed?.name ?? "")
        if (name && (names.size === 0 || names.has(name))) {
          const args = parsed?.arguments ?? {}
          calls.push({ name, arguments: typeof args === "string" ? args : JSON.stringify(args) })
          clean = ""
        }
      } catch {
        // not one
      }
    }
  }
  return { text: clean.trim(), calls }
}

// openaiToolCalls renders parsed calls in OpenAI's tool_calls shape, with
// ids the SDK expects.
export function openaiToolCalls(calls = []) {
  return calls.map((c) => ({
    id: `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
    type: "function",
    function: { name: c.name, arguments: String(c.arguments ?? "{}") },
  }))
}

// isChatCompletion says whether the request is a chat completion (vs an
// embeddings request, which the plugin answers empty rather than
// forwarding: the upstream has no embeddings).
export function isChatCompletion(url = "") {
  return /\/chat\/completions\/?$/.test(String(url ?? ""))
}

// isEmbeddings says whether the request is an embeddings call. The upstream
// has no such endpoint, so the fetch layer answers it rather than
// forwarding — but only this one; any other path is not ours to answer.
export function isEmbeddings(url = "") {
  return /\/embeddings\/?$/.test(String(url ?? ""))
}

// ---- model id translation ----------------------------------------------------

// upstreamId is the model id magpie sends, mapped to the one the upstream
// knows. Infinall's own catalog ids are the upstream's; short aliases are
// kept for people who typed a model before the catalog grew.
export function upstreamId(modelId = "") {
  const id = String(modelId ?? "").trim()
  if (!id) return ""
  const known = {
    "claude-opus": "claude-opus-5-5",
    "claude-sonnet": "claude-sonnet-5-5",
    "claude-fable": "claude-fable-5-2",
    "gpt-astra": "gpt-6.2-astra",
    "gpt-sol": "gpt-6.2-sol",
    glm: "FW-GLM-5.3",
    kimi: "Kimi-K3.1-Pro",
  }
  if (known[id]) return known[id]
  if (/^(claude-|gpt-|FW-GLM|Kimi-)/.test(id)) return id
  return id
}

// ---- the OpenAI stream the translation hands magpie --------------------------

// streamChunk is one OpenAI chat.completions chunk, the shape the SDK
// reads. id is the run's id, model the one routed to.
export function streamChunk(id, model, { delta = {}, finish = "" } = {}) {
  const choice = { index: 0 }
  if (Object.keys(delta).length) choice.delta = delta
  if (finish) choice.finish_reason = finish
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [choice],
  }
}

// ---- entry point: translate one OpenAI completion ----------------------------

// translateCompletion runs one chat completion: it takes the parsed OpenAI
// request, the account's access token, and hands back a Response in
// OpenAI's chat completion stream shape (a stream when the request asked
// for one, a single JSON body when it didn't).
export async function translateCompletion({ json = {}, access, signal } = {}) {
  const wantStream = json.stream === true
  const modelId = upstreamId(String(json.model ?? ""))
  const rawTools = Array.isArray(json.tools) ? json.tools : []
  const toolChoice = json.tool_choice ?? json.toolChoice
  // tool_choice "none" forbids tool calls, so don't coach them into the
  // answer or look for them — the caller asked for none.
  const tools = toolChoice === "none" ? [] : rawTools
  const toolPreamble = buildToolPreamble(tools, toolChoice)
  const toolNames = tools.map((t) => String(t?.function?.name ?? t?.name ?? "")).filter(Boolean)
  const { message, history, title } = splitMessages(json.messages ?? [], toolPreamble)

  const id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`
  let routed = ""
  let status = ""
  let text = ""

  const model = () => routed || modelId || json.model || "infinall"
  const chunkLine = (delta, finish = "") =>
    `data: ${JSON.stringify(streamChunk(id, model(), { delta, finish }))}\n\n`
  const emptyAnswer = () => {
    const err = new Error(
      `模型 ${model()} 这次没有返回任何内容（run 状态：${status || "未知"}），可以重试或换一个模型`,
    )
    err.signIn = ""
    return err
  }

  // The stream handed to the client, written to as the answer arrives. An
  // answer held back until the run ended took over a minute to appear on a
  // long reply, and read as no answer at all.
  const encoder = new TextEncoder()
  let controller = null
  let closed = false
  const out = new ReadableStream({
    start(c) {
      controller = c
    },
  })
  const write = (delta, finish = "") => {
    if (!controller || closed) return
    controller.enqueue(encoder.encode(chunkLine(delta, finish)))
  }
  const endOut = () => {
    if (!controller || closed) return
    closed = true
    controller.enqueue(encoder.encode("data: [DONE]\n\n"))
    controller.close()
  }
  const failOut = (err) => {
    if (!controller || closed) return
    closed = true
    controller.error(err)
  }
  // the client's first chunk says who is answering, before anything else
  write({ role: "assistant", content: "" })

  // A ```tool_call fence is not text: it is the call itself, so it is held
  // back while it arrives and delivered as a tool_call delta once it
  // closes. Only that marker is special — any other fence (html, svg,
  // bash) streams through as text, which matters for an answer that is
  // mostly one, and for one that is a long document.
  const MARKER = "```tool_call"
  let pending = ""
  let inFence = false
  let fenceText = ""
  let callIndex = 0

  const sendCalls = (calls) => {
    for (const call of openaiToolCalls(calls)) {
      write({
        tool_calls: [
          {
            index: callIndex,
            id: call.id,
            type: "function",
            function: call.function,
          },
        ],
      })
      callIndex += 1
    }
  }
  // the upstream says a few characters at a time: they are gathered into
  // a chunk worth sending rather than one event per two characters
  const FLUSH_AT = 60
  let outBuf = ""
  const flushText = () => {
    if (!outBuf) return
    write({ content: outBuf })
    outBuf = ""
  }
  const emitText = (said) => {
    if (!said) return
    outBuf += said
    if (outBuf.length >= FLUSH_AT) flushText()
  }

  // drain lets out of the tail whatever is settled, holding back only what
  // could still turn out to be the fence marker — and, inside a fence,
  // everything until it closes.
  const drain = (last = false) => {
    for (;;) {
      if (inFence) {
        const at = pending.indexOf("```")
        if (at < 0) {
          fenceText += pending
          pending = ""
          return
        }
        fenceText += pending.slice(0, at)
        pending = pending.slice(at + 3)
        inFence = false
        const source = `${MARKER}\n${fenceText}\n\`\`\``
        const parsed = parseToolCalls(source, toolNames)
        if (parsed.calls.length) sendCalls(parsed.calls)
        else emitText(source)
        fenceText = ""
        continue
      }
      const at = pending.indexOf("```")
      if (at < 0) {
        let cut = pending.length
        if (!last) {
          // a tail that is a prefix of the marker may still become one
          for (let k = Math.min(pending.length, MARKER.length); k > 0; k -= 1) {
            if (MARKER.startsWith(pending.slice(pending.length - k))) {
              cut = pending.length - k
              break
            }
          }
        }
        emitText(pending.slice(0, cut))
        pending = pending.slice(cut)
        return
      }
      emitText(pending.slice(0, at))
      pending = pending.slice(at)
      if (pending.length < MARKER.length) {
        if (MARKER.startsWith(pending)) return
        emitText(pending.slice(0, 3))
        pending = pending.slice(3)
        continue
      }
      if (pending.startsWith(MARKER)) {
        inFence = true
        pending = pending.slice(MARKER.length)
        continue
      }
      emitText(pending.slice(0, 3))
      pending = pending.slice(3)
    }
  }

  let said = false
  let firstSeen
  const seen = new Promise((resolve) => {
    firstSeen = resolve
  })

  const task = runChat({
    access,
    message,
    history,
    model: modelId,
    title,
    timeZone: "",
    signal,
    fn: (event) => {
      // the run's first word turns it into a stream: the client is handed
      // a body at once instead of after the answer, which on a long reply
      // is a minute later and reads as nothing at all
      if (!said) {
        said = true
        firstSeen()
      }
      if (event.type === "text") {
        text += event.text
        if (wantStream) {
          pending += event.text
          drain()
        }
      } else if (event.type === "model") {
        routed = event.model
      } else if (event.type === "run_end") {
        status = event.status
      }
    },
  })

  // a run that ended before it said anything: finish here, where a failure
  // is still a status the caller can act on rather than a broken stream
  const early = await Promise.race([
    seen.then(() => "first"),
    task.then(
      () => "end",
      () => "end",
    ),
  ])

  if (early === "end") {
    await task // a failure here belongs to the caller, not to the stream
    const parsed = parseToolCalls(text, toolNames)
    if (!parsed.calls.length && !parsed.text.trim()) throw emptyAnswer()

    if (!wantStream) {
      return new Response(
        JSON.stringify({
          id,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: model(),
          provider: PROVIDER,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: parsed.text,
                ...(parsed.calls.length ? { tool_calls: openaiToolCalls(parsed.calls) } : {}),
              },
              finish_reason: parsed.calls.length ? "tool_calls" : "stop",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }

    const lines = [chunkLine({ role: "assistant", content: "" })]
    for (const part of parsed.text.match(/[\s\S]{1,512}/g) ?? []) {
      lines.push(chunkLine({ content: part }))
    }
    openaiToolCalls(parsed.calls).forEach((call, i) => {
      lines.push(
        chunkLine({
          tool_calls: [{ index: i, id: call.id, type: "function", function: call.function }],
        }),
      )
    })
    lines.push(chunkLine({}, parsed.calls.length ? "tool_calls" : "stop"))
    lines.push("data: [DONE]\n\n")
    return new Response(lines.join(""), {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    })
  }

  // the answer is on its way: finish the stream as the run ends
  task.then(
    () => {
      drain(true)
      flushText()
      // whatever the run calls that no fence delivered already (a bare
      // JSON answer, or a fence the stream closed on) belongs here
      const parsed = parseToolCalls(text, toolNames)
      // a reply with nothing in it is not an answer; the stream cannot be
      // given a status any more, so it is broken rather than completed
      // empty, which every layer above reads as a failed turn
      if (!parsed.calls.length && !parsed.text.trim()) {
        failOut(emptyAnswer())
        return
      }
      if (parsed.calls.length > callIndex) sendCalls(parsed.calls.slice(callIndex))
      write({}, callIndex ? "tool_calls" : "stop")
      endOut()
    },
    (err) => failOut(err),
  )

  return new Response(out, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  })
}
