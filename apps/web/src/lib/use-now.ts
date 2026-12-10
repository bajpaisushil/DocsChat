"use client";

import { useSyncExternalStore } from "react";

/** The current time, refreshed every minute — keeps "Today / Yesterday" labels pure in render. */
let now = Date.now();
const subscribers = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;

function tick() {
  now = Date.now();
  for (const notify of subscribers) notify();
}

function subscribe(notify: () => void) {
  subscribers.add(notify);
  if (timer === null) {
    now = Date.now();
    timer = setInterval(tick, 60_000);
  }
  return () => {
    subscribers.delete(notify);
    if (subscribers.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

export function useNow(): number {
  return useSyncExternalStore(
    subscribe,
    () => now,
    () => now,
  );
}

/** "Good morning" / "Good afternoon" / "Good evening" for the current local time. */
export function useGreeting(): string {
  const hour = new Date(useNow()).getHours();
  if (hour < 5) return "Hello";
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}
