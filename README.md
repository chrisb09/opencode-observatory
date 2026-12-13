<p align="center">
  <img src="logo.png" width="128" height="128" alt="OpenCode Observatory Logo" />
</p>

# OpenCode Observatory

A private, self-hosted, metadata-only usage dashboard, telemetry collector, durable historical importer, and read-only Model Context Protocol (MCP) server for [OpenCode](https://opencode.ai).

Multiple machines and developers can share one private Observatory instance while retaining isolated, tenant-partitioned usage and credentials.

<p align="center">
  <img src="screenshots/example_light_mode.png" alt="OpenCode Observatory Dashboard" width="100%" />
</p>

---

## Key Capabilities

- **Metadata-Only by Default:** Telemetry captures only metadata (token counts, models, latency, status, sanitized error categories, tool names, and byte counts). Prompt text, response content, reasoning, code files, binary media, and provider API keys are not transmitted unless you explicitly opt into transcript capture (`contentMode`), which redacts credentials on the client and stores media as hashes and descriptions only.
- **Adaptive Visual Analytics:** Interactive charts for Tokens, Recorded Cost, and Market Value (API-rate equivalent). Intervals automatically scale from 1-hour up to calendar months. Features smooth monotone curves and cumulative progression toggles.
- **Accurate Token & Context Accounting:** Normalized token totals prevent double-counting across overlapping cache and reasoning fields. Dedicated **Context Reuse** metrics show token-weighted prompt cache hits, read/write volume, and estimated API savings.
- **Granular Identity & Provider Breakdown:** Hierarchical exploration across Providers, Accounts, and Keys. Accurately distinguishes OAuth sessions from API-key access and allows explicit historical attribution for unattributed legacy sessions.
- **Robust Offline Outbox:** Local SQLite outbox ensures transactional, acknowledged delivery. Telemetry never interrupts or slows down LLM inference streams.
- **In-Session OpenCode Integration:** Tools for real-time status inspection, usage querying, and interactive one-step setup directly inside OpenCode.
- **Modern Responsive Interface:** Built-in Light, Dark, and System theme synchronization (stored in localStorage without page flash), fine-grained output histograms, and two-decimal currency formatting.

---

## Quick Start (Docker Compose)

### Prerequisites
- Docker & Docker Compose (`docker compose` or `docker-compose`)
- Node.js 22+ and npm (for building frontend/server assets)
- Bun 1.3+ (for the plugin CLI and local tests)

### 1. Configure Environment & Persistence
Clone this repository and generate your local encryption and database credentials:

```sh
npm install
npm run build
npm run setup:env
```

`npm run setup:env` generates cryptographically random passwords and a 256-bit encryption key into `.env` (kept private and ignored by Git).

#### Automated Zero-Command Admin Setup
To have the server immediately operational upon launch without executing any manual commands, set your admin credentials in `.env`:

```dotenv
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=your-secure-password-min-12-chars
```

If these environment variables are set, the application container automatically provisions the initial administrator upon startup. If an administrator already exists in the database, these variables are safely ignored.

### 2. Launch Services
Start the PostgreSQL database and application:

```sh
docker compose up -d --build
```

- **Persistent Storage:** The PostgreSQL database is backed by the named Docker volume `pgdata` by default, preserving all telemetry, users, API keys, pricing overrides, and account assignments across restarts and updates. The per-tenant Git knowledge vaults live in the separate named volume `vaultdata` (`/data/vault` in the container). To use a custom host directory for PostgreSQL, set `PGDATA_SOURCE` in `.env` (e.g. `PGDATA_SOURCE=./data/postgres` or `PGDATA_SOURCE=/var/data/observatory`).
- **Port Bindings:**
  - **7692:** Web Dashboard & API (accessible on `http://localhost:7692` or your local network IP).
  - **7693:** PostgreSQL (bound strictly to `127.0.0.1` for local inspection or backups).

Open **http://localhost:7692** in your browser and sign in. Go to **Settings** to generate a Telemetry API Key (starts with `obs_`).

*(Optional: If you did not set `ADMIN_EMAIL` in `.env`, create the first administrator interactively with `docker compose exec -it app node --import tsx apps/server/src/admin.ts` or `npm run setup:admin`.)*

### Optional public demo

The `/public` page offers a live, read-only aggregate dashboard and a separately
labeled synthetic workspace for exploring detailed views. Public analytics are
**disabled by default**. To enable them, explicitly configure one workspace ID
as `PUBLIC_ANALYTICS_TENANT_ID`; it must be a user UUID, not an API key. Every
provider and model in that workspace is then published by its raw identifier.
`PUBLIC_ANALYTICS_PROVIDER_LABELS` and `PUBLIC_ANALYTICS_MODEL_LABELS` are
optional JSON display overrides, not allowlists; unmapped identifiers remain
visible. Model keys use `provider/model` syntax. Review raw provider and model
names before enabling: internal deployment aliases or infrastructure names are
visible to anyone. Compose deployments can put these non-secret settings in a
local, git-ignored `compose.override.yaml`, so ordinary Compose rebuilds retain
the configuration:

```yaml
services:
  app:
    environment:
      PUBLIC_ANALYTICS_TENANT_ID: "workspace-uuid-here"
      # Optional display overrides:
      PUBLIC_ANALYTICS_PROVIDER_LABELS: '{"openai":"OpenAI"}'
      PUBLIC_ANALYTICS_MODEL_LABELS: '{"openai/example-model":"Example Model"}'
```

Only completed hourly intervals within the rolling last seven days are queryable;
custom range boundaries are rounded inward to whole hours. Data
includes model/provider aggregates, tokens, recorded costs, and estimated market
values. These totals and activity patterns are public and visitors can retain
snapshots to build a longer history. Recorded cost is not a bill, and market
value is an estimated API equivalent. Accounts, credential fingerprints,
machines, sessions, prompts and other detailed records are not included in the
live public API. Provider and model identifiers are included, using raw names
unless optional display overrides are configured. Detailed attempt and context-utilization statistics are unavailable
in the live view; the sample workspace is fictional and is never mixed with live
data. Keep your reverse proxy's private-route protections and configure trusted
proxies carefully when using IP-based rate limiting.

---

## Connect the OpenCode Plugin

Add the plugin to your OpenCode configuration (`~/.config/opencode/opencode.json` or `opencode.jsonc`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    // Option 1: Directly via GitHub reference (pinned release tag or rolling main)
    "github:chrisb09/opencode-observatory#v0.1.0"

    // Option 2: Standalone pre-packaged release tarball (~89 KB, fastest install)
    // "https://github.com/chrisb09/opencode-observatory/releases/download/v0.1.0/opencode-observatory-plugin-0.1.0.tgz"

    // Option 3: Local repository clone
    // "/path/to/opencode-observatory"
  ]
}
```

Restart OpenCode once so the plugin is loaded into your session.

### OpenCode V2

Use the V2 entrypoint when running OpenCode 2.x:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "/absolute/path/to/opencode-observatory/packages/plugin/v2"
  ]
}
```

