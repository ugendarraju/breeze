-- fork: the platform (server-wide) Anthropic API key, set by a platform admin
-- from Admin -> AI Models instead of ANTHROPIC_API_KEY in the server's .env.
-- The env var still wins when it is set. System-scoped, single-row, no tenant
-- column (same shape as ai_kill_state): only the system DB context can read or
-- write it. The key is stored encrypted (secretCrypto); only its last four
-- characters are kept in clear for the status display.

CREATE TABLE IF NOT EXISTS platform_ai_key (
  id                text PRIMARY KEY DEFAULT 'global',
  api_key_encrypted text NOT NULL,
  key_last4         text NOT NULL,
  -- No FK: the platform admin may be removed later; the row must survive.
  updated_by        uuid,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT platform_ai_key_id_chk CHECK (id = 'global')
);

ALTER TABLE platform_ai_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_ai_key FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'platform_ai_key'
      AND policyname = 'platform_ai_key_system_only'
  ) THEN
    EXECUTE $POLICY$
      CREATE POLICY platform_ai_key_system_only
        ON platform_ai_key
        USING (current_setting('breeze.scope', true) = 'system')
        WITH CHECK (current_setting('breeze.scope', true) = 'system')
    $POLICY$;
  END IF;
END$$;
