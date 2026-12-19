import pg from "pg";
import { migrateRollups } from "./rollup-schema.js";
import { migrateMemory } from "./memory-schema.js";
export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
export async function tenant<T>(userId: string, run: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT set_config('observatory.user_id', $1, true)", [userId]);
    const value = await run(db);
    await db.query("COMMIT");
    return value;
  } catch (error) { await db.query("ROLLBACK"); throw error; }
  finally { db.release(); }
}

// Anonymous/public reads use a stable, read-only snapshot. RLS is still
// enforced by setting the tenant on the same connection before any query.
export async function tenantRead<T>(userId: string, run: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await db.query("SELECT set_config('observatory.user_id', $1, true)", [userId]);
    const value = await run(db);
    await db.query("COMMIT");
    return value;
  } catch (error) { await db.query("ROLLBACK"); throw error; }
  finally { db.release(); }
}

export async function migrate() {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(7692)");
    await db.query(`
      CREATE TABLE IF NOT EXISTS users (
        id uuid PRIMARY KEY, email text UNIQUE NOT NULL, password_hash text NOT NULL,
        admin boolean NOT NULL DEFAULT false, fingerprint_secret text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS login_sessions (
        token_hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at timestamptz NOT NULL
      );
      CREATE TABLE IF NOT EXISTS invitations (
        token_hash text PRIMARY KEY, email text NOT NULL, created_by uuid NOT NULL REFERENCES users(id),
        expires_at timestamptz NOT NULL, used_at timestamptz
      );
      CREATE TABLE IF NOT EXISTS api_keys (
        id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name text NOT NULL, token_hash text UNIQUE NOT NULL, encrypted_token text NOT NULL,
        scopes text[] NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), last_used_at timestamptz, revoked_at timestamptz
      );
      CREATE TABLE IF NOT EXISTS events (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, event_id uuid NOT NULL,
        installation_id uuid NOT NULL, received_at timestamptz NOT NULL DEFAULT now(), event jsonb NOT NULL,
        PRIMARY KEY(user_id, event_id)
      );
      CREATE TABLE IF NOT EXISTS entities (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, installation_id uuid NOT NULL,
        kind text NOT NULL, entity_id text NOT NULL, instance_id uuid NOT NULL, machine text NOT NULL,
        project_id text, session_id text, message_id text, observed_at bigint NOT NULL, revision bigint NOT NULL,
        historical boolean NOT NULL, runtime jsonb NOT NULL, data jsonb NOT NULL,
        PRIMARY KEY(user_id, installation_id, kind, entity_id)
      );
      CREATE INDEX IF NOT EXISTS entities_time ON entities(user_id, kind, observed_at);
      CREATE INDEX IF NOT EXISTS entities_session ON entities(user_id, installation_id, session_id, kind);
      CREATE INDEX IF NOT EXISTS entities_model ON entities(user_id, (data->>'provider'), (data->>'model'));
      CREATE INDEX IF NOT EXISTS entities_step_message ON entities(user_id,installation_id,message_id) WHERE kind='step';
      -- JSON extraction is not leakproof, so RLS prevents a correlated lookup from
      -- using a JSON expression as an index condition. A stored column keeps
      -- the lookup indexable without weakening tenant isolation.
      ALTER TABLE entities ADD COLUMN IF NOT EXISTS parent_message_id text GENERATED ALWAYS AS (data->>'parentMessageId') STORED;
      CREATE INDEX IF NOT EXISTS entities_parent_message_lookup ON entities(user_id,installation_id,parent_message_id) WHERE kind='message';
      -- Correlation probes a two-second revision window for each completed attempt.
      CREATE INDEX IF NOT EXISTS entities_live_step_revision ON entities(user_id,installation_id,session_id,revision) WHERE kind='step' AND NOT historical;
      CREATE INDEX IF NOT EXISTS entities_account_time ON entities(user_id,(data->>'account'),observed_at) WHERE kind IN ('step','message','attempt');
      CREATE INDEX IF NOT EXISTS entities_key_time ON entities(user_id,(data->>'credential'),observed_at) WHERE kind IN ('step','message','attempt');
      CREATE INDEX IF NOT EXISTS events_received ON events(user_id, received_at);
      CREATE TABLE IF NOT EXISTS account_aliases (
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, fingerprint text NOT NULL, alias text NOT NULL,
        PRIMARY KEY(user_id, fingerprint)
      );
      CREATE TABLE IF NOT EXISTS prices (
        id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider text NOT NULL, model text NOT NULL, account text, effective_at bigint NOT NULL,
        input numeric NOT NULL CHECK(input >= 0), output numeric NOT NULL CHECK(output >= 0),
        cache_read numeric NOT NULL CHECK(cache_read >= 0), cache_write numeric NOT NULL CHECK(cache_write >= 0),
        currency text NOT NULL DEFAULT 'USD'
      );
      CREATE TABLE IF NOT EXISTS market_rates (
        model_pattern text PRIMARY KEY,
        input numeric NOT NULL CHECK(input >= 0),
        output numeric NOT NULL CHECK(output >= 0),
        cache_read numeric NOT NULL CHECK(cache_read >= 0),
        cache_write numeric NOT NULL CHECK(cache_write >= 0)
      );
      CREATE INDEX IF NOT EXISTS prices_lookup ON prices(user_id,provider,model,effective_at DESC);
      CREATE TABLE IF NOT EXISTS account_assignments (
        id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider text NOT NULL,installation_id uuid,from_time bigint NOT NULL,to_time bigint,
        account text NOT NULL,label text NOT NULL,CHECK(to_time IS NULL OR to_time>from_time)
      );
      INSERT INTO market_rates(model_pattern, input, output, cache_read, cache_write) VALUES
        ('gemini-4-argon', 2.00, 10.00, 0.10, 0.00),
        ('gemini-4-argon-contributor', 2.00, 10.00, 0.10, 0.00),
        ('gemini-4-hydrogen', 1.50, 7.50, 0.075, 0.00),
        ('gemini-4-hydrogen-sonar', 1.50, 7.50, 0.075, 0.00),
        -- Helium succeeds Hydrogen at the same published Standard text rates.
        ('gemini-helium', 1.50, 7.50, 0.075, 0.00),
        ('gemini-4-neon', 3.00, 15.00, 0.15, 0.00),
        ('gemini-4-carbon', 4.00, 20.00, 0.20, 0.00),
        ('gemini-3.8-flash', 0.75, 3.75, 0.075, 0.75),
        -- Tiered/locally served identifiers use a nearby standard-model reference.
        ('gemini-3.8-flash-tiered', 0.75, 3.75, 0.075, 0.75),
        ('gemini-3.7-flash', 0.75, 3.75, 0.075, 0.75),
        ('gemini-3.6-flash', 0.75, 3.75, 0.075, 0.75),
        ('gemini-3.5-flash-lite', 0.30, 2.50, 0.03, 0.30),
        ('gemini-3.5-flash', 1.50, 7.50, 0.15, 1.50),
        ('gemini-3.1-pro', 2.00, 12.00, 0.20, 2.00),
        ('gemini-3.1-flash-lite', 0.30, 2.50, 0.03, 0.30),
        ('gemini-3-flash', 0.50, 3.00, 0.05, 0.50),
        ('gemini-2.5-pro', 1.25, 10.00, 0.125, 0.00),
        ('claude-sonnet-4-6', 3.00, 15.00, 0.30, 3.75),
        ('claude-opus-4-6', 5.00, 25.00, 0.50, 6.25),
        ('claude-opus-4-8', 5.00, 25.00, 0.50, 6.25),
        ('claude-haiku-4-5', 1.00, 5.00, 0.10, 1.25),
        ('claude-haiku-4-5-20251001', 1.00, 5.00, 0.10, 1.25),
        ('claude-haiku-5-5', 0.10, 0.50, 0.01, 0.125),
        ('claude-sonnet-5', 2.00, 10.00, 0.20, 2.50),
        ('claude-sonnet-5-5', 2.00, 10.00, 0.20, 2.50),
        ('claude-opus-5', 5.00, 25.00, 0.50, 6.25),
        ('claude-opus-5-5', 4.00, 20.00, 0.20, 5.00),
        ('claude-fable-5-2', 8.00, 40.00, 0.20, 10.00),
        ('claude-fable-5-1', 10.00, 50.00, 0.25, 12.50),
        ('claude-fable-5', 10.00, 50.00, 1.00, 12.50),
        ('gpt-5.4-mini', 0.75, 4.50, 0.075, 0.00),
        ('gpt-5.6', 5.00, 30.00, 0.50, 6.25),
        ('gpt-5.6-terra', 2.00, 12.00, 0.20, 2.50),
        ('gpt-5.6-sol', 4.00, 20.00, 0.40, 5.00),
        ('gpt-5.6-luna', 0.20, 1.20, 0.02, 0.25),
        ('gpt-6.2-sol', 2.00, 10.00, 0.10, 2.50),
        ('gpt-6.2-sol-fast', 4.00, 20.00, 0.20, 5.00),
        ('gpt-6.2-astra', 8.00, 40.00, 0.40, 10.00),
        -- Standard (<272k) rates; long-context requests bill $16/$60.
        ('gpt-6.3-astra', 8.00, 40.00, 0.40, 10.00),
        ('gpt-6.3-astra-fast', 16.00, 80.00, 0.80, 20.00),
        ('gpt-6.1-sol', 2.00, 10.00, 0.10, 2.50),
        ('gpt-6.1-terra', 1.00, 5.00, 0.05, 1.25),
        ('gpt-6-astra', 10.00, 50.00, 1.00, 12.50),
        ('gpt-6-sol', 2.00, 10.00, 0.20, 2.50),
        ('gpt-6-luna', 0.10, 0.50, 0.01, 0.125),
        ('gpt-5.5', 5.00, 30.00, 0.50, 5.00),
        ('gpt-5.4', 2.50, 15.00, 0.25, 2.50),
        ('gpt-5.3-chat-latest', 1.75, 14.00, 0.175, 1.75),
        ('grok-4.7', 2.00, 6.00, 0.50, 0.00),
        ('glm-5.3-flash', 0.15, 0.50, 0.03, 0.15),
        ('90 - glm-5.3-flash on juwels booster', 0.15, 0.50, 0.03, 0.15),
        ('glm-5.3-fast', 2.80, 8.80, 0.52, 2.80),
        ('glm-5.4', 1.40, 4.40, 0.26, 1.40),
        ('glm-5.3', 1.40, 4.40, 0.26, 1.40),
        -- Mistral's names for the same Z.ai models: docs.mistral.ai/models/zai-glm-5-3-flash
        ('zai-glm-5-3-flash', 0.15, 0.50, 0.03, 0.15),
        ('zai-glm-5-3-flash-vibe', 0.15, 0.50, 0.03, 0.15),
        ('zai-glm-5-3-fast', 2.80, 8.80, 0.52, 2.80),
        ('zai-glm-5-3', 1.40, 4.40, 0.14, 1.40),
        ('zai-glm-5-4', 1.40, 4.40, 0.26, 1.40),
        ('glm-5.2', 1.40, 4.40, 0.26, 1.40),
        ('deepseek-v4-pro', 0.66, 1.98, 0.022, 0.66),
        ('deepseek-v4-flash', 0.22, 0.66, 0.007, 0.22),
        -- OpenRouter standard-model estimates, USD per million tokens; cache writes
        -- fall back to input pricing when no separate rate is available.
        ('deepseek-v4-flash-0731', 0.0434, 0.30, 0.035, 0.0434),
        ('deepseek-flash', 0.15, 0.60, 0.003, 0.15),
        ('deepseek-v4.1-flash', 0.15, 0.60, 0.003, 0.15),
        ('deepseek-v4.1-flash-hzdr', 0.15, 0.60, 0.003, 0.15),
        ('deepseek-v4.1-flash-at-hzdr', 0.15, 0.60, 0.003, 0.15),
        ('15 - deepseek-v4.1-flash on juwels booster', 0.15, 0.60, 0.003, 0.15),
        -- DeepSeek's off-peak reference rate; peak rates are twice as high.
        -- https://api-docs.deepseek.com/quick_start/pricing
        ('deepseek-v4.1-flash-1017', 0.15, 0.60, 0.003, 0.15),
        ('deepseek-v4-1-flash-1017', 0.15, 0.60, 0.003, 0.15),
        -- The 1214 update kept DeepSeek's off-peak reference rates.
        ('deepseek-v4.1-flash-1214', 0.15, 0.60, 0.003, 0.15),
        ('deepseek-v4-1-flash-1214', 0.15, 0.60, 0.003, 0.15),
        ('deepseek-v4.1-flash-fast', 0.30, 1.20, 0.006, 0.30),
        ('deepseek-v4-1-flash-fast', 0.30, 1.20, 0.006, 0.30),
        -- https://docs.mistral.ai/models/mistral-large-4-0
        ('mistral-large-4', 0.70, 2.10, 0.07, 0.70),
        ('mistral-large-4-0', 0.70, 2.10, 0.07, 0.70),
        ('mistral-small-4-119b', 0.15, 0.60, 0.015, 0.15),
        -- https://docs.mistral.ai/models/mistral-5-flash and mistral-5-nano
        ('mistral-5-flash', 0.21, 0.60, 0.025, 0.21),
        ('mistral-5-0-flash', 0.21, 0.60, 0.025, 0.21),
        ('mistral-5-nano', 0.105, 0.30, 0.0125, 0.105),
        ('mistral-5-0-nano', 0.105, 0.30, 0.0125, 0.105),
        ('ministral-3b-latest', 0.10, 0.10, 0.01, 0.00),
        ('minimax-m3.1-flash', 0.15, 0.60, 0.015, 0.00),
        ('minimax-m3', 0.30, 1.20, 0.06, 0.30),
        ('minimax-m4', 0.80, 3.10, 0.05, 0.80),
        ('minimax-m2.7', 0.30, 1.20, 0.06, 0.375),
        ('kimi-k3.1-pro', 2.00, 10.00, 0.20, 2.00),
        ('kimi-k3.1-pro-highspeed', 4.00, 20.00, 0.20, 4.00),
        ('kimi-k3.1-pro-fast', 4.00, 20.00, 0.40, 4.00),
        ('kimi-k3', 3.00, 15.00, 0.30, 3.00),
        ('kimi-k3-1m', 3.00, 15.00, 0.30, 3.00),
        ('90 - kimi-k3 1m on juwels booster', 3.00, 15.00, 0.30, 3.00),
        ('99 - kimi-k3-1m - our best (and slowest) model as of august 2026', 3.00, 15.00, 0.30, 3.00),
        ('kimi-k2.7-code', 0.95, 4.00, 0.19, 0.00),
        ('kimi-k2.7-code-highspeed', 1.90, 8.00, 0.38, 0.00),
        ('kimi-k2.6', 0.95, 4.00, 0.16, 0.00),
        ('qwen3.8-max', 2.00, 6.00, 0.25, 2.50),
        ('qwen3.8-flash', 0.15, 0.47, 0.016, 0.20),
        ('qwen3.8-flash-next-nvfp4', 0.15, 0.47, 0.016, 0.20),
        ('02 - qwen3.8-flash-next-nvfp4, general purpose large model', 0.15, 0.47, 0.016, 0.20),
        ('90 - qwen 3.8-flash-next-125b-awq-w4a16 on juwels booster - an excellent model from september 2026', 0.15, 0.47, 0.016, 0.20),
        ('qwen-3.8-27b', 0.15, 1.875, 0.0375, 0.15),
        ('qwen3.8-27b', 0.15, 1.875, 0.0375, 0.15),
        ('qwen3.8-27b-fp8', 0.15, 1.875, 0.0375, 0.15),
        ('swift-1.5-qwen3.8-27b', 0.15, 1.875, 0.0375, 0.15),
        ('swift-qwen3.8-27b', 0.15, 1.875, 0.0375, 0.15),
        ('90 - qwen 3.8-27b on juwels booster', 0.15, 1.875, 0.0375, 0.15),
        ('07 - qwen3.8-27b-fp8 - multimodal model from aug 2026', 0.15, 1.875, 0.0375, 0.15),
        ('qwen4-max', 1.50, 4.50, 0.075, 1.875),
        ('gpt-oss-120b', 0.15, 0.60, 0.075, 0.15),
        ('01 - gpt-oss-120b - an open model released by openai in august 2025', 0.15, 0.60, 0.075, 0.15),
        ('qwen3.7-plus', 0.40, 1.60, 0.04, 0.50),
        ('longcat-2.0', 0.30, 1.20, 0.006, 0.00),
        ('longcat-2.5', 0.30, 1.20, 0.006, 0.00),
        ('step-5', 1.00, 2.70, 0.10, 0.00),
        ('mimo-v2.5', 0.14, 0.28, 0.0028, 0.00),
        ('mimo-v2.5-pro', 0.435, 0.87, 0.003625, 0.00),
        ('mimo-v2.6-flash', 0.14, 0.28, 0.0028, 0.00),
        ('80 - mimo-v2.6-flash-rl on juwels booster', 0.14, 0.28, 0.0028, 0.00),
        ('mimo-v2.6-pro', 0.435, 0.87, 0.003625, 0.00),
        ('80 - mimo-v2.6-pro-rl on juwels booster', 0.435, 0.87, 0.003625, 0.00),
        ('big-pickle', 0.00, 0.00, 0.00, 0.00),
        -- Ox Alpha's stealth preview was later identified as GLM-5.3-Flash.
        ('x-preview-f', 0.15, 0.50, 0.03, 0.15),
        ('laguna-s-2.1', 0.09, 0.18, 0.009, 0.09),
        ('hy3', 0.14, 0.58, 0.035, 0.14),
        ('hy4', 0.834, 2.501, 0.042, 0.834),
        ('hy4-flash', 0.07, 0.281, 0.003, 0.07),
        ('muse-spark-1.3', 1.25, 4.25, 0.15, 1.25),
        ('muse-ember-1.0', 0.10, 0.50, 0.004, 0.00),
        ('muse-ember-1.1', 0.07, 0.35, 0.002, 0.07),
        ('muse-glimmer-1.5', 0.30, 1.20, 0.04, 0.30),
        ('muse-wonder-1.0', 4.00, 20.00, 0.20, 0.00),
        ('amazon-ergo-1.0', 1.10, 3.30, 0.033, 1.375)
      ON CONFLICT(model_pattern) DO UPDATE SET
        input=EXCLUDED.input, output=EXCLUDED.output, cache_read=EXCLUDED.cache_read, cache_write=EXCLUDED.cache_write
        WHERE (market_rates.input,market_rates.output,market_rates.cache_read,market_rates.cache_write)
          IS DISTINCT FROM (EXCLUDED.input,EXCLUDED.output,EXCLUDED.cache_read,EXCLUDED.cache_write);
      GRANT SELECT ON market_rates TO PUBLIC;
    `);
    await migrateRollups(db);
    await migrateMemory(db);
    for (const table of ["entities", "events", "account_aliases", "prices", "account_assignments", "usage_facts", "usage_hourly", "transport_facts", "transport_hourly", "usage_dirty", "usage_rollup_state", "session_contents", "media_assets", "summaries", "vault_concepts", "vault_claims", "vault_edges", "vault_conflicts", "vault_jobs", "librarian_decisions"]) {
      await db.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
      await db.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      await db.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='${table}' AND policyname='tenant_isolation') THEN
        CREATE POLICY tenant_isolation ON ${table} USING (user_id::text = current_setting('observatory.user_id', true))
        WITH CHECK (user_id::text = current_setting('observatory.user_id', true)); END IF; END $$`);
    }
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; }
  finally { db.release(); }
}