The V2 plugin keeps the same `observatory_setup`, `observatory_status`, and `observatory_usage` tools and the same local configuration. It also provides `observatory_import` to recover missing V2 sessions on demand. Live collection hydrates existing sessions and correlates V2 step and tool events using stable IDs. Attempt-level telemetry uses native HTTP hooks and the AI SDK language hook; providers using other transports still report canonical usage through lifecycle events.

With auto-import enabled, startup recovery reads the current `session_v2` and `session_message` projections read-only, scoped to the plugin's location. `observatory_status` includes the recovery result. Configured plugins reload automatically in V2; `/reload` forces a reload if needed.

Verify the target URL reported by `observatory_status` or the CLI `status` command matches the dashboard you actually use. A healthy localhost collector does not prove delivery to a separate production server. Reconnecting with only an API key preserves the configured server URL.

### Option A: Configure Directly Inside OpenCode (No Terminal Commands)
Once the plugin is added, you can configure it directly inside your chat session with OpenCode:

Simply instruct the assistant:
> *"Connect to Observatory at http://localhost:7692 with key obs_..."*

The assistant uses the built-in `observatory_setup` tool to validate the server URL, verify your API key, save local configuration, and start live telemetry immediately without leaving your session.

### Option B: Configure via Terminal CLI
Alternatively, run the interactive terminal setup without cloning:

```sh
# Via GitHub reference:
bun x github:chrisb09/opencode-observatory setup

# Or via release tarball:
npx https://github.com/chrisb09/opencode-observatory/releases/download/v0.1.0/opencode-observatory-plugin-0.1.0.tgz setup

# Or from local repository clone:
bun packages/plugin/dist/cli.js setup
```

Enter your Observatory server URL (default `http://localhost:7692`) and your `obs_...` telemetry API key.

To remove or reset a prior configuration:

```sh
# Remove client configuration (server URL and API key)
bun x github:chrisb09/opencode-observatory clear

# Remove client configuration and delete the local SQLite outbox database
bun x github:chrisb09/opencode-observatory clear --all
```

---

## Query Statistics Inside OpenCode

