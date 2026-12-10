# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.1]

### Fixed

- **A refresh_token rotated in the refresh answer's body is kept.** A renewal read the rotated
  cookie off `Set-Cookie` only; one handed back as `data.refreshToken` was lost, the spent cookie
  was kept in its place, and the next renewal signed the account out. The login already read both;
  the renewal now does too.
- **A run id under `runId` or `id` is followed.** The chat answer was read for `run_id` only, and any
  other key failed the turn with "对话没有返回 run_id".
- **A rejected access is called one.** A 401/403 on the chat, the run record or the catalog said the
  refresh_token was invalid, though those calls carry the access JWT; it now says the access token
  was turned away (the account is still renewed and the request tried once more).
- **The usage card reads the credit, and routing can weigh it.** `auth.usage` answered the balance
  under `credits`, a field the card does not read, and with no window, so routing counted the account
  as one never read. It now answers `balance` ("1,000 credits") and a `credits` window whose `used`
  is the share spent of the credit granted (the sum of the `grant` rows on
  `GET /credits/transactions`), with `amount`/`limit` beside it. With no grant to measure against the
  window says the balance in words only.
- **Every model says what it takes, as booleans.** A model's `input` named `text` only, so magpie
  looked the rest up by the bare id on models.dev and took claude-opus-5-5 and its kin for image
  readers, though the translation layer drops an image part. Every modality is now written out
  (`text: true`, the rest `false`) and `attachment` is `false`.
- **The chat's own rate-limit reset is waited out.** A 429 was read for `x-ratelimit-reset` only; the
  chat counts against the "expensive" budget, which names its reset in
  `x-ratelimit-reset-expensive`. Both are read and the longer is waited.
- **A model the plan has not opened is not listed.** The catalog lists every model with a `locked`
  flag, and a turn sent to a locked one is turned away upstream; the models hook now leaves those
  out (and says so when it leaves none), and the scan action counts them.
- **A 402 says the credit ran out.** It fell through to a bare status; it now says the account's
  credits are not enough, and signs nothing out.
- **The system prompt is no longer repeated on every turn.** It was folded into every message sent,
  so each turn of a chat showed (and the upstream stored) the whole prompt again. It now goes with
  the message on the turn that opens the conversation and whenever it changes; on the turns between,
  it rides on the first user turn of the history. The conversation store keeps a hash of the prompt
  it last sent (`systemKey`), never its text.
- **The chat's id now actually reaches the plugin.** magpie takes `X-Magpie-Conversation` off the
  request before the plugin's fetch sees it and hands it to the `chat.headers` hook as `sessionID`
  instead, so the header layer below only ever worked in tests. The plugin now has a `chat.headers`
  hook that passes that id on to its own fetch in a private `x-infinall-chat` header (never sent
  upstream, taken off a passed-through request too).
- **A changing system prompt no longer opens a new conversation every turn.** System and developer
  messages are left out of the hash chain and the anchors: an agent rebuilds its prompt each turn
  (date, working directory, tools), and every rebuild broke the chain. The reply anchor now also
  matches the second turn of a chat (it needed three messages before our reply).
