// @ts-check
/**
 * The "one day" view, opened by clicking a point on the daily chart.
 *
 * A day here is the chart's bucket, not a calendar date: the daily series is
 * anchored to the moment the page loaded, so a point covers the 24 hours from
 * its own start. The URL carries that start time, which keeps the numbers in
 * the day view equal to the point that was clicked.
 */

export const DAY_HOURS = 24;

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/**
 * Parse the untrusted `day` query parameter. Anything that is not a full UTC
 * timestamp in the past is ignored, which falls back to the normal range view.
 *
 * @param {string | null | undefined} value
 * @param {number} [now]
 * @returns {Date | null} start of the 24-hour window
 */
export function parseDay(value, now = Date.now()) {
  if (!value || !ISO_UTC.test(value)) return null;
  const start = new Date(value);
  const time = start.getTime();
  if (Number.isNaN(time) || time >= now) return null;
  // Date rolls impossible dates over (Feb 31 becomes Mar 3); reject them.
  if (start.toISOString().slice(0, 19) !== value.slice(0, 19)) return null;
  return start;
}

/** @param {Date} start */
export function dayEnd(start) {
  return new Date(start.getTime() + DAY_HOURS * 3_600_000);
}