### Built-in Plugin Tools
When configured with a read-capable key, the plugin exposes tools directly in OpenCode:
- `observatory_status`: Check local outbox delivery health and pending queue counts.
- `observatory_usage`: Query centralized usage, model breakdowns, and token statistics across any timeframe.
- `observatory_summarize` (V2): Generate message/session summaries and vault claims from local sessions using the configured model fallback chain.
- `observatory_import` (V2): Recover missing V2 session metadata and transcripts from local history.
- `observatory_setup`: Connect, update, or disconnect (with `clear: true`) your Observatory connection on the fly. Accepts `contentMode: "off" | "text" | "full"` to opt into transcript capture.

### Model Context Protocol (MCP) Server
To expose the full read-only analytics suite as MCP tools to OpenCode or Claude Desktop, generate your configuration:

```sh
bun packages/plugin/dist/cli.js mcp-config
```

Merge the generated `mcp.observatory` block into your `opencode.json`. The endpoint operates over Streamable HTTP at `/mcp` with Bearer authentication.

Available MCP tools:
- `usage_summary`
- `usage_timeseries`
- `compare_models`
- `list_accounts`
- `list_machines`
- `list_sessions`
- `session_details`
- `request_attempts`
- `tool_executions`
- `error_breakdown`
- Session memory: `search_sessions`, `session_transcript`, `session_summaries`
- Knowledge vault: `vault_concepts`, `vault_claims`, `vault_conflicts`, `vault_note`, `vault_log`, `search_vault`

### Session Memory & Knowledge Vault (Opt-in)

Transcript capture is disabled by default. Enable it through `observatory_setup`:

| Mode | Captured |
| :--- | :--- |
| `off` | Metadata only (default) |
| `text` | Prompts, responses, reasoning, compaction, media descriptors |
| `full` | `text` plus capped tool input/output (head + tail, 8 KB) |

- **Client-side scrubbing:** Bearer tokens, `sk-…`, `obs_…`, GitHub/AWS/Slack/GitLab tokens, PEM private keys, `.env` assignments, JSON secret fields, and secret query parameters are replaced before text enters the local SQLite content queue.
- **Media is never uploaded:** the client records a SHA-256 hash, MIME type, byte size, image dimensions when locally available, and an optional model-generated description. Historical `file://` attachments that no longer exist are marked `local_missing`.
- **Cross-machine recall:** `search_sessions` searches scrubbed transcripts from every machine; `session_transcript` pages through parts and `session_summaries` returns model digests.
- **Vault:** extracted claims carry a stable subject, scope (`global`, `project:<id>`, or `machine:<host>`), evidence tier, source validity time, and provenance down to session/message/part. The server folds them bitemporally, so an older session imported later from another machine cannot overwrite newer truth. Conflicting claims remain visible as `disputed` instead of being silently resolved.
- **Git history:** one repository per tenant under `vaultdata`, rendered as Markdown concept notes with curated-prose regions. Commits carry `X-Observatory-Installation`, `-Machine`, `-Root-Session`, `-Evidence-Session`, `-Messages`, `-Agent`, `-Model`, and `-Prompt-Version` trailers for `git log`/`git blame` style provenance.

### Model Summaries

Summaries are opt-in via `summaryMode`:

| Mode | Behavior |
| :--- | :--- |
| `off` | No summarization (default) |
| `manual` | Use the V2 `observatory_summarize` tool |
| `live` | Summarize a session when it completes or goes idle |

`summaryModels` is an ordered fallback list. The default is:

```text
antigravity/antigravity-gemini-3.8-flash#high
opencode-go/deepseek-v4.1-flash#max
```

For each session the V2 worker reads the local `session_v2`/`session_message` projections, redacts credentials, builds a bounded transcript prompt, and asks the model for one JSON object containing message digests, a session summary, and candidate claims. It validates the response, posts summaries to `/api/summaries`, and posts claims to `/api/vault/claims` only for **root sessions**; subagent child sessions receive summaries but never promote claims. Model output and prompts are secret-scrubbed before either leaves the process. Failed generations fall back to the next model and are recorded in the local `summary_state` table with retry limits.

---

## Historical Import & Offline Queue

### Importing Past Sessions
The historical importer reads OpenCode's local SQLite database (`opencode.db`) **read-only**, processes session snapshots, and enqueues sanitized metadata for delivery:

The CLI supports both legacy tables and V2 projections, with separate transactional checkpoints. V2 recovery uses persisted message IDs and does not manufacture additional steps, so overlapping live telemetry and migrated V1 history are not counted twice. Historical account credentials are never inferred from the currently active account.

