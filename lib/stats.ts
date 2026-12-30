import { query } from './db';
import { TtlCache } from './ttl-cache.mjs';
import { buildFilterClause, filtersKey, type Filters } from './filters';
import { DAY_HOURS, dayEnd } from './day';
import { goalResultsSql } from './goals.mjs';
import { RANGES, resolveRange, type RangeSpec } from './ranges';
import type {
  BreakdownRow,
  StatsResponse,
  TimeseriesPoint,
} from './types';

// Re-exported so server code can import ranges from one place. Client
// components must import from ./ranges directly.
export { RANGES, RANGE_ORDER, isRangeKey, resolveRange } from './ranges';
export type { RangeSpec } from './ranges';

// Interval strings are chosen from this map and interpolated, never taken from
// user input, so no untrusted value reaches the SQL text.
function intervalFor(hours: number, multiplier = 1): string {
  return `${hours * multiplier} hours`;
}

/**
 * The parts every query shares: the filter fragment, the SQL expression for the
 * end of the window, and the full parameter list. The window ends at now(), or
 * at a bound timestamp when a single day is selected.
 */
function scope(base: unknown[], filters: Filters, endAt: Date | null, alias = '') {
  const clause = buildFilterClause(filters, base.length + 1, alias);
  const params = [...base, ...clause.params];
  if (!endAt) return { sql: clause.sql, end: 'now()', params };
  params.push(endAt.toISOString());
  return { sql: clause.sql, end: `$${params.length}::timestamptz`, params };
}

interface CountsRow {
  pageviews: number;
  visitors: number;
  events: number;
}

interface SummaryRow extends CountsRow {
  new_visitors: number;
  single_page_visitors: number;
}

/**
 * Everything the dashboard needs, in one call.
 *
 * Runs its queries against the raw `events`/`visitors` tables. `events` is
 * indexed on (site_id, created_at DESC), so each aggregate is an index scan
 * limited to one tenant's slice of one time window. Beyond roughly ten million
 * rows per site this should read from a rollup table instead; the shape of
 * this function is the seam where that swap happens.
 *
 * `day` is the start of one 24-hour window (see lib/day.mjs). When set it
 * replaces the range's window everywhere, and the series becomes hourly.
 */
export function getStats(
  siteId: string,
  spec: RangeSpec,
  filters: Filters = {},
  day: Date | null = null
): Promise<StatsResponse> {
  return statsCache.get(`${siteId}:${spec.key}:${day?.toISOString() ?? ''}:${filtersKey(filters)}`, () =>
    computeStats(siteId, spec, filters, day)
  );
}

/** Drop cached results, e.g. after goals change so the dashboard reflects them at once. */
export function invalidateStatsCache(): void {
  statsCache.clear();
}

/**
 * Dashboards are read far more often than they change, and each load costs
 * eleven queries over the raw events table. A short TTL bounds that cost per
 * (site, range) regardless of how many people are watching, at the price of
 * numbers up to STATS_CACHE_TTL_MS old. State lives on globalThis so dev hot
 * reloads and separately bundled modules share one cache.
 */
const STATS_CACHE_TTL_MS = 30_000;
const globalCache = globalThis as typeof globalThis & {
  __analyticsStatsCache?: TtlCache<StatsResponse>;
};
const statsCache = (globalCache.__analyticsStatsCache ??= new TtlCache<StatsResponse>({
  ttlMs: STATS_CACHE_TTL_MS,
}));

