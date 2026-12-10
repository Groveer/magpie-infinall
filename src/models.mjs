// Turning Infinall's catalog into the models magpie lists for an account.
//
// Infinall lists a chat catalog and an image catalog; each entry has its
// own upstream id and a display name, and answers through the plugin's
// own translation layer, not through OpenAI. Every model magpie lists
// points its API at the account's translation layer, and magpie's OpenAI
// request layer is told @ai-sdk/openai-compatible so it sends OpenAI shapes
// the translation layer reads.

import { NPM, PROVIDER_NAME } from "./base.mjs"

const REASONING = /(^|[-_/])(r1|qwq|thinking|reasoner|reason|o1|o3|o4|deepseek-r)/i
// The modalities a model takes, written out in full. magpie takes input.image
// as said only when it is a boolean; a model that leaves it out is looked up
// by its bare id on models.dev, where claude-opus-5-5 and its kin take
// images. The translation layer sends text only (an image part is dropped,
// translate.mjs), so every model says so.
const TEXT_ONLY = { text: true, image: false, audio: false, video: false, pdf: false }

// normalizeModel reads a catalog entry as the plugin lists it.
//   { id, name, kind, vision, context, output, created }
export function normalizeModel(entry, which = "chat") {
  const id = String(entry?.id ?? entry?.model ?? entry?.name ?? "").trim()
  if (!id) return undefined
  const kind = which === "image" ? "image" : "chat"
  const context = Number(entry?.context ?? entry?.context_length ?? entry?.contextLength ?? 0)
  const output = Number(entry?.output ?? entry?.max_output ?? entry?.maxOutput ?? 0)
  const created = Number(entry?.created ?? entry?.released ?? 0)
  return {
    id,
    name: String(entry?.display_name ?? entry?.displayName ?? entry?.name ?? id),
    kind,
    vision: entry?.vision === true,
    context: Number.isFinite(context) ? context : 0,
    output: Number.isFinite(output) ? output : 0,
    created: Number.isFinite(created) ? created : 0,
  }
}

// entryOf is one model as magpie's models hook lists it: magpie's own
// shape, with the account's translation layer as its API and the
// OpenAI-compatible package to speak it with.
export function entryOf(model, { baseURL = "", account = "" } = {}) {
  const kind = String(model.kind ?? "chat")
  const limit = {}
  if (model.context > 0) limit.context = model.context
  if (model.output > 0) limit.output = model.output
  const capabilities =
    kind === "image"
      ? { temperature: false, attachment: false, input: { ...TEXT_ONLY }, output: { ...TEXT_ONLY, text: false, image: true } }
      : {
          temperature: true,
          toolcall: true, // the translation layer's tool-call shim
          reasoning: REASONING.test(model.id),
          attachment: false,
          input: { ...TEXT_ONLY },
          output: { ...TEXT_ONLY },
        }
  const release = model.created > 0 ? new Date(model.created * 1000) : null
  return {
    id: model.id,
    name: model.name || model.id,
    api: { id: model.id, url: baseURL, npm: NPM },
    description: `${PROVIDER_NAME} · ${account || PROVIDER_NAME}`,
    ...(Object.keys(limit).length ? { limit } : {}),
    capabilities,
    ...(release && !Number.isNaN(release.getTime()) ? { release_date: release.toISOString() } : {}),
  }
}

// locked says a catalog entry is one the account's plan does not open: the
// catalog lists every model with `locked`, and a turn sent to a locked one
// is turned away upstream.
export function locked(entry) {
  return entry?.locked === true || entry?.locked === "true"
}

// buildModels is the models hook's answer: the models the account's
// catalogs list and its plan opens (a locked one is left out), keyed by id. baseURL is the account's translation layer
// base (the loader's baseURL). records is the merged chat + image
// catalog entries.
export function buildModels(records, { baseURL = "", account = "" } = {}) {
  const out = {}
  for (const entry of records ?? []) {
    if (locked(entry)) continue
    const which = String(entry?.kind === "image" ? "image" : "chat")
    const model = normalizeModel(entry, which)
    if (!model) continue
    if (out[model.id]) continue // the same id from both catalogs
    out[model.id] = entryOf(model, { baseURL, account })
  }
  return out
}
