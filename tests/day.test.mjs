// @ts-check
/**
 * The `day` parameter comes straight from the URL and picks the time window
 * for every query, so only a well-formed past timestamp may get through.
 *
 * Run with:  npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { dayEnd, parseDay } from '../lib/day.mjs';
import { goalResultsSql } from '../lib/goals.mjs';

const NOW = Date.parse('2026-12-30T12:00:00.000Z');

test('parseDay accepts the timestamps the chart produces', () => {
  const iso = '2026-12-27T15:04:05.678Z';
  assert.equal(parseDay(iso, NOW)?.toISOString(), iso);
});

test('parseDay ignores anything else', () => {
  for (const bad of [
    null,
    undefined,
    '',
    '2026-12-27',
    '2026-12-27T15:04:05',
    '2026-02-31T00:00:00.000Z',
    '2026-13-01T00:00:00.000Z',
    "2026-12-27T15:04:05.678Z' OR 1=1",
    '2027-01-01T00:00:00.000Z',
  ]) {
    assert.equal(parseDay(bad, NOW), null, String(bad));
  }
});

test('a day is the 24 hours from its start', () => {
  assert.equal(
    dayEnd(new Date('2026-12-27T15:00:00.000Z')).toISOString(),
    '2026-12-28T15:00:00.000Z'
  );
});

test('goal SQL can end its window at a bound timestamp', () => {
  assert.ok(goalResultsSql('').includes('e.created_at <= now()'));
  const sql = goalResultsSql('', '$3::timestamptz');
  assert.ok(sql.includes('e.created_at <= $3::timestamptz'));
  assert.ok(!sql.includes('now()'));
});
