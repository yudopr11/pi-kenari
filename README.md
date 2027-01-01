# Pi Kenari

Kenari provider extension for [Pi](https://github.com/earendil-works/pi-coding-agent).

Adds a native `kenari` provider with a live model catalog, USD pricing converted from Kenari's IDR rates, and `/kenari` account commands. No legacy `models.json` provider block is needed.

## Install

Install from npm:

```bash
pi install npm:pi-kenari
```

Or from GitHub:

```bash
pi install git:github.com/yudopr11/pi-kenari
```

Or from a local checkout:

```bash
pi install ./path/to/pi-kenari
```

The package ships a bundled catalog snapshot, so it works offline right after install. Remove any legacy `providers.kenari` block from `~/.pi/agent/models.json` — this extension replaces it.

## Usage

After install, authenticate and check status inside Pi:

```text
/login kenari
/kenari
```

`/login kenari` offers two sign-in methods:

- **Sign in with browser** (recommended) — opens Kenari's `/cli-auth` page, waits for the loopback callback (`127.0.0.1`) and exchanges the one-time code with PKCE for a Kenari API key. The key is stored by Pi in `auth.json` and used like a manual API key.
- **Kenari API key** — paste an existing `kn-…` key; it is validated against `/v1/account/balance` (restricted keys that cannot read the balance are still accepted).

The provider is registered as `kenari`, so models appear as `kenari/<model-id>`.

### Commands

| Command | Description |
| --- | --- |
| `/kenari` or `/kenari status` | Gateway, key source, FX rate, model count, balance, plan quota and coupon (money and percent left) |
| `/kenari models [filter]` | List rendered models with protocol, thinking, vision, sunset and cost |
| `/kenari refresh` | Fetch the live catalog and IDR/USD rate now |
| `/kenari preset [agentic\|all\|free\|id,id,…]` | Show or change the model preset |
| `/kenari tools [name,name\|all\|none]` | Show or choose Kenari server tools (default: none) |
| `/kenari balance` | Account balance only |
| `/kenari quota` | Plan and coupon quota only, with percent left |
| `/kenari help` | Show command help |

Refreshed models are persisted by Pi in `models-store.json` and restored on the next offline start.

### Presets

- `agentic` — chat models that support tool calls and are not sunsetting within a week
- `all` — every chat model (default)
- `free` — free models only
- `id,id,…` — a specific model list

### Server tools

Kenari can run tools server-side when they are declared in the request's `tools` array as `{"type":"kenari:<name>"}`. All server tools are **disabled by default**; enable only the ones you want with `/kenari tools` or `kenari.json` → `"serverTools"`. They are injected only for models whose catalog entry has `toolCall: true`, and your own Pi tools are preserved.

| Tool | Billing | What it does |
| --- | --- | --- |
| `web_search` | paid | Search the web and return results with sources |
| `web_fetch` | paid | Fetch and read a web page as text |
| `x_search` | paid | Search posts on X |
| `datetime` | free | Current date and time |
| `hitung-ppn` | free | Indonesian VAT (PPN) calculator |
| `rupiah-terbilang` | free | Spell an amount of rupiah in Indonesian words |
| `hari-libur` | free | Indonesian public holidays |
| `hari-kerja` | free | Indonesian working-day calculator |
| `jadwal-salat` | free | Indonesian prayer times |
| `kode-pos` | free | Indonesian postal code lookup |
| `baca-qris` | free | Read a QRIS code |
| `kurs-mata-uang` | free | Currency exchange rates |
| `kode-bank` | free | Indonesian bank code lookup |

```text
/kenari tools                 # show all tools and which are enabled
/kenari tools web_search      # enable one tool
/kenari tools web_search,datetime
/kenari tools all             # enable all 13 tools
/kenari tools none            # disable all tools (default)
```

Paid tools are billed per call by Kenari; free tools are not. Restricted API keys need Tools enabled for the key. The tool name `web_search` can collide with a client-side tool of the same name, so avoid declaring a Pi tool with the same name when enabling `web_search`.

## Configuration

Kenari credential, in priority order:

1. `/login kenari` — stored by Pi in `auth.json` (browser sign-in or API key)
2. `KENARI_API_KEY` environment variable
3. `KENARI_API_KEY` in `~/.pi/agent/secrets.json`

Optional files and variables (under `~/.pi/agent`, or `$PI_CODING_AGENT_DIR`):

| Setting | Where | Default |
| --- | --- | --- |
| Preset (`agentic`, `all`, `free`, or a list of ids) | `kenari.json` → `"preset"` or `/kenari preset` | `all` |
| Kenari server tools | `kenari.json` → `"serverTools"` or `/kenari tools` | none |
| USD→IDR rate (skips live FX lookup) | `kenari.json` → `"idrPerUsd"`, or `KENARI_IDR_PER_USD` | live rate |
| Gateway origin | `kenari.json` → `"origin"`, or `KENARI_BASE_URL` | `https://kenari.id` |
| Allow a plain-http gateway | `KENARI_ALLOW_HTTP=1` | off |

## What this extension adds

- **USD pricing** — `micro_idr_per_1m_tokens` is converted to USD per 1M tokens with a live IDR/USD rate (`open.er-api.com`, fallback `frankfurter.dev`), including tier pricing and free models.
- **Explicit defaults** — `contextWindow` and `maxTokens` carry Pi's defaults instead of being omitted, as native providers expect explicit numbers.
- **Per-entry degradation** — a partly malformed catalog degrades entry by entry with warnings instead of failing the whole refresh.
- **IDR display** — Vietnamese-style `Rp` formatting for balance and quota, matching kenari-cli's account screens, plus percent left for quota windows and coupons.
- **Commands and auth** — `/kenari` status, balance, quota, models, refresh and server-tool selection, plus `/login kenari` with browser sign-in (loopback OAuth + PKCE) and manual API key validation against `/v1/account/balance`.
- **Kenari server tools** — opt-in `kenari:*` tools (web search, web fetch, X search, datetime, and free Indonesian utilities) injected into model requests only when enabled and the model supports tool calls.
- **Catalog caching** — a bundled snapshot ships in the package and network refreshes persist to `models-store.json`.

## Development

Try a checkout directly in Pi:

```bash
pi -e .
```

Run the checks:

```bash
npm run typecheck
npm test
npm run refresh        # update data/snapshot.json from the live gateway (needs KENARI_API_KEY)
```

`npm run refresh` reads the live catalog and writes `data/snapshot.json`.

### Releases

This project uses [Changesets](https://changesets.dev). Add a changeset with any user-facing change:

```bash
npm run changeset
```

Releases are automated by the Release workflow using [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers) (OIDC) — no npm token is stored in GitHub.

1. Add a changeset to your pull request with `npm run changeset`.
2. After the pull request is merged to `main`, the workflow opens or updates a **Version Packages** pull request with the version bump and changelog update.
3. Merge the **Version Packages** pull request to publish directly to npm. The workflow runs typecheck and tests, packs the package, and publishes it with provenance.

## Compatibility

This project tracks upstream changes in [kenari-cli](https://github.com/kenarihq/kenari-cli) and [Pi](https://github.com/earendil-works/pi-coding-agent). Backwards compatibility with older versions of either project is not guaranteed; update Pi and `pi-kenari` together.

## License

MIT
