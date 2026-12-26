import type { BackupServerSettings } from './settings-service.js';

// kopia sync-to and rclone serve: kopia makes the requests, so rclone's own --transfers does not
// change how many blobs move at once; kopia's --parallel does, and rclone still applies --bwlimit.

export const CLOUD_SYNC_PARALLEL_MAX = 16;
const BANDWIDTH_LIMIT_MAX_LENGTH = 200;

// rclone's --bwlimit: a rate ("512k", "1.5M", "off"), an upload:download pair, or a timetable of
// "[Day-]HH:MM,rate" entries separated by spaces.
const RATE = String.raw`(?:off|\d+(?:\.\d+)?(?:[bkmgtp]i?b?)?)`;
const ENTRY = String.raw`(?:(?:(?:mon|tue|wed|thu|fri|sat|sun)-)?\d{1,2}:\d{2},)?${RATE}(?::${RATE})?`;
const BANDWIDTH_LIMIT = new RegExp(`^${ENTRY}(?: +${ENTRY})*$`, 'i');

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
    if (limit.trim() !== '' && !BANDWIDTH_LIMIT.test(limit.trim())) {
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
