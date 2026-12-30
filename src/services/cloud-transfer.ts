import type { BackupServerSettings } from './settings-service.js';

// kopia sync-to and rclone serve: kopia makes the requests, so rclone's own --transfers does not
// change how many blobs move at once; kopia's --parallel does, and rclone still applies --bwlimit.

export const CLOUD_SYNC_PARALLEL_MAX = 16;
export const BANDWIDTH_LIMIT_MAX_LENGTH = 200;

// rclone 1.76.1's --bwlimit (fs/bwtimetable.go, fs/sizesuffix.go): an upload[:download] pair, or a
// timetable of "[Day-]HH:MM,pair" entries separated by spaces or semicolons.
const RATE = /^(?:[oO][fF][fF]|(\d+(?:\.\d+)?)([kKmMgGtTpPeE](?:[iI]|i[bB])?|[bB])?)$/;
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const WEEKDAYS = new Set([
  'sun',
  'sunday',
  'mon',
  'monday',
  'tue',
  'tuesday',
  'wed',
  'wednesday',
  'thu',
  'thursday',
  'fri',
  'friday',
  'sat',
  'saturday',
]);
// rclone's SizeSuffixMaxValue: larger rates fail to parse.
const RCLONE_SIZE_MAX = 2n ** 63n - 1n;
const UNIT_EXPONENT: Record<string, number> = { k: 1, m: 2, g: 3, t: 4, p: 5, e: 6 };

// kopia's default --max-pack-size: the largest blob a sync copies in one piece.
export const KOPIA_MAX_PACK_BYTES = 20 * 1024 * 1024;
// rclone shares the limit across the blobs in flight, so allow twice the time they need at that rate.
const STALL_RATE_MARGIN = 2;

/** Bytes per second, null for no limit ("off" or 0), undefined when rclone cannot parse it. */
function parseRate(rate: string): number | null | undefined {
  const match = RATE.exec(rate);
  if (!match) return undefined;
  if (match[1] === undefined) return null;
  const suffix = match[2]?.toLowerCase() ?? '';
  const exponent = suffix === 'b' ? 0 : suffix === '' ? 1 : (UNIT_EXPONENT[suffix[0] ?? ''] ?? 0);
  const bytes = rateBytes(match[1], 1024n ** BigInt(exponent));
  if (bytes === undefined) return undefined;
  // rclone stores the rate as whole bytes, so a rate under one byte is no limit at all.
  return bytes > 0n ? Number(bytes) : null;
}

// rclone scales a number that fits in int64 exactly and any other in float64, and refuses both past its maximum.
function rateBytes(amount: string, multiplier: bigint): bigint | undefined {
  if (!amount.includes('.')) {
    const whole = BigInt(amount);
    if (whole <= RCLONE_SIZE_MAX) {
      return whole * multiplier <= RCLONE_SIZE_MAX ? whole * multiplier : undefined;
    }
  }
  const value = Number(amount) * Number(multiplier);
  return value >= Number(RCLONE_SIZE_MAX) ? undefined : BigInt(Math.trunc(value));
}

function parseUploadRate(pair: string): number | null | undefined {
  const [upload = '', download, ...rest] = pair.split(':');
  if (rest.length > 0 || (download !== undefined && parseRate(download) === undefined)) {
    return undefined;
  }
  return parseRate(upload);
}

function parseTimetableEntry(entry: string): number | null | undefined {
  const parts = entry.split(',');
  if (parts.length !== 2) return undefined;
  const [when = '', pair = ''] = parts;
  const day = when.split('-');
  if (day.length > 2) return undefined;
  if (day.length === 2 && !WEEKDAYS.has((day[0] ?? '').toLowerCase())) return undefined;
  if (!TIME.test(day[day.length - 1] ?? '')) return undefined;
  return parseUploadRate(pair);
}

/** The slowest upload rate the limit sets, null when it sets none, undefined when rclone rejects it. */
export function slowestUploadRate(limit: string): number | null | undefined {
  if (!limit.includes(' ') && !limit.includes(',')) return parseUploadRate(limit);
  const entries = limit.split(/[ ;]+/).filter((entry) => entry !== '');
  if (entries.length === 0) return undefined;
  let slowest: number | null = null;
  for (const entry of entries) {
    const rate = parseTimetableEntry(entry);
    if (rate === undefined) return undefined;
    if (rate !== null && (slowest === null || rate < slowest)) slowest = rate;
  }
  return slowest;
}

export type CloudTransferSettings = Pick<
  BackupServerSettings,
  'cloudSyncBandwidthLimit' | 'cloudSyncParallel'
>;

/** Why a cloud transfer setting cannot be saved, or null when it can. */
export function cloudTransferProblem(updates: Partial<BackupServerSettings>): string | null {
  const limit = updates.cloudSyncBandwidthLimit;
  if (limit !== undefined) {
    if (typeof limit !== 'string' || limit.length > BANDWIDTH_LIMIT_MAX_LENGTH) {
      return `cloudSyncBandwidthLimit must be a string of at most ${BANDWIDTH_LIMIT_MAX_LENGTH} characters`;
    }
    if (limit.trim() !== '' && slowestUploadRate(limit.trim()) === undefined) {
      return `cloudSyncBandwidthLimit is not an rclone --bwlimit value: ${limit}`;
    }
  }
  const parallel = updates.cloudSyncParallel;
  if (
    parallel !== undefined &&
    (!Number.isInteger(parallel) || parallel < 1 || parallel > CLOUD_SYNC_PARALLEL_MAX)
  ) {
    return `cloudSyncParallel must be a whole number from 1 to ${CLOUD_SYNC_PARALLEL_MAX}`;
  }
  return null;
}

/** The kopia flags for these settings; none when they are not set, as before they existed. */
export function cloudTransferArgs(settings: CloudTransferSettings): string[] {
  const args: string[] = [];
  if (settings.cloudSyncParallel !== undefined) {
    args.push(`--parallel=${settings.cloudSyncParallel}`);
  }
  const limit = settings.cloudSyncBandwidthLimit?.trim();
  if (limit) args.push(`--rclone-args=--bwlimit=${limit}`);
  return args;
}

/**
 * The stall limit for a sync with these settings. kopia reports a blob only once it is copied, so
 * at a low bandwidth limit the limit grows to the time the blobs in flight need at the slowest rate.
 */
export function syncStallLimitMs(configuredMs: number, settings: CloudTransferSettings): number {
  if (configuredMs <= 0) return configuredMs;
  const rate = slowestUploadRate(settings.cloudSyncBandwidthLimit?.trim() ?? '');
  if (typeof rate !== 'number') return configuredMs;
  const inFlight = settings.cloudSyncParallel ?? 1;
  const neededMs = Math.ceil(((STALL_RATE_MARGIN * inFlight * KOPIA_MAX_PACK_BYTES) / rate) * 1000);
  return Math.max(configuredMs, neededMs);
}
