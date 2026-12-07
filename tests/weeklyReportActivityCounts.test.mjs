import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sql = readFileSync(
  new URL(
    '../supabase/migrations/20261207100000_weekly_report_activity_counts.sql',
    import.meta.url
  ),
  'utf8'
);

test('creates a shared activity counting function', () => {
  assert.match(sql,
    /CREATE OR REPLACE FUNCTION public\.weekly_report_activity_counts/i);
});

test('counts completed app workouts', () => {
  assert.match(sql, /FROM public\.workout_sessions s/i);
});

test('does not double count workout completion records', () => {
  assert.doesNotMatch(sql, /FROM public\.workout_completions/i);
});

test('includes manual Body activities', () => {
  assert.match(sql, /a\.pillar = 'body'/);
});

test('includes manual Bond activities', () => {
  assert.match(sql, /a\.pillar = 'bond'/);
});

test('includes existing Bond logs', () => {
  assert.match(sql, /FROM public\.bond_logs b/i);
});

test('includes only completed Present Dad sessions', () => {
  assert.match(sql,
    /FROM public\.present_dad_sessions p[\s\S]*?p\.status = 'completed'/i);
});

test('isolates all activity sources by account', () => {
  for (const alias of ['s', 'a', 'b', 'p']) {
    assert.match(sql,
      new RegExp(`${alias}\\.user_id = p_user_id`));
  }

  assert.equal(
    [...sql.matchAll(/a\.user_id = p_user_id/g)].length,
    2
  );
});

test('respects timestamp reporting boundaries', () => {
  for (const field of [
    's.performed_at',
    'b.created_at',
    'p.completed_at'
  ]) {
    assert.ok(sql.includes(`${field} >= p_starts_at`));
    assert.ok(sql.includes(`${field} < p_ends_at`));
    assert.ok(sql.includes(`${field} <= p_observed_at`));
  }
});

test('excludes workouts recorded after capture', () => {
  assert.match(sql, /s\.created_at <= p_observed_at/);
});

test('respects manual activity dates and capture cutoff', () => {
  for (const condition of [
    'a.activity_date >= p_week_start',
    'a.activity_date < p_week_start + 7',
    'a.activity_date <= p_account_date',
    'a.logged_at <= p_observed_at'
  ]) {
    assert.equal(sql.split(condition).length - 1, 2);
  }
});

test('restricts direct function execution', () => {
  assert.match(sql, /SECURITY INVOKER/i);
  assert.match(sql, /FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /TO service_role/i);
});

test('integrates counting into the shared report generator', () => {
  assert.match(sql,
    /public\.build_weekly_report_candidate\(uuid,date,timestamptz\)/);

  assert.match(sql,
    /into workouts, bonds\s+from public\.weekly_report_activity_counts/i);
});

test('aborts if the existing generator definition is unexpected', () => {
  assert.match(sql, /start_pos = 0 OR end_pos <= start_pos/);
  assert.match(sql, /RAISE EXCEPTION/i);
});

test('does not modify existing snapshots during migration', () => {
  assert.doesNotMatch(sql,
    /(?:UPDATE|DELETE FROM|INSERT INTO)\s+public\.weekly_report_snapshots/i);
});

test('does not modify scoring configuration or notification delivery', () => {
  assert.doesNotMatch(sql,
    /(?:UPDATE|DELETE FROM|INSERT INTO)\s+public\.(?:activity_score_config|body_bond_score_model_config|notification_delivery_claims|notification_inbox_events)/i);
});
