'use client';

import { useSyncExternalStore } from 'react';
import { dayEnd } from '@/lib/day';

const subscribe = () => () => {};

/**
 * "Dec 27, 3:00 PM – Dec 28, 3:00 PM" in the viewer's time zone, matching the
 * chart's labels. The server does not know that zone, so the first paint is in
 * UTC and says so.
 */
export function DayLabel({ start }: { start: string }) {
  const inBrowser = useSyncExternalStore(subscribe, () => true, () => false);
  const from = new Date(start);
  const format = (date: Date) =>
    date.toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: inBrowser ? undefined : 'UTC',
    });
  return (
    <>
      {format(from)} – {format(dayEnd(from))}
      {inBrowser ? '' : ' UTC'}
    </>
  );
}