- **A run given up on is stopped upstream.** When the plugin stopped following a run (the wait ran
  out, the client went away, a look failed) the run stayed live in the conversation, and once a chat
  keeps its conversation every later turn queued behind it and came back empty ("没有返回任何内容
  （run 状态：running）"). The plugin now asks `POST /chat/api/runs/<id>/stop`, as the app's stop
  button does, whenever a run did not end on its own.
- **No second run in a conversation that has one going.** A second run sent while the first is still
  going waits behind it upstream, writing nothing. A conversation is held while its run goes, and a
  request beside it (a title, a second tab) opens its own. A 502, 504 or broken connection when starting a run no longer posts again
  blindly: as the app does, the plugin first looks for the conversation's live run in
  `/chat/api/runs` and follows that one.
- The retry after a renewed sign-in passed the conversation store's getter instead of the store.

- **A chat keeps one upstream conversation.** Every request used to open a conversation of its own
  (`conversation-<uuid>` minted per turn), and opening conversations is what the account's tighter
  budget counts — so a chat reached 429 after a handful of turns, and parallel requests reached it
  sooner. The plugin now continues the conversation the chat already has: the request's transcript is
  matched against what it answered last (a hash chain over the messages), with two fallbacks for
  clients that rewrite old history (reply anchors) or send no history at all (the chat's id: magpie's
  `x-magpie-conversation` header first, then the client's `x-magpie-session` and friends). A
  subagent's turns are their own thread, so they do not claim the chat's conversation. A different
  account or model still opens its own conversation. The ids
  are kept in `conversations.json` under the plugin's config directory (hashes and ids only, never
  message text) because magpie may build the plugin again between requests; entries expire after a
  day and the store holds at most 200. An entry is claimed when used — two requests racing the same
  transcript do not both append to one conversation — and put back when a turn fails before it
  commits, so a retry continues the same thread — unless the answer had already started to stream,
  where the caller's retry carries it.
- **The stored cache survives being written by two instances.** Each write merged the whole store
  from memory, so two plugin hosts on one file (a host being replaced, a second magpie) lost each
  other's conversations; writes now merge with the file, claims included, and the file is trimmed to
  the bound on the way in rather than only in memory. The chat's id is stored hashed instead of as the
  client sent it.
- `reuse-conversation` is read per request, so turning it off and on again takes effect without a
  plugin reload.
- The title is sent on the turn that opens a conversation only, so a chat is not renamed by its later
  turns.

### Added

- `reuse-conversation` provider option (on by default) to turn the reuse off.

## [0.3.0]

### Added

- **Email code sign-in (邮箱验证码).** A second sign-in method beside email & password: enter the
  email, Infinall mails a 6-digit code, paste it where magpie asks. It is the app's own sign-in —
  `POST /api/v1/auth/identify {email}` names the attempt, `POST /api/v1/auth/verify {sessionId, code}`
  sets the same `refresh_token` cookie a password login does — so an account that never set a
  password signs in without one, and no password is kept. A wrong (`OTP_INVALID`), expired
  (`OTP_EXPIRED`) or throttled (`OTP_RATE_LIMITED`) code is named as such; starting again mails a
  new code. Spaces or dashes in a pasted code are ignored. The address is checked first
  (`POST /api/v1/auth/methods`): one with no account yet is turned away before a code is mailed,
  rather than signed up as a new, empty account, and one that takes no code is told so.

## [0.2.9]

### Fixed

- **429s no longer lose the turn.** The account's request budget (a hundred a minute) is shared with
  the app open in a browser tab, and following a long run spends it. A look at the run's record that
  is turned away for asking too often is now waited out — as long as the service's `Retry-After` (or
  its rate-limit reset) says — and looked at again, instead of failing the whole chat. The other
  requests ask twice on a 429, waiting as asked.
- Following a run is gentler: the beat between looks settles at two seconds rather than just over
  one, which is still read as streaming and spends half the budget.

## [0.2.8]

### Fixed

- Wait for complete tool calls before sending them to the client. Retry a truncated
  or malformed call once, and report an error if the retry also fails.
- Use the stored auth object Magpie supplies to the refresh hook so it can save
  renewed Infinall credentials.

## [0.2.7]

### Fixed

- **A long answer arrived in one burst at the end, if at all.** The run's event stream is not a
  stream for a long reply: the connection drops after about half a minute (a context event, the
  model, a ping, then close) while the run goes on writing, and a finished run is replayed in
  full. The answer is now read from the run's own record — `GET /chat/api/runs/<id>`, whose
  `content` grows as the model writes — and every look hands on only the part not sent yet.
  Measured on a three-thousand-word HTML answer: 23 chunks over the run, about 1.2 seconds apart,
  instead of nothing until the end. The SSE reader is gone with it.

## [0.2.6]

### Fixed