```sh
# Incremental import (picks up new/updated sessions)
bun packages/plugin/dist/cli.js import

# Full historical rescan
bun packages/plugin/dist/cli.js import --all
```

Imported data captures past session relationships, model steps, tool timings, token usages, and recorded errors. Because older sessions never recorded original account/key identities, Observatory labels them as `unassigned` and provides an **Account Assignments** interface to attribute known historical periods to specific accounts.

### Outbox Diagnostics & Replay
The local outbox database is located at `$XDG_DATA_HOME/opencode-observatory/outbox.db`.

```sh
bun packages/plugin/dist/cli.js status   # View pending/acknowledged queue count
bun packages/plugin/dist/cli.js flush    # Force immediate drain of pending events
bun packages/plugin/dist/cli.js replay   # Reset acknowledged state to replay history to a new server
```

---

## Architecture & Security

- **Row-Level Security (RLS):** Every database tenant query operates within a PostgreSQL transaction enforcing `user_id` row-level security. Database credentials used by the application cannot bypass RLS.
- **Token Normalization:** Automatically reconciles differences between provider-reported inclusive prompt counters and OpenCode's exclusive counters.
- **Analytics:** Canonical usage facts feed automatically maintained hourly aggregates through PostgreSQL statement triggers. Totals, breakdowns, and charts combine these buckets with exact boundary facts, preserving missing-value and percentile semantics. Bounded fact refreshes run inline with ingestion; warranted full rebuilds run on a background worker so requests never carry them. Tenant-isolated caches avoid repeated work. See [rollup design, maintenance, and benchmarks](scripts/rollups.md).
- **Reverse Proxy / LAN Deployment:** Set `PUBLIC_URL` in `.env` to your external URL (e.g. `http://192.168.1.148:7692` or `https://observatory.yourdomain.com`). This ensures secure cookie configuration and origin protection. Raise your proxy's read timeout well above the default (e.g. `proxy_read_timeout 300s;` in nginx) so legitimate long-running requests are not killed mid-transaction.

---

## Development & Verification

```sh
# Run typechecking across all workspaces
npm run typecheck

# Run unit tests
npm test

# Run PostgreSQL integration test suite
npm run test:integration

# Run isolated OpenCode provider smoke test
npm run test:opencode

# Run full browser end-to-end smoke test (Playwright)
npm run test:browser

# Run analytics performance benchmark against local database
npm run benchmark:analytics

# Audit canonical usage models without a market-rate match
npm run audit:pricing -- --unpriced
```

The pricing audit is read-only and prints model identifiers and aggregate counts; it does not
print credentials, tenant identities, or telemetry payloads. Use it after a provider releases
a model to identify usage that still has no reference market rate.
Market values are indicative estimates, not billing records: locally hosted or renamed models
may use the rate of a comparable model, including OpenRouter reference prices, and providers,
time tiers, quantization and cache behavior can differ. When no separate cache-write rate is
available, some estimates use the input rate. Calls without usable token counts remain unknown.

The benchmark runs three samples per operation, explicitly clearing its own process-local
cache before each uncached sample and immediately repeating the request to measure reuse.
It covers 1/7/30/90-day and all-history analytics, representative filters, dimensions,
machine inventory, and paginated listings. Output includes median/min/max function time,
SQL/driver time and rows returned, repeat-query counts, JSON serialization time, and payload size.
It reports returned item counts separately from matching calls/records, plus analytics
component timings for shared fact loading, totals, charts, each breakdown, distributions,
and transport/context statistics. Component work is observed on cache misses; exact
cache hits skip those calculations. See [the measured baseline](scripts/analytics-baseline.md).
The [physical clustering experiment](scripts/clustering-baseline.md) compares the
same fixed workloads before and after clustering a disposable database copy.
For detailed diagnostics of the retained raw implementation, run `node --import tsx scripts/profile-analytics-loading.ts`
with `DATABASE_URL` configured (optionally `--only=all --rounds=3`). It separates
normalization, SQL/driver work, server output formatting, wire volume, Node CPU,
and reported GC activity. See [the loading profile](scripts/loading-profile-baseline.md)
for measured results and interpretation of overlapping timings.
It also checks how shifting a seven-day window by 1 ms affects cache reuse.

```sh
npm run benchmark:analytics -- --rounds=1
npm run benchmark:analytics -- --only="machine inventory"
```

Measurements exclude HTTP and browser rendering; PostgreSQL buffers are not flushed.
The benchmark selects the first administrator's tenant and only reads database data.
It does not clear the running application's cache. Failed operations are reported and
produce a nonzero exit status. With just three samples, use these as a diagnostic baseline,
not a load-test percentile estimate.

---

## License

MIT
