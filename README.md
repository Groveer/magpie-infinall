# magpie-infinall

An Infinall provider plugin for magpie: bring your Infinall (app.infinall.ai) models into magpie with one `refresh_token`.

Infinall signs in with no password — an email plus an OTP once, then a durable `refresh_token` cookie on `app.infinall.ai`. There is no OAuth callback to sit and wait for and no per-account path to sign up by hand. So the plugin takes the cookie you already have: sign in to Infinall in your browser, copy the `refresh_token` cookie, paste it into magpie's login. The plugin refreshes it into a short-lived access JWT, keeps it renewed as magpie's own `auth.refresh` does, and speaks for the account through its own translation layer (OpenAI in, Infinall's multipart + SSE out).

## Install

```
npm i magpie-infinall
```

magpie reads the plugin's `magpie` manifest in `package.json` and lists "Infinall" as a provider.

## Sign in

1. Open `https://app.infinall.ai/` in your browser and sign in.
2. Open DevTools → Application (Chrome) or Storage (Firefox) → Cookies → `https://app.infinall.ai`.
3. Copy the value of the cookie named **`refresh_token`** (the whole value).
4. In magpie, choose the Infinall provider and paste it where the login asks for the `refresh_token`.

That's the whole credential. The plugin proves it works by reading the catalog with the access it gave, and magpie keeps the account as its own sign-in — renewed before the access runs out, and marked for a fresh paste if Infinall turns it away.

The `refresh_token` is the account's key: anyone holding it signs in as the account, no password and no second factor. Treat it like a password — paste it only into magpie, and sign the browser out of Infinall (or rotate the cookie) if it leaks. Signing out of Infinall invalidates the cookie and the account will need a fresh paste.

## What you get

Every model the account's catalog lists, under the Infinall provider:

- **Claude** — `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-2`
- **GPT** — `gpt-6.2-astra`, `gpt-6.2-sol`
- **GLM** — `FW-GLM-5.3`
- **Kimi** — `Kimi-K3.1-Pro`
- Image models the image catalog lists (a switch turns them off)

Infinall's chat upstream has no native tool channel and no system role, so the translation layer:

- folds the system message into the first user turn,
- asks the model to write fenced ` ```tool_call ` blocks in its answer and parses them back into OpenAI `tool_calls` (the same shim the community's infinall-bridge uses),
- renders the answer as an OpenAI chat-completion stream, so magpie and the SDK see a normal provider.

## What magpie sees

magpie keeps one account per `refresh_token`. Each sign-in is an OpenAI-compatible provider whose models point at the account's own translation layer, so magpie's request layer sends OpenAI shapes and the plugin translates. The usage card shows the account's credit; the card's own button re-reads the catalog.

## Configuration

The plugin reads its options from magpie's provider settings:

| Option | Default | Meaning |
| --- | --- | --- |
| `include-image-models` | `true` | List the image catalog alongside the chat models. |

## Development

```
npm test
```

The tests run the plugin against a local mock of Infinall's upstream (a loopback server that answers `/auth/refresh`, the catalogs, and a two-step chat), so no network and no real account is touched. The plugin reads `INFINALL_BASE` / `INFINALL_CREDITS_BASE` off the environment before its constants are read, which is how the tests point it at the mock.

## License

MIT
