/** Release labels only. Account boundaries must come from the canonical SQL calendar. */
export interface ReportRelease {
  weekStart: string;
  weekEndExclusive: string;
  deliveryAt: string;
}

function dateKey(value: string): Date {
  const date = new Date(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime())
    || date.toISOString().slice(0, 10) !== value) throw new Error('Invalid reporting date');
  return date;
}

export const EVENING_REPORT_START = '2026-11-30';

export function reportReleaseForWeek(weekStart: string): ReportRelease {
  const monday = dateKey(weekStart);
  if (monday.getUTCDay() !== 1) throw new Error('Reporting week must start Monday');
  const day = (offset: number) => new Date(monday.getTime() + offset * 86400000).toISOString().slice(0, 10);
   // Sunday 06:00 or 18:00 Europe/London is outside the UK clock-change window.
  // Resolve GMT/BST from IANA data.
  const releaseHour = weekStart >= EVENING_REPORT_START ? 18 : 6;
  const hourLabel = String(releaseHour).padStart(2, '0');
  const candidate = new Date(`${day(6)}T${hourLabel}:00:00Z`);
  const hour = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', hour: '2-digit', hourCycle: 'h23',
  }).format(candidate));
  return { weekStart, weekEndExclusive: day(7),
    deliveryAt: new Date(candidate.getTime() - (hour - releaseHour) * 3600000).toISOString() };
}

export function londonWeekStart(now = new Date()): string {
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid observation time');
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const part = (type: string) => parts.find(p => p.type === type)!.value;
  const today = dateKey(`${part('year')}-${part('month')}-${part('day')}`);
  const monday = new Date(today.getTime() - ((today.getUTCDay() + 6) % 7) * 86400000);
  return monday.toISOString().slice(0, 10);
}

export function latestReleasedReportWeek(now: Date): ReportRelease {
  const weekStart = londonWeekStart(now);
  let release = reportReleaseForWeek(weekStart);
  if (now.getTime() < Date.parse(release.deliveryAt)) {
    release = reportReleaseForWeek(new Date(dateKey(weekStart).getTime() - 7 * 86400000).toISOString().slice(0, 10));
  }
  return release;
}
