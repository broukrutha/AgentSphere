const MINUTE = 60_000;

/**
 * When something happened, as you would say it: "Just now", "12 min ago",
 * "Today, 14:20", "Yesterday, 09:05", "3 Dec, 14:20". Put the full date in the
 * title beside it.
 */
export function timeAgo(value: string | number | Date, now = new Date(), locale?: string): string {
  const date = new Date(value);
  const passed = now.getTime() - date.getTime();
  if (Number.isNaN(passed)) return "";
  if (Math.abs(passed) < MINUTE) return "Just now";
  if (passed > 0 && passed < 60 * MINUTE) return `${Math.floor(passed / MINUTE)} min ago`;

  const time = new Intl.DateTimeFormat(locale, { timeStyle: "short" }).format(date);
  const midnight = (day: Date) => new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  // Rounded, since a day is an hour longer or shorter when the clocks change.
  const days = Math.round((midnight(now) - midnight(date)) / (24 * 60 * MINUTE));
  if (days === 0) return `Today, ${time}`;
  if (days === 1) return `Yesterday, ${time}`;
  if (date.getFullYear() !== now.getFullYear()) return new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(date);
  return `${new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(date)}, ${time}`;
}

export function fullDate(value: string | number | Date, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "full", timeStyle: "medium" }).format(new Date(value));
}
