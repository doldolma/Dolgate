import { getFormatLocale } from '../i18n';

/** 고친 때 — "오늘 오전 10:12", "어제 오후 9:40", 그 전이면 "12월 20일 오후 8:14". */
export function formatEditTime(iso: string, now = new Date()): string {
  const time = new Date(iso);
  const locale = getFormatLocale();
  const clock = { hour: 'numeric', minute: '2-digit' } as const;
  const dayOf = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((dayOf(time) - dayOf(now)) / 86_400_000);
  if (days === 0 || days === -1) {
    const day = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(days, 'day');
    return `${day} ${new Intl.DateTimeFormat(locale, clock).format(time)}`;
  }
  return new Intl.DateTimeFormat(locale, {
    ...(time.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
    month: 'short',
    day: 'numeric',
    ...clock,
  }).format(time);
}
