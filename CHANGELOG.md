# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0]

### Added

- The Infinall provider for magpie: one `refresh_token` cookie per account, pasted at login.
- `auth.refresh` — magpie's own renewal, before the access JWT runs out; a rotated cookie is kept.
- `auth.loader` — an OpenAI-compatible base and a fetch that translates OpenAI chat completions into Infinall's multipart + SSE upstream and back.
- Tool calls through the answer: the model writes fenced ` ```tool_call ` blocks, the plugin parses them into OpenAI `tool_calls`.
- The chat catalog (Claude, GPT, GLM, Kimi) and, on a switch, the image catalog.
- The usage card: the account's credit, and a button to re-read the catalog.