- **A long answer took a minute to appear, and read as no answer at all.** The reply was
  assembled after the run ended, so a chat that writes a document — an HTML file, a
  patch — showed nothing until it was finished: 78 seconds to the first byte on a
  measured run, while the filter in front of it gave up long before. The answer now
  streams with the run's own events, a few characters at a time gathered into chunks
  worth sending. A ` ```tool_call ` fence is still held back while it arrives and
  delivered as a tool_call when it closes, so the tool shim is unchanged.
- **A run that says nothing on its stream is waited on, not given up on.** The stream
  can close early while the run is still writing; the run's record was read at that
  moment, still empty, and the turn failed. It is now polled until the run says it is
  done (up to two minutes), and its `content` is the answer.

## [0.2.5]

### Fixed

- **`the reply completed with nothing in it and counted no tokens`.** The upstream's
  event stream sometimes closes before the run's answer — a `: ping`, then the
  connection ends, while the run itself finishes and records its reply. The plugin
  took the empty stream as the whole answer and completed the turn with nothing in
  it and no tokens counted, which magpie reads as a broken turn. Three things changed:
  - a connection that ends before the run's end is opened again from the last event
    id already seen (the upstream's own resume cursor), up to three times;
  - an answer the stream never said is read from the run itself
    (`GET /chat/api/runs/<id>`, its `content`), which is where it was all along;
  - an answer that is still empty after both is reported as a failure naming the
    model and the run's status, instead of a completed reply with nothing in it.

## [0.2.4]

### Fixed

- **The sign-in lapsed on its own every few minutes.** A request kept using the access
  this session had cached even after magpie renewed the account on its own clock, and a
  renewed access replaces the one before it. The newer of the two is used now, whichever
  side minted it.
- **A spent refresh_token was presented a second time.** magpie hands every hook a fresh
  `getAuth` closure, so a rotation made while serving one request was invisible to the
  renewal that came next: magpie presented the already-spent cookie, got a 401, and
  marked the account signed out while the live cookie sat in memory. A cookie this
  process has spent is now answered with the one that replaced it, whoever asks. The
  memory is bounded (8 entries) and lives as long as magpie's process.

### Changed

- **A 5xx is asked about once more** — model list, credits, chat start and the run's
  event stream — with a short pause in between. The upstream answers 500 now and then on
  a healthy request, and a paid turn should not fail on the first one. A 4xx is never
  asked again.

## [0.2.3]

### Changed

- **The icon is the app's own.** It was a hand-drawn stand-in; it is now the
  `https://app.infinall.ai/assets/brand/logo-icon.svg` the site serves as its favicon,
  embedded as a `data:image/svg+xml` URI.

## [0.2.2]

### Fixed

- **Every answer arrived twice, glued together** (「我是 Infinall Chat…我是 Infinall Chat…」).
  The upstream replays a run it has already finished on the *same* SSE stream: after
  `run_end` and `[DONE]` the identical events arrive again. The reader only stopped at
  the end of the connection, so it appended the replay. It now stops at the run's end
  (`run_end`, or `[DONE]`), dropping whatever the chunk still carried.

