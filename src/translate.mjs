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
// Plain chat text streams as it arrives. With tools enabled, hold the
// reply until all its calls are complete so a retry cannot repeat a call.
//
// The system message and the tool preamble are folded into the message
// that is sent, never into the history: OpenAI resends the system prompt
// and the tools on every request, so the upstream reads them from the
// current turn alone.

import { randomUUID } from "node:crypto"
import { PROVIDER } from "./base.mjs"
import { runChat } from "./chat.mjs"
import {
  conversationScope,
  rememberConversation,
  replyMessage,
  resolveConversation,
} from "./conversations.mjs"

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

  const last = turns[turns.length - 1]
  // End the active turn with the relay format so it is easy for the model
  // to distinguish from the client's usual tool syntax.
  const message = [system, last?.role === "user" ? last.content : "", toolPreamble]
    .filter(Boolean).join("\n\n") || (last ? "Continue." : "Hello.")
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
    "[tool protocol] This chat is a text relay to the coding client. The client runs the tools listed below. To use one, send its call as ordinary reply text in a tool_call block. Do not use the chat platform's native tool interface for these tools.",
    "",
    "Tools available to you:",
    defs,
    "",
    "To call one, end your reply with a fenced block in exactly this shape:",
    "```tool_call",
    '{"name":"<tool_name>","arguments":{}}',
    "```",
    "",
    "Rules:",
    "- Use the exact tool name and put all required values in the arguments object. Encode newlines inside JSON strings as \\n.",
    "- Start and end each fence on its own line. Several blocks are allowed.",
    "- For large files, keep each call small. Use shorter content or build the file in several tool turns when the available tools support it.",
    "- After sending a call, wait for the client's tool result before saying whether it succeeded. Do not invent a tool result." + forced,
    "[/tool protocol]",
  ].join("\n")
}

// Match closing fences on their own line so literal backticks in a JSON
// string (for example a Markdown file's content) cannot terminate a call.
export function parseToolCalls(text = "", toolNames = []) {
  if (!toolNames.length) return { text: text.trim(), calls: [], invalid: false }
  const calls = []
  let invalid = false
  const parse = (raw) => {
    try {
      const { name, arguments: args = {} } = JSON.parse(raw)
      if (!toolNames.includes(name)) return false
      const values = typeof args === "string" ? JSON.parse(args) : args
      if (!values || typeof values !== "object" || Array.isArray(values)) return false
      calls.push({ name, arguments: JSON.stringify(values) })
      return true
    } catch {
      return false
    }
  }
  const clean = text.replace(/^[\t ]*```tool_call[\t ]*\r?\n([\s\S]*?)(^[\t ]*```[\t ]*\r?$|(?![\s\S]))/gm, (_, raw, close) => {
    if (!close || !parse(raw)) invalid = true
    return ""
  }).trim()
  if (clean === text.trim() && clean.startsWith("{") && parse(clean)) {
    return { text: "", calls, invalid }
  }
  return { text: clean, calls, invalid }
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
//
// conversations (conversations.mjs) keeps one upstream conversation per
// chat: the new turn continues the id an earlier turn was answered in,
// instead of opening a conversation of its own. account and sessionKey are
// what that lookup is scoped and anchored by; without the store a fresh id
// is minted every turn, as before.
export async function translateCompletion({ json = {}, access, account = "", sessionKey = "", conversations, signal } = {}) {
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

  // which upstream conversation this turn belongs to: the one our last
  // reply in this chat was written in when the transcript continues it
  const messages = Array.isArray(json.messages) ? json.messages : []
  const scope = conversationScope(account, modelId)
  const resolved = resolveConversation({ store: conversations, scope, messages, sessionKey })
  const conversationId = resolved.conversationId || `conversation-${randomUUID()}`
  // the conversation has a run going from here until this turn settles: a
  // request sent beside it (a title, a second tab) must not land a second
  // run in it, which would interrupt this one (its record then reads 404)
  const release = conversations?.hold?.(conversationId) ?? (() => {})
  // a turn that fails before it commits puts the claimed entry back, so a
  // retry of the same request still lands in the same conversation
  const restoreClaimed = () => {
    if (resolved.claimed && conversations) conversations.restore(resolved.claimed.key, resolved.claimed.entry)
  }

  const id = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`
  let routed = ""
  let status = ""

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
    cancel() {
      closed = true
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

  let said = false
  // answered: text has gone out to the client, so this turn is no longer
  // retryable — the caller's retry carries that partial answer in its own
  // history and must not also append it to the conversation we claimed.
  let answered = false
  let firstSeen
  const seen = new Promise((resolve) => {
    firstSeen = resolve
  })

  // the title names the conversation: it is only worth sending on the turn
  // that opens it, since a later turn would rename a chat someone is in
  const run = (message, fn) => runChat({
    access,
    message,
    history,
    model: modelId,
    title: resolved.conversationId ? "" : title,
    conversationId,
    signal,
    fn,
  })
  const task = run(message, (event) => {
    if (!said) {
      said = true
      firstSeen()
    }
    if (event.type === "model") routed = event.model
    if (event.type === "text" && wantStream && !toolNames.length) {
      answered = true
      write({ content: event.text })
    }
  }).then(async (reply) => {
    let parsed = parseToolCalls(reply.text, toolNames)
    if (parsed.invalid) {
      reply = await run(`${message}\n\nThe previous tool call was incomplete or invalid and none of its calls ran. Retry the task with a shorter tool call and complete both the JSON and the closing fence. For large content, use multiple smaller tool turns when supported.`)
      parsed = parseToolCalls(reply.text, toolNames)
      if (parsed.invalid || !parsed.calls.length) {
        throw new Error("Infinall did not return a complete tool call after retrying. Try breaking the requested action into smaller steps.")
      }
    }
    routed = reply.model || routed
    status = reply.status
    if (!parsed.calls.length && !parsed.text) throw emptyAnswer()
    // remember where this conversation stands for the next turn
    rememberConversation({
      store: conversations,
      scope,
      messages,
      reply: replyMessage(parsed.text, parsed.calls),
      conversationId,
      sessionKey,
    })
    return parsed
  })
  // registered before the stream's own handlers, so the conversation is free
  // again by the time the client has the end of the answer and asks the next
  task.then(release, release)

  if (!wantStream) {
    let parsed
    try {
      parsed = await task
    } catch (err) {
      restoreClaimed()
      throw err
    }
    const calls = openaiToolCalls(parsed.calls)
    return new Response(
      JSON.stringify({
        id,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: model(),
        provider: PROVIDER,
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: parsed.text,
            ...(calls.length ? { tool_calls: calls } : {}),
          },
          finish_reason: calls.length ? "tool_calls" : "stop",
        }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )
  }

  // Preserve an HTTP error if the upstream fails before its first event.
  try {
    await Promise.race([seen, task])
  } catch (err) {
    if (!answered) restoreClaimed()
    throw err
  }

  // the answer is on its way: finish the stream as the run ends
  task.then(
    (parsed) => {
      if (toolNames.length && parsed.text) write({ content: parsed.text })
      openaiToolCalls(parsed.calls).forEach((call, index) => {
        write({ tool_calls: [{ ...call, index }] })
      })
      write({}, parsed.calls.length ? "tool_calls" : "stop")
      endOut()
    },
    (err) => {
      if (!answered) restoreClaimed()
      failOut(err)
    },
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
