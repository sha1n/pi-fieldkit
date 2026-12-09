# web-search

Adds a `WebSearch` tool. The model passes a question; the tool returns a short answer with inline citations, followed by a numbered list of sources (cited ones first, at most 20). The answer is capped at 16 KiB and the sources at 4 KiB; a cut answer or list ends with a marker that says so.

The search runs on one of two kinds of route; the search model reads result pages itself, so no separate fetch tool is needed.

Each search's tokens count in pi's session usage and cost, priced at the session model's rates on a native route and at the configured OpenAI model's rates on the OpenAI route (zero when pi has no price for it).

- **Provider-native route.** When the session model is Anthropic via the Anthropic Messages API, DeepSeek, Gemini via `google-generative-ai`, or xAI via its Responses API, and pi resolves an API key for that provider, the tool uses that provider's own search API with the session model. An API key here means pi does not report an OAuth login, the key is not an Anthropic OAuth token (`sk-ant-oat…`), and, for Anthropic, the key does not come from `ANTHROPIC_OAUTH_TOKEN` or `ANTHROPIC_AUTH_TOKEN`. Native requests do not follow HTTP redirects, so the API key never reaches another host; a redirect fails the search as `unavailable`.
- **OpenAI route.** In every other case (the OpenAI provider, subscriptions such as Claude or ChatGPT/Codex plans, other providers, no API key, or `webSearch.provider: "openai"`), the tool calls the hosted `web_search` tool of the OpenAI Responses API at `https://api.openai.com/v1/responses`, authenticated with the ChatGPT-plan token from pi's OpenAI login. OpenAI supports this for open-source, locally run clients through [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source); searches count against your ChatGPT plan usage.