async function computeStats(
  siteId: string,
  spec: RangeSpec,
  filters: Filters,
  day: Date | null
): Promise<StatsResponse> {
  const hours = day ? DAY_HOURS : spec.hours;
  const window = intervalFor(hours);
  const previousWindowStart = intervalFor(hours, 2);
  const bucket = day ? 'hour' : spec.interval;
  const endAt = day ? dayEnd(day) : null;

  // Every query below is narrowed by the same dashboard filters. Values are
  // bound parameters numbered after each query's own; see lib/filters.mjs.
  const fSummary = scope([siteId, window], filters, endAt, 'e.');
  const fPrevious = scope([siteId, previousWindowStart, window], filters, endAt);
  const fSeries = scope([siteId, window, bucket], filters, endAt, 'e.');
  const fBreakdown = scope([siteId, window], filters, endAt);
  // The activity feed ignores the range (it is always the latest events), but
  // a selected day narrows it like everything else.
  const fRecent = day
    ? scope([siteId, window], filters, endAt)
    : scope([siteId], filters, null);
  const recentWindow = day
    ? ` AND created_at > ${fRecent.end} - $2::interval AND created_at <= ${fRecent.end}`
    : '';

  const [
    summaryResult,
    previousResult,
    timeseriesResult,
    topPagesResult,
    referrersResult,
    countriesResult,
    devicesResult,
    browsersResult,
    operatingSystemsResult,
    customEventsResult,
    goalsResult,
    recentResult,
  ] = await Promise.all([
    // --- current window summary -------------------------------------------
    // One pass over the window in a CTE: per-visitor pageview counts, then
    // scalar aggregates over that. `visitors` is count(DISTINCT ...) and must
    // not be confused with pageviews.
    query<SummaryRow>(
      `WITH bounds AS (
         SELECT ${fSummary.end} - $2::interval AS start_at, ${fSummary.end} AS end_at
       ),
       per_visitor AS (
         SELECT e.visitor_hash,
                bool_or(e.is_new_visitor)                                   AS is_new,
                count(*) FILTER (WHERE e.event_type = 'pageview')::int      AS pageviews
           FROM events e, bounds b
          WHERE e.site_id = $1
            AND e.created_at > b.start_at
            AND e.created_at <= b.end_at${fSummary.sql}
          GROUP BY e.visitor_hash
       )
       SELECT
         coalesce((SELECT sum(pageviews) FROM per_visitor), 0)::int          AS pageviews,
         (SELECT count(*) FROM per_visitor)::int                             AS visitors,
         (SELECT count(*) FROM per_visitor WHERE is_new)::int                AS new_visitors,
         (SELECT count(*) FROM per_visitor WHERE pageviews <= 1)::int        AS single_page_visitors,
         (SELECT count(*)::int FROM events e, bounds b
           WHERE e.site_id = $1
             AND e.created_at > b.start_at
             AND e.created_at <= b.end_at${fSummary.sql}
             AND e.event_type = 'custom')                                    AS events`,
      fSummary.params
    ),

    // --- preceding window, for the delta indicators ------------------------
    query<CountsRow>(
      `SELECT
         count(*) FILTER (WHERE event_type = 'pageview')::int AS pageviews,
         count(DISTINCT visitor_hash)::int                    AS visitors,
         0::int                                               AS events
         FROM events
        WHERE site_id = $1
          AND created_at > ${fPrevious.end} - $2::interval
          AND created_at <= ${fPrevious.end} - $3::interval${fPrevious.sql}`,
      fPrevious.params
    ),

    // --- timeseries, bucketed by hour or day depending on the range --------
    // Previously this always used date_trunc('day', ...), so the 24-hour range
    // produced a two-point chart. The bucket size now follows the range.
    //
    // The series is anchored to the window, not to the calendar: bucket 0 starts
    // exactly `window` ago and the final bucket ends at now(), so the chart sums
    // to the same total as the summary card above it. Anchoring with
    // date_trunc() instead would make the first bucket reach up to one period
    // further back than the window and inflate the total.
    //
    // The step is built as `1 <unit>` rather than `<unit> 1`: Postgres parses
    // 'hour 1' as the interval 00:00:01 (a bare number applies to seconds and the
    // trailing word is ignored), which would generate one bucket per second.
    query<{ bucket: Date; pageviews: number; visitors: number }>(
      `WITH b AS (
         SELECT ${fSeries.end} - $2::interval AS start_at,
                ${fSeries.end}                AS end_at,
                ('1 ' || $3)::interval AS step
       ),
       buckets AS (
         SELECT generate_series(b.start_at, b.end_at - b.step, b.step) AS bucket
           FROM b
       )
       SELECT bk.bucket,
              count(e.id) FILTER (WHERE e.event_type = 'pageview')::int AS pageviews,
              count(DISTINCT e.visitor_hash)::int                      AS visitors
         FROM buckets bk
         LEFT JOIN events e
           ON e.site_id = $1
          AND e.created_at >= bk.bucket
          AND e.created_at < bk.bucket + ('1 ' || $3)::interval${fSeries.sql}
        GROUP BY bk.bucket
        ORDER BY bk.bucket ASC`,
      fSeries.params
    ),

    // --- breakdowns -------------------------------------------------------
    // Grouped by path only, not path+referrer, so the numbers agree with the
    // summary card above.
    query<{ label: string; value: number }>(
      `SELECT path AS label, count(*)::int AS value
         FROM events
        WHERE site_id = $1
          AND created_at > ${fBreakdown.end} - $2::interval AND created_at <= ${fBreakdown.end}
          AND event_type = 'pageview'${fBreakdown.sql}
        GROUP BY path
        ORDER BY value DESC, label ASC
        LIMIT 10`,
      fBreakdown.params
    ),

    query<{ label: string; value: number }>(
      `SELECT coalesce(referrer_domain, 'Direct') AS label, count(*)::int AS value
         FROM events
        WHERE site_id = $1
          AND created_at > ${fBreakdown.end} - $2::interval AND created_at <= ${fBreakdown.end}
          AND event_type = 'pageview'${fBreakdown.sql}
        GROUP BY referrer_domain
        ORDER BY value DESC, label ASC
        LIMIT 10`,
      fBreakdown.params
    ),

    query<{ label: string; value: number }>(
      `SELECT country AS label, count(*)::int AS value
         FROM events
        WHERE site_id = $1
          AND created_at > ${fBreakdown.end} - $2::interval AND created_at <= ${fBreakdown.end}
          AND country IS NOT NULL${fBreakdown.sql}
        GROUP BY country
        ORDER BY value DESC, label ASC
        LIMIT 10`,
      fBreakdown.params
    ),

    query<{ label: string; value: number }>(
      `SELECT coalesce(device, 'Unknown') AS label, count(*)::int AS value
         FROM events
        WHERE site_id = $1 AND created_at > ${fBreakdown.end} - $2::interval AND created_at <= ${fBreakdown.end}${fBreakdown.sql}
        GROUP BY device
        ORDER BY value DESC, label ASC`,
      fBreakdown.params
    ),

    query<{ label: string; value: number }>(
      `SELECT coalesce(browser, 'Unknown') AS label, count(*)::int AS value
         FROM events
        WHERE site_id = $1 AND created_at > ${fBreakdown.end} - $2::interval AND created_at <= ${fBreakdown.end}${fBreakdown.sql}
        GROUP BY browser
        ORDER BY value DESC, label ASC
        LIMIT 8`,
      fBreakdown.params
    ),

    query<{ label: string; value: number }>(
      `SELECT coalesce(os, 'Unknown') AS label, count(*)::int AS value
         FROM events
        WHERE site_id = $1 AND created_at > ${fBreakdown.end} - $2::interval AND created_at <= ${fBreakdown.end}${fBreakdown.sql}
        GROUP BY os
        ORDER BY value DESC, label ASC
        LIMIT 8`,
      fBreakdown.params
    ),

    query<{ label: string; value: number }>(
      `SELECT coalesce(event_name, 'unnamed') AS label, count(*)::int AS value
         FROM events
        WHERE site_id = $1
          AND created_at > ${fBreakdown.end} - $2::interval AND created_at <= ${fBreakdown.end}
          AND event_type = 'custom'${fBreakdown.sql}
        GROUP BY event_name
        ORDER BY value DESC, label ASC
        LIMIT 10`,
      fBreakdown.params
    ),

    // --- goals: same window and filters as everything else ------------------
    query<{
      id: string;
      name: string;
      type: 'event' | 'page';
      value: string;
      created_at: Date;
      conversions: number;
      visitors: number;
    }>(goalResultsSql(fSummary.sql, fSummary.end), fSummary.params),

    query<{
      path: string;
      referrer_domain: string | null;
      country: string | null;
      device: string | null;
      browser: string | null;
      event_type: string;
      event_name: string | null;
      is_new_visitor: boolean;
      created_at: Date;
    }>(
      `SELECT path, referrer_domain, country, device, browser,
              event_type, event_name, is_new_visitor, created_at
         FROM events
        WHERE site_id = $1${recentWindow}${fRecent.sql}
        ORDER BY created_at DESC
        LIMIT 12`,
      fRecent.params
    ),
  ]);

  const summaryRow = summaryResult.rows[0];
  const previousRow = previousResult.rows[0];

  const pageviews = summaryRow?.pageviews ?? 0;
  const visitors = summaryRow?.visitors ?? 0;
  const singlePageVisitors = summaryRow?.single_page_visitors ?? 0;

  return {
    range: spec.key,
    day: day?.toISOString() ?? null,
    interval: bucket,
    summary: {
      pageviews,
      visitors,
      newVisitors: summaryRow?.new_visitors ?? 0,
      bounceRate: visitors > 0 ? (singlePageVisitors / visitors) * 100 : 0,
      events: summaryRow?.events ?? 0,
      pagesPerVisit: visitors > 0 ? Math.round((pageviews / visitors) * 100) / 100 : 0,
    },
    previous: {
      pageviews: previousRow?.pageviews ?? 0,
      visitors: previousRow?.visitors ?? 0,
    },
    timeseries: timeseriesResult.rows.map(
      (row): TimeseriesPoint => ({
        bucket: row.bucket.toISOString(),
        pageviews: row.pageviews,
        visitors: row.visitors,
      })
    ),
    topPages: toBreakdown(topPagesResult.rows),
    topReferrers: toBreakdown(referrersResult.rows),
    topCountries: toBreakdown(countriesResult.rows),
    devices: toBreakdown(devicesResult.rows),
    browsers: toBreakdown(browsersResult.rows),
    operatingSystems: toBreakdown(operatingSystemsResult.rows),
    customEvents: toBreakdown(customEventsResult.rows),
    goals: goalsResult.rows.map((row) => ({
      id: row.id,
      name: row.name,
      type: row.type,
      value: row.value,
      createdAt: row.created_at.toISOString(),
      conversions: row.conversions,
      visitors: row.visitors,
      conversionRate: visitors > 0 ? (row.visitors / visitors) * 100 : null,
    })),
    recent: recentResult.rows.map((row) => ({
      path: row.path,
      referrer: row.referrer_domain,
      country: row.country,
      device: row.device,
      browser: row.browser,
      eventType: row.event_type,
      eventName: row.event_name,
      isNewVisitor: row.is_new_visitor,
      createdAt: row.created_at.toISOString(),
    })),
  };
}

function toBreakdown(rows: { label: string; value: number }[]): BreakdownRow[] {
  return rows.map((row) => ({ label: row.label, value: row.value, meta: null }));
}
