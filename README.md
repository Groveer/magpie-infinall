# magpie-infinall

An Infinall provider plugin for magpie: bring your Infinall (app.infinall.ai) models into magpie with your email — by a code Infinall mails you, or with a password.

The plugin signs in to Infinall itself (`POST /api/v1/auth/login`) and keeps the `refresh_token` cookie that comes back as its own durable credential: it turns it into a short-lived access JWT, keeps it renewed as magpie's own `auth.refresh` does, and speaks for the account through its own translation layer (OpenAI in, Infinall's multipart run + polled run record out).

It deliberately does **not** reuse the cookie your browser holds. A `refresh_token` is single-use and rotates on every refresh, so two holders of one cookie sign each other out — the plugin rotating the browser's value logs the browser out on the first request. Logging in on its own gives the plugin a session of its own and leaves yours alone.

## Install

```
npm i magpie-infinall
```

magpie reads the plugin's `magpie` manifest in `package.json` and lists "Infinall" as a provider.

## Sign in

The **Infinall** provider offers two ways in. Both give the plugin a session of its own and leave your browser's alone.

### Email code (邮箱验证码)

1. In magpie, choose **Infinall → 邮箱验证码 (Email code)** and enter your email.
2. Infinall mails a 6-digit code; paste it where magpie asks for the code.

No password is needed or kept — only the session cookie the sign-in leaves. It is the app's own sign-in (`POST /api/v1/auth/identify`, then `POST /api/v1/auth/verify`). A wrong or expired code ends that attempt; start the sign-in again and a new code is mailed. Only an email that already has an Infinall account is signed in: the plugin asks first (`POST /api/v1/auth/methods`), so a mistyped address is turned away instead of signed up as a new, empty account — create the account at app.infinall.ai first.

### Email & password (邮箱密码)

1. Set a password on your Infinall account, once: open `https://app.infinall.ai/`, go to **设置 → 安全 (Settings → Security)** and set a new password. Infinall's signup is email + OTP only, so an account may not have one yet; the login the plugin uses needs it.
2. In magpie, choose the **Infinall** provider and enter that email and password.

That's the whole credential. The plugin logs in, keeps the cookie the login sets, and renews it on its own clock; your browser session is not touched, and signing in from magpie does not sign your browser out.

The password is kept — in plain text, in magpie's own credential file `plugin-auth.json` (mode `0600`), the same place an API key would be — and is only ever sent to `app.infinall.ai/api/v1/auth/login`. Signing the account out of every session in Infinall, or changing the password, ends the plugin's session too — enter the new password in magpie to sign in again.

If you would rather not give the plugin your password, use the email code instead.

## What you get

Every model the account's catalog lists, under the Infinall provider:

- **Claude** — `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-2`
- **GPT** — `gpt-6.2-astra`, `gpt-6.2-sol`
- **GLM** — `FW-GLM-5.3`
- **Kimi** — `Kimi-K3.1-Pro`
- Image models the image catalog lists (a switch turns them off)

Infinall's chat upstream has no native tool channel and no system role, so the translation layer:

- folds the system message into the first user turn,
- asks the model to write fenced ` ```tool_call ` blocks in its answer and parses them back into OpenAI `tool_calls` (the same shim the community's infinall-bridge uses). The preamble has to say outright that emitting a block *is* calling the tool — told less, the model answers that it has no tools;
- reads the run through its record (`GET /chat/api/runs/<id>`), which grows as the model writes, and
  hands on only what is new — the run's own event stream is not usable for a long answer (it drops
  after about half a minute, and replays a finished run in full);
- renders the answer as an OpenAI chat-completion stream, so magpie and the SDK see a normal provider.

## What magpie sees

magpie keeps one account per sign-in, labelled with the account's email. Each sign-in is an OpenAI-compatible provider whose models point at the account's own translation layer, so magpie's request layer sends OpenAI shapes and the plugin translates. The usage card shows the account's credit; the card's own button re-reads the catalog.

## Configuration

The plugin reads its options from magpie's provider settings:

| Option | Default | Meaning |
| --- | --- | --- |
| `include-image-models` | `true` | List the image catalog alongside the chat models. |

## Development

```
npm test
```

The tests run the plugin against a local mock of Infinall's upstream (a loopback server that answers `/auth/login`, `/auth/methods` + `/auth/identify` + `/auth/verify`, `/auth/refresh`, the catalogs, and a two-step chat), so no network and no real account is touched. The plugin reads `INFINALL_BASE` / `INFINALL_CREDITS_BASE` off the environment before its constants are read, which is how the tests point it at the mock.

## License

MIT