- **A streamed answer leaked the tool fence.** The stream pushed the raw text, so a
  ` ```tool_call ` block reached the client as answer content even though the
  `tool_calls` delta was sent beside it. The stream now pushes the split-off answer.

- **Several tool calls shared `index: 0`**, so the SDK folded them into one. Each call
  now carries its own index.

### Changed

- **The tool preamble says what it means.** A model in this product otherwise answers
  「I can't read `/etc/hostname` because no local-file tool is available in this chat」
  and stops. It now states that emitting a block *is* running the tool, that the client
  executes it, and that replying "I have no tools" is wrong. Verified live against
  Claude Opus 5.5: tool call on turn one, prose answer after the tool result.

## [0.2.1]

### Fixed

- **Every request answered 「这个账户没有保存登录状态，请重新登录」.**
  magpie hands its plugins an async `getAuth` (`async () => authCopy(key)`
  in `host.js`, read by its own fixtures as `await n()`), and the session
  read it synchronously: it got a Promise, saw no `type` on it, took that
  for a signed-out account, and failed every chat request — and the
  credits card — however well the sign-in had gone. The read is awaited
  now, and the test runner hands the hooks an async `getAuth` as magpie
  does, so a sync-only read can't come back.
- **Chat answered `409 Server Action unavailable`.** The conversation
  itself, and the run's event stream, live under the API prefix
  (`/api/v1/chat/api/chat`, `/api/v1/chat/api/runs/<id>/events`), not on
  the origin root where the plugin posted them.
- **The event stream was `403`d by the gateway.** That one fetch carried
  only `Authorization` and `Accept`; it now sends the same browser headers
  (User-Agent, Origin, Referer) as every other call, which is what the
  block page was reacting to.
- **The Usage card showed no credits.** Infinall's balance is `data.total`
  (`free_credits` + `pro_credits`); the plugin read `balance`, `credits`
  and `amount`, none of which the host sends.
- Answer chunks that carry a quote are read as the JSON string they are,
  instead of being unwrapped with a regex that left the escapes in.

## [0.2.0]

### Changed — breaking

- **The plugin signs in with an email and a password instead of a pasted
  `refresh_token`.** Pasting the cookie was a dead end: a `refresh_token`
  is single-use and rotates on every refresh, so the plugin rotating the
  browser's value signed the browser out on the very first request — and
  every re-paste cost another browser login. The plugin now posts the
  account's email and password to `POST /api/v1/auth/login` itself, keeps
  the cookie that login sets (a session of its own), and rotates only
  that. The browser session is never touched.
- Upgrading: remove and re-add the Infinall account, and enter the
  account's email and password. A password must exist on the account first
  (Infinall's signup is email + OTP only) — set one once under
  **Settings → Security**.

### Added

- `src/login.mjs`: `signIn` (the login call), plus `normalizeEmail` /
  `normalizePassword` for the two prompts. A wrong email or password reads
  as such (HTTP 401/403/400) rather than as an expired sign-in, and a
  gateway HTML 403 still reads as a network block.

### Removed

- `normalizeRefresh` from `src/base.mjs`: nothing pastes a cookie any more.

### Fixed

- A login that hands the `refresh_token` back in the response body instead
  of a `Set-Cookie` now signs in, rather than reporting a working password
  as wrong.
- A rejected email or password names the way out (set a password under
  **Settings → Security** first): Infinall answers a passwordless account
  with the same `401` as a wrong password.
- `normalizePassword` refuses an all-whitespace password; the reason shown
  for a rejected request prefers the upstream's sentence over its
  exception's name (`UnauthorizedException`).
- The README says plainly that the password is kept in plain text in
  magpie's `plugin-auth.json` (mode `0600`).

## [0.1.4]

### Fixed

- **Signing in no longer spends the pasted cookie for nothing.** The login
  path used to refresh (which spends the single-use cookie and returns the
  rotated value) and then read the model catalog to check the sign-in. A
  slow or throttled catalog failed the login *after* the cookie was already
  spent, so the user re-pasting the same value was told it had expired —
  which is really a sign-in that stuck. The refresh call is now the whole
  sign-in; magpie lists the models through the models hook right after.
- A gateway block page (Cloudflare's HTML `403 The request could not be
  satisfied`) is no longer read as "refresh_token 无效或已过期", which
  signed the account out for a network problem. It now reads as a gateway
  block and keeps the sign-in; a JSON 403 still means the token was turned
  away. Requests also carry `Origin`/`Referer` as the SPA's browser does.

## [0.1.3]

### Fixed

- Model catalog endpoint paths were wrong: they pointed at origin-rooted
  `/chat/api/models` which returns an HTML 404 page. The real endpoints are
  under the API prefix — `/api/v1/chat/api/models` (chat) and
  `/api/v1/chat/api/create/models` (image). Verified against the live host.
- The image catalog answers under an `image` key (`{"image":[...]}`), not
  `data[]`/`models[]`; fetchCatalog now extracts it. This was the
  "读取模型列表失败" failure on a fresh sign-in.

## [0.1.2]


### Fixed

- `normalizeRefresh` no longer rejects Infinall's long `refresh_token` — the
  cap was 512 chars but the real token is longer; raised to 4096. A whole
  cookie string carrying `refresh_token=` among other cookies is also
  extracted (previously only matched at the start of the line).

## [0.1.1]

### Security

- SSE `error` events are now routed through `reasonOf()` before becoming the
  thrown `Error.message` — previously, a raw upstream message could carry an
  echoed `Bearer …` token straight into the OpenAI error body unredacted.
- `redact()` TOKENISH now includes `+` and `=` so base64 cookie values are
  caught wherever the redactor runs.
- `HttpError.body` (raw, unredacted upstream body) is removed — the message
  already carries the redacted reason; the raw body is never read.
- Events-GET error path now uses `readLimited()` instead of `res.text()`
  so a huge non-OK body is capped at 64 KiB.

### Fixed

- `tool_choice: "none"` no longer coaches the model to emit `tool_call`
  blocks or converts them into OpenAI `tool_calls` — the caller forbade them.
- Dead `userSeq` field removed from `splitMessages` return (documented but
  never forwarded; the value sent was `history.length` from runChat).
- Dead `held.source` field removed from session cache.

### Removed

- `parseCompletionInput` export (test-only parallel parser; signedFetch
  reimplements it inline).
- `context` SSE event branch (no consumer).
- `accept` and `redirect` options on `request()` (every caller uses defaults).
- `refresh` destructure in the models hook (unused variable).

## [0.1.0]

### Added

- The Infinall provider for magpie: one `refresh_token` cookie per account, pasted at login.
- `auth.refresh` — magpie's own renewal, before the access JWT runs out; a rotated cookie is kept.
- `auth.loader` — an OpenAI-compatible base and a fetch that translates OpenAI chat completions into Infinall's multipart + SSE upstream and back.
- Tool calls through the answer: the model writes fenced ` ```tool_call ` blocks, the plugin parses them into OpenAI `tool_calls`.
- The chat catalog (Claude, GPT, GLM, Kimi) and, on a switch, the image catalog.
- The usage card: the account's credit, and a button to re-read the catalog.
