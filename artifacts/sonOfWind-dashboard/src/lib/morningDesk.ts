import {
  BAR_KEY,
  BOOK_DEMO_KEY,
  BOOK_LIVE_KEY,
  MORNING_KEY,
  dropVwapDay,
  istClock,
  loadSettings,
  writeFlatBooks,
} from "./niftyStandardVwapRules.ts";

function morningFlag(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage.getItem(MORNING_KEY);
  } catch {
    return null;
  }
}

function rememberMorning(day: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(MORNING_KEY, day);
  } catch {
    /* ignore */
  }
}

/** First desk open of a new IST day. Settings stay. Both books and the bar key are replaced by a flat book. */
export function runMorningDesk(now = new Date()): void {
  const today = istClock(now).date;
  if (morningFlag() === today) return;
  const settings = loadSettings();
  dropVwapDay();
  writeFlatBooks(today, settings.lots);
  rememberMorning(today);
}

export const MORNING_STORAGE = { BAR_KEY, BOOK_LIVE_KEY, BOOK_DEMO_KEY, MORNING_KEY };
