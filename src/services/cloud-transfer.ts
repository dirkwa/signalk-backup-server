import type { BackupServerSettings } from './settings-service.js';

// kopia sync-to and rclone serve: kopia makes the requests, so rclone's own --transfers does not
// change how many blobs move at once; kopia's --parallel does, and rclone still applies --bwlimit.

export const CLOUD_SYNC_PARALLEL_MAX = 16;
export const BANDWIDTH_LIMIT_MAX_LENGTH = 200;

// rclone 1.76.1's --bwlimit (fs/bwtimetable.go, fs/sizesuffix.go): an upload[:download] pair, or a
// timetable of "[Day-]HH:MM,pair" entries separated by spaces or semicolons. Amounts follow Go's
// strconv.ParseInt and ParseFloat.
const INTEGER = /^[+-]?\d+$/;
const DECIMAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const HEX_FLOAT =
  /^([+-]?)0[xX]((?:_?[\da-fA-F])+(?:\.(?:[\da-fA-F](?:_?[\da-fA-F])*)?)?|\.[\da-fA-F](?:_?[\da-fA-F])*)[pP]([+-]?\d(?:_?\d)*)$/;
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
const INT64_MIN = -(2n ** 63n);
const UNIT_EXPONENT: Record<string, number> = { k: 1, m: 2, g: 3, t: 4, p: 5, e: 6 };
// rclone's HTTP server gives a request this long by default (lib/http server_read_timeout and server_write_timeout).
const RCLONE_SERVER_TIMEOUT_SECONDS = 60 * 60;

// kopia's default --max-pack-size: the largest blob a sync copies in one piece.
export const KOPIA_MAX_PACK_BYTES = 20 * 1024 * 1024;
// rclone shares the limit across the blobs in flight, so allow twice the time they need at that rate.
const STALL_RATE_MARGIN = 2;

interface RatePair {
  upload: number | null;
  download: number | null;
}

/** Bytes per second, null for no limit ("off" or 0), undefined when rclone cannot parse it. */
function parseRate(rate: string): number | null | undefined {
  if (rate.toLowerCase() === 'off') return null;
  const amount = splitUnit(rate);
  if (amount === undefined) return undefined;
  const bytes = rateBytes(amount.value, 1024n ** BigInt(amount.exponent));
  if (bytes === undefined) return undefined;
  // rclone stores the rate as whole bytes, so a rate under one byte is no limit at all.
  return bytes > 0n ? Number(bytes) : null;
}

// rclone reads the unit from the end: none (KiB), b, a multiplier letter, or one followed by i or iB.
function splitUnit(rate: string): { value: string; exponent: number } | undefined {
  const last = rate.slice(-1);
  if (/[\d.]/.test(last)) return { value: rate, exponent: 1 };
  if (last === 'b' || last === 'B') {
    if (rate.length > 2 && rate.at(-2) === 'i') return unitBefore(rate, 3);
    return { value: rate.slice(0, -1), exponent: 0 };
  }
  if (last === 'i' || last === 'I') return rate.length > 1 ? unitBefore(rate, 2) : undefined;
  return unitBefore(rate, 1);
}

function unitBefore(rate: string, length: number): { value: string; exponent: number } | undefined {
  const exponent = UNIT_EXPONENT[(rate.at(-length) ?? '').toLowerCase()];
  return exponent === undefined ? undefined : { value: rate.slice(0, -length), exponent };
}

// rclone scales an amount that ParseInt reads exactly in int64, and any other ParseFloat reads in
// float64, and refuses both past its maximum.
function rateBytes(amount: string, multiplier: bigint): bigint | undefined {
  if (INTEGER.test(amount)) {
    const whole = BigInt(amount);
    if (whole >= INT64_MIN && whole <= RCLONE_SIZE_MAX) {
      if (whole < 0n) return undefined;
      return whole * multiplier <= RCLONE_SIZE_MAX ? whole * multiplier : undefined;
    }
  }
  const value = parseGoFloat(amount);
  if (value === undefined || value < 0) return undefined;
  const bytes = value * Number(multiplier);
  return bytes >= Number(RCLONE_SIZE_MAX) ? undefined : BigInt(Math.trunc(bytes));
}

