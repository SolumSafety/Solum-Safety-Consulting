#!/usr/bin/env python3
"""Test only the disposable UNIX-socket PostgreSQL cluster, never a hosted database."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import subprocess
import uuid

SOCKET = '/tmp/solum-test-pg-socket'
PORT = '55432'
DB = 'solum_credit_test_' + uuid.uuid4().hex[:12]
ROOT = Path(__file__).resolve().parents[1]
MIGRATION = ROOT / 'supabase/migrations/202612030001_atomic_solly_credits.sql'
assert SOCKET.startswith('/tmp/solum-test-') and DB.startswith('solum_credit_test_')


def run(sql, *, database=DB, expect_error=False):
    result = subprocess.run(['psql', '-X', '-h', SOCKET, '-p', PORT, '-d', database,
                             '-v', 'ON_ERROR_STOP=1', '-At'], input=sql, text=True,
                            capture_output=True)
    if expect_error:
        assert result.returncode != 0, 'Expected SQL to be refused'
    elif result.returncode:
        raise AssertionError(result.stderr)
    return result.stdout.strip()


def grant(email, session, credits=10, amount=1000, *, expect_error=False, role='service_role'):
    # All parameters are fixed, synthetic test fixtures, not untrusted input.
    sql = f"SET ROLE {role}; SELECT public.grant_solly_credits_purchase('{email}', '{session}', {credits}, {amount}, 'aud');"
    return run(sql, expect_error=expect_error).splitlines()[-1:]


def balance(email):
    return int(run(f"SELECT COALESCE((SELECT credits_remaining FROM public.solly_credits WHERE email='{email}'), 0);"))


def ledger_count(session=None):
    predicate = f" WHERE stripe_checkout_session_id='{session}'" if session else ''
    return int(run('SELECT count(*) FROM public.solly_credit_purchases' + predicate + ';'))


subprocess.run(['createdb', '-h', SOCKET, '-p', PORT, DB], check=True)
try:
    run("""
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
    END $$;
    CREATE TABLE public.solly_credit_purchases (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email text NOT NULL,
      stripe_checkout_session_id text UNIQUE,
      credits_granted integer NOT NULL DEFAULT 10,
      amount_cents integer NOT NULL DEFAULT 1000,
      currency text NOT NULL DEFAULT 'aud',
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE public.solly_credits (
      email text PRIMARY KEY,
      credits_remaining integer NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    """)
    run(MIGRATION.read_text())
    run(MIGRATION.read_text())
    checks = 1  # migration is rerunnable

    with ThreadPoolExecutor(max_workers=8) as pool:
        outcomes = list(pool.map(lambda _: grant('Concurrent@Example.com', 'cs_test_duplicate'), range(16)))
    assert sum(result == ['t'] for result in outcomes) == 1
    assert ledger_count('cs_test_duplicate') == 1
    assert balance('concurrent@example.com') == 10
    checks += 3

    distinct_sessions = [f'cs_test_distinct_{index}' for index in range(16)]
    with ThreadPoolExecutor(max_workers=8) as pool:
        outcomes = list(pool.map(lambda session: grant('distinct@example.com', session), distinct_sessions))
    assert all(result == ['t'] for result in outcomes)
    assert balance('distinct@example.com') == len(distinct_sessions) * 10
    checks += 2

    run("""
    CREATE FUNCTION public.inject_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.email='rollback@example.com' THEN RAISE EXCEPTION 'Injected local-test failure'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER local_test_failure BEFORE INSERT OR UPDATE ON public.solly_credits
      FOR EACH ROW EXECUTE FUNCTION public.inject_test_failure();
    """)
    grant('rollback@example.com', 'cs_test_rollback', expect_error=True)
    assert ledger_count('cs_test_rollback') == 0
    assert balance('rollback@example.com') == 0
    run('DROP TRIGGER local_test_failure ON public.solly_credits; DROP FUNCTION public.inject_test_failure();')
    assert grant('rollback@example.com', 'cs_test_rollback') == ['t']
    assert balance('rollback@example.com') == 10
    checks += 4

    run("INSERT INTO public.solly_credit_purchases(email,stripe_checkout_session_id,credits_granted,amount_cents) VALUES('refunded@example.com','cs_test_refunded',0,1000);")
    assert grant('refunded@example.com', 'cs_test_refunded') == ['f']
    assert balance('refunded@example.com') == 0
    checks += 2

    for role in ['anon', 'authenticated']:
        grant('blocked@example.com', 'cs_test_blocked_' + role, role=role, expect_error=True)
        assert ledger_count('cs_test_blocked_' + role) == 0
        checks += 1

    for session, credits, amount in [('cs_test_bad_credits', 0, 1000), ('cs_test_bad_amount', 10, -1)]:
        grant('invalid@example.com', session, credits=credits, amount=amount, expect_error=True)
        assert ledger_count(session) == 0
        checks += 1
    grant('invalid-email', 'cs_test_bad_email', expect_error=True)
    assert ledger_count('cs_test_bad_email') == 0
    checks += 1

    run("INSERT INTO public.solly_credits(email,credits_remaining) VALUES('net@example.com',100);")
    def change(index):
        if index % 2:
            grant('net@example.com', 'cs_test_net_' + str(index))
        else:
            run("UPDATE public.solly_credits SET credits_remaining=credits_remaining-1 WHERE email='net@example.com' AND credits_remaining>0;")
    changes = list(range(20))
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(change, changes))
    expected = 100 + sum(10 if index % 2 else -1 for index in changes)
    assert balance('net@example.com') == expected
    checks += 1
    print(f'PASS: {checks} real PostgreSQL transaction assertions, including concurrent grants/debits; synthetic local data only.')
finally:
    subprocess.run(['dropdb', '-h', SOCKET, '-p', PORT, DB], check=True)
