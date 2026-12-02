-- Apply before deploying the webhook that calls this RPC. Existing balances
-- and historical purchase rows are deliberately not repaired or recomputed.
BEGIN;

-- Keep the existing unique key. On older environments only, add an equivalent
-- constraint if absent. Existing duplicates cause failure, never deduplication.
DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS c
    JOIN pg_catalog.pg_attribute AS a
      ON a.attrelid = c.conrelid AND a.attname = 'stripe_checkout_session_id'
    WHERE c.conrelid = 'public.solly_credit_purchases'::regclass
      AND c.contype IN ('u', 'p')
      AND c.conkey = ARRAY[a.attnum]::smallint[]
  ) THEN
    ALTER TABLE public.solly_credit_purchases
      ADD CONSTRAINT solly_credit_purchases_stripe_checkout_session_id_key
      UNIQUE (stripe_checkout_session_id);
  END IF;
END;
$migration$;

CREATE OR REPLACE FUNCTION public.grant_solly_credits_purchase(
  p_email text,
  p_session_id text,
  p_credits integer,
  p_amount_cents integer,
  p_currency text DEFAULT 'aud'
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_email text := lower(btrim(p_email));
  v_purchase_id uuid;
BEGIN
  IF v_email IS NULL OR length(v_email) > 320
     OR v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' THEN
    RAISE EXCEPTION 'A valid purchase email is required' USING ERRCODE = '22023';
  END IF;
  IF p_session_id IS NULL OR length(p_session_id) > 255
     OR p_session_id !~ '^cs_[A-Za-z0-9_]+$' THEN
    RAISE EXCEPTION 'A valid Checkout Session ID is required' USING ERRCODE = '22023';
  END IF;
  IF p_credits IS NULL OR p_credits <= 0 THEN
    RAISE EXCEPTION 'Credits must be a positive integer' USING ERRCODE = '22023';
  END IF;
  IF p_amount_cents IS NULL OR p_amount_cents < 0 THEN
    RAISE EXCEPTION 'Amount must be non-negative' USING ERRCODE = '22023';
  END IF;
  IF p_currency IS NULL OR p_currency !~ '^[a-z]{3}$' THEN
    RAISE EXCEPTION 'Currency must be a lowercase three-letter code' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.solly_credit_purchases (
    email, stripe_checkout_session_id, credits_granted, amount_cents, currency
  ) VALUES (v_email, p_session_id, p_credits, p_amount_cents, p_currency)
  ON CONFLICT (stripe_checkout_session_id) DO NOTHING
  RETURNING id INTO v_purchase_id;

  IF v_purchase_id IS NULL THEN
    -- Duplicate deliveries and zero-credit refund tombstones are both no-ops.
    RETURN false;
  END IF;

  INSERT INTO public.solly_credits (email, credits_remaining, updated_at)
  VALUES (v_email, p_credits, now())
  ON CONFLICT (email) DO UPDATE
    SET credits_remaining = public.solly_credits.credits_remaining + EXCLUDED.credits_remaining,
        updated_at = now();

  -- No exception handler: any failed balance increment rolls back the purchase
  -- marker too. Concurrent sessions serialize on the email balance row.
  RETURN true;
END;
$function$;

-- PostgreSQL grants new functions to PUBLIC by default. Remove every client
-- role explicitly; only the backend service role may execute this grant.
REVOKE ALL ON FUNCTION public.grant_solly_credits_purchase(text, text, integer, integer, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.grant_solly_credits_purchase(text, text, integer, integer, text)
  TO service_role;

COMMIT;