function parseGoFloat(amount: string): number | undefined {
  if (DECIMAL.test(amount)) return Number(amount);
  const hex = HEX_FLOAT.exec(amount);
  if (!hex) return undefined;
  const mantissa = (hex[2] ?? '').replace(/_/g, '');
  const exponent = Number((hex[3] ?? '').replace(/_/g, ''));
  const [whole = '', fraction = ''] = mantissa.split('.');
  const value = Number(BigInt(`0x${whole}${fraction}`)) * 2 ** (exponent - 4 * fraction.length);
  return hex[1] === '-' ? -value : value;
}

function parsePair(pair: string): RatePair | undefined {
  const colon = pair.indexOf(':');
  const upload = parseRate(colon < 0 ? pair : pair.slice(0, colon));
  if (upload === undefined) return undefined;
  if (colon < 0) return { upload, download: upload };
  const download = parseRate(pair.slice(colon + 1));
  return download === undefined ? undefined : { upload, download };
}

function parseTimetableEntry(entry: string): RatePair | undefined {
  const parts = entry.split(',');
  if (parts.length !== 2) return undefined;
  const [when = '', pair = ''] = parts;
  const day = when.split('-');
  if (day.length > 2) return undefined;
  if (day.length === 2 && !WEEKDAYS.has((day[0] ?? '').toLowerCase())) return undefined;
  if (!TIME.test(day[day.length - 1] ?? '')) return undefined;
  return parsePair(pair);
}

function parseLimit(limit: string): RatePair[] | undefined {
  if (!limit.includes(' ') && !limit.includes(',')) {
    const pair = parsePair(limit);
    return pair && [pair];
  }
  const entries = limit.split(/[ ;]+/).filter((entry) => entry !== '');
  if (entries.length === 0) return undefined;
  const pairs: RatePair[] = [];
  for (const entry of entries) {
    const pair = parseTimetableEntry(entry);
    if (pair === undefined) return undefined;
    pairs.push(pair);
  }
  return pairs;
}

function slowest(rates: (number | null)[]): number | null {
  const limited = rates.filter((rate): rate is number => rate !== null);
  return limited.length === 0 ? null : Math.min(...limited);
}

/** The slowest upload rate the limit sets, null when it sets none, undefined when rclone rejects it. */
export function slowestUploadRate(limit: string): number | null | undefined {
  const pairs = parseLimit(limit);
  return pairs && slowest(pairs.map((pair) => pair.upload));
}

/** The slowest rate in either direction, for the request deadlines of rclone's server. */
function slowestRate(limit: string): number | null | undefined {
  const pairs = parseLimit(limit);
  return pairs && slowest(pairs.flatMap((pair) => [pair.upload, pair.download]));
}

/** How long the blobs in flight need at this rate, with a margin. */
function inFlightSeconds(rate: number, settings: CloudTransferSettings): number {
  const inFlight = settings.cloudSyncParallel ?? 1;
  return Math.ceil((STALL_RATE_MARGIN * inFlight * KOPIA_MAX_PACK_BYTES) / rate);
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
  if (!limit) return args;
  args.push(`--rclone-args=--bwlimit=${limit}`);
  // rclone's server ends a request at its deadline, however slowly the limit lets the blob move.
  const rate = slowestRate(limit);
  if (typeof rate === 'number') {
    const seconds = inFlightSeconds(rate, settings);
    if (seconds > RCLONE_SERVER_TIMEOUT_SECONDS) {
      args.push(
        `--rclone-args=--server-read-timeout=${seconds}s`,
        `--rclone-args=--server-write-timeout=${seconds}s`
      );
    }
  }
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
  return Math.max(configuredMs, inFlightSeconds(rate, settings) * 1000);
}
