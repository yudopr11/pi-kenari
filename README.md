# pi-kenari

Kenari provider for [Pi](https://github.com/earendil-works/pi-coding-agent): a native provider (no `models.json` block needed), a live model catalog, USD pricing converted from Kenari's IDR rates, and `/kenari` account commands.

## Install

```sh
pi install ./local/path/to/pi-kenari
# or from git
pi install git:github.com/yudopr11/pi-kenari
```

The package ships a bundled catalog snapshot, so it works offline right after install. Remove any legacy `providers.kenari` block from `~/.pi/agent/models.json` — this provider replaces it.

## Configuration

API key (in priority order):

1. `/login kenari` (stored by Pi in `auth.json`)
2. `KENARI_API_KEY` environment variable
3. `KENARI_API_KEY` in `~/.pi/agent/secrets.json`

Optional files and variables (under `~/.pi/agent`, or `$PI_CODING_AGENT_DIR`):

| Setting | Where | Default |
| --- | --- | --- |
| Preset (`agentic`, `all`, `free`, or a list of ids) | `kenari.json` → `"preset"` or `/kenari preset` | `all` |
| USD→IDR rate (skips live FX lookup) | `kenari.json` → `"idrPerUsd"`, or `KENARI_IDR_PER_USD` | live rate |
| Gateway origin | `kenari.json` → `"origin"`, or `KENARI_BASE_URL` | `https://kenari.id` |
| Allow a plain-http gateway | `KENARI_ALLOW_HTTP=1` | off |

Presets:

- `agentic` — chat models that support tool calls and are not sunsetting within a week
- `all` — every chat model
- `free` — free models only
- `id,id,…` — a specific model list

## `/kenari` commands

- `/kenari` or `/kenari status` — gateway, key source, FX rate, model count, balance, plan quota and coupon (money and percent left)
- `/kenari models [filter]` — list rendered models with protocol, thinking, vision, sunset and cost
- `/kenari refresh` — fetch the live catalog and IDR/USD rate now
- `/kenari preset [agentic|all|free|id,id,…]` — show or change the model preset
- `/kenari balance` — account balance only
- `/kenari quota` — plan and coupon quota only, with percent left
- `/kenari help`

Refreshed models are persisted by Pi in `models-store.json` and restored on the next offline start.

## Improvements over kenari-cli's Pi renderer

- **USD pricing** — `micro_idr_per_1m_tokens` is converted to USD per 1M tokens with a live IDR/USD rate (`open.er-api.com`, fallback `frankfurter.dev`), including tier pricing and free models.
- **Explicit defaults** — `contextWindow` / `maxTokens` carry Pi's defaults instead of being omitted, as native providers expect explicit numbers.
- **Per-entry degradation** — a partly malformed catalog degrades entry by entry with warnings instead of failing the whole refresh.
- **IDR display** — Vietnamese-style `Rp` formatting for balance and quota, matching kenari-cli's account screens, plus percent left for quota windows and coupons.
- **Commands and auth** — `/kenari` status, balance, quota, models and refresh, plus `/login kenari` with key validation against `/v1/account/balance`.
- **Catalog caching** — a bundled snapshot ships in the package and network refreshes persist to `models-store.json`.

## Development

```sh
npm run typecheck
npm test
npm run refresh        # update data/snapshot.json from the live gateway (needs KENARI_API_KEY)
```

`npm run refresh` reads the live catalog and writes `data/snapshot.json`.

## License

MIT