Requirements: an API key for the session model's provider (native route), or run `/login` and choose **OpenAI** (Sign in with ChatGPT) for the OpenAI route. An `OPENAI_API_KEY` also works for the OpenAI route, billed at API rates. The OpenAI route checks the OpenAI credential before any request, in this order. First, provenance: a credential pi reports with an API-key source (`OPENAI_API_KEY`, `stored credential` or `configured API key`) passes, and any other credential passes only when the `openai` provider's login is pi's built-in Sign in with ChatGPT; anything else, such as another OAuth or gateway login configured under `openai`, is refused with an `auth` error. The check trusts pi's source label, so a gateway key that pi reports with one of those API-key sources passes it ([#40](https://github.com/sha1n/pi-fieldkit/issues/40)). Then a credential that is an Anthropic OAuth token (`sk-ant-oat…`) is refused with a `config` error. A refused credential is never sent to OpenAI.

Domain filters (`allowed_domains`, `blocked_domains`) can change the route. Anthropic applies them natively. xAI applies up to 5 domains natively; a longer list uses the OpenAI route. Gemini and DeepSeek use the OpenAI route whenever a filter is set. Setting both filters is an `input` error on every route.

Gemini sources are Google grounding redirect URLs; the tool does not resolve them.

A provider `baseUrl` (from the provider's credential or model configuration in pi) must be an `https:` URL, or an `http:` URL whose host is `localhost`, an address in `127.0.0.0/8`, or `[::1]`. The host is checked as the URL parser reads it, so `LOCALHOST`, `127.1` and an expanded IPv6 loopback such as `[0:0:0:0:0:0:0:1]` count as loopback, while `localhost.` (with a trailing dot) does not. A `baseUrl` must not carry a user name or password, a query or a fragment (any `?` or `#`), and a `baseUrl` that is empty once trailing slashes are removed (`""`, `"/"`) is not the provider default. Any such `baseUrl` is a `config` error raised before a request is sent, so an API key or token never travels unencrypted off the machine; the message does not repeat the URL. The endpoint path is appended to the path of the parsed `baseUrl`, so a request always goes to its origin. Requests on either route do not follow HTTP redirects. A response stream that passes 8 MiB before its completion event fails the search as `contract`; bytes after the completion event are not read or counted.

When the provider repeats the API key or token the request carried, in an answer, a source, a citation title or URL, or an error, WebSearch replaces it with `[secret]`, or a run of a character the credential lacks when it overlaps the marker. It parses the response unaltered and redacts the decoded text it returns or reports, so a key the provider writes with JSON escapes is caught too and a key that equals a protocol value (an event type or field name) does not break parsing. Provider text is made one line first, then redacted, then cut, so neither a control character nor a cut leaves part of a key; every text WebSearch emits (the result, its details, errors and notifications) is redacted once more as it leaves. Undecoded provider text is never shown. A key written in another form inside decoded text (base64, percent-encoding, HTML entities, a change of case) is not recognized. A key or token shorter than 8 characters is not redacted, because it would match ordinary words in answers and errors; such a key can appear if the provider echoes it. A request that cannot reach the provider is reported as `Could not reach <provider>: the request failed (<code>).`, where `<code>` is a known network error code or name (such as `ECONNREFUSED`, `ENOTFOUND`, `ETIMEDOUT`, `UND_ERR_CONNECT_TIMEOUT` or `TimeoutError`) or else `unknown error`, which is also used when the code contains the key; the underlying exception text and any other code stay out, as they may quote a request header.

## Settings

The `webSearch` object ([location](../README.md#settings-location)). `enabled` applies at the next session start; the other keys apply on the next search.

| Key | Default | Description |
|---|---|---|
| `enabled` | `true` | `false` removes `WebSearch` from the active tools at session start |
| `provider` | `auto` | `auto` picks the route as described above; `openai` always uses the OpenAI route |
| `model` | `gpt-6.2-sol` | OpenAI route only. A model slug your account lists at `GET https://api.openai.com/v1/models` |
| `effort` | `low` | OpenAI route only. Reasoning effort (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; each model accepts a subset). Higher effort searches more and takes longer |
| `contextSize` | `medium` | OpenAI route only. How much search-result text the search model reads: `low`, `medium` or `high` |
| `timeoutSeconds` | `120` | Time limit for one search, at most `600` |

Native routes search with the session model. To tune OpenAI-route results, change `model` or `effort` and run `/websearch test`. A faster, smaller model with `low` effort answers in a few seconds; `medium` or `high` effort searches more thoroughly and can take minutes.

## Turning it off

| Scope | How |
|---|---|
| This session | `/websearch off` (`/websearch on` restores it) |
| Every session | `"webSearch": { "enabled": false }` in settings |
| Unload the extension | Filter it out of the package with `"!extensions/web-search/index.ts"`; see [Load only some extensions](../README.md#load-only-some-extensions) |

`/websearch status` shows whether the tool is on, the effective settings (including `provider`), the route a search would take now and its model, and whether an OpenAI credential is present. `/websearch test` runs one search through that route and reports the model, latency and source count.

## Failures

Every failure is an error result that starts with `WebSearch failed (<kind>):`. Failures that need you to act are also shown as error notifications in the UI. Text a provider sends back (the message field of a JSON error body, a stream error message) appears in the message as one line without control characters, cut at 200 characters, so the remedy after it stays intact. An error body that is not JSON, has no recognized message field, or exceeds 64 KiB is reported only by its HTTP status, as is an unusable stream event or malformed tool input, by fixed text. A notification is one line without control characters, cut at 1000 characters. Native-route messages name the provider, except a failed credential lookup: its fixed `auth` message names no provider on either route. A native-route failure is not retried on the OpenAI route; set `webSearch.provider` to `"openai"` to use the OpenAI route instead.

| Kind | Notified | Cause | What to do |
|---|---|---|---|
| `contract` | Yes | The provider rejected the request shape (an unexpected 4xx), or the response stream broke the expected format (malformed events, an event over 1 MiB, a stream over 8 MiB, no completion event, no answer) | OpenAI route: OpenAI changed the ChatGPT-plan contract or ended the preview; turn the tool off, the message says how. Native route: set `webSearch.provider` to `"openai"` or turn the tool off |
| `auth` | Yes | No OpenAI credential, or one that is neither an API key nor the ChatGPT login (OpenAI route); a credential lookup in pi that fails (its error is not shown); HTTP 401/403, or an HTTP 400 that rejects the API key (Gemini, xAI) | OpenAI route: `/login` and choose OpenAI; if it persists, OpenAI may have ended plan access, turn the tool off. Native route: check the provider's API key, or set `webSearch.provider` to `"openai"` |
| `config` | Yes | A `webSearch` setting has the wrong type or value or an unknown key; OpenAI rejected the model, effort or context size; the native provider has no such model or endpoint (HTTP 404); a provider `baseUrl` is neither `https:` nor loopback `http:`, carries a user name or password, a query or a fragment, or is empty; or the OpenAI credential is an Anthropic OAuth token (OpenAI route) | Fix the named setting, or set `webSearch.provider` to `"openai"`. For an Anthropic OAuth token: fix the OpenAI credential with `/login` (choose OpenAI) or `OPENAI_API_KEY` |
| `quota` | No | The ChatGPT plan usage limit for this app is reached, or the native provider's rate limit or quota is reached | Wait; for the OpenAI route see [ChatGPT usage](https://chatgpt.com/settings/usage) |
| `unavailable` | No | OpenAI HTTP 429 rate limit, HTTP 5xx, plan usage could not be checked, or the network failed | Retry later |
| `upstream` | No | The search failed, ended incomplete (including a native answer truncated at the token limit), the model refused, or the native provider rejected the request (any other HTTP 400, or 422) | Rephrase or retry |
| `timeout` | No | No answer within `timeoutSeconds` | Raise `timeoutSeconds`, or lower `effort` (OpenAI route) |
| `input` | No | Empty query, or both domain lists | The model corrects its call |
