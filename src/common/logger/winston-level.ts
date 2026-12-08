/**
 * The winston level of each `LOG_LEVEL` value. `warning` and `notice` are
 * syslog names that match no winston level: passed through unmapped, the
 * logger drops every record.
 */
const WINSTON_LEVELS: Record<string, string> = {
  error: 'error',
  warning: 'warn',
  notice: 'info',
  info: 'info',
  debug: 'debug',
};

/** The values that `LOG_LEVEL` accepts. */
export const LOG_LEVELS = Object.keys(WINSTON_LEVELS);

export const toWinstonLevel = (level: string): string =>
  WINSTON_LEVELS[level] ?? 'info';
