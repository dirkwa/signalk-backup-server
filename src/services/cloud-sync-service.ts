/**
 * Cloud Sync Service
 *
 * Syncs local Kopia backup repository to Google Drive via rclone.
 * Uses `kopia repository sync-to rclone` which pushes the entire
 * deduplicated, encrypted local repo to the cloud. rclone is just
 * the transport layer.
 *
 * Sync modes:
 * - manual: only when user clicks "Sync Now"
 * - after_backup: automatically after each successful local backup
 * - scheduled: daily/weekly via setInterval
 */

import { execFile as execFileCb, spawn, type ChildProcess } from 'child_process';
import { promisify } from 'util';
import { writeFile, readFile, readdir, stat, mkdir } from 'fs/promises';
import { connect, type Socket } from 'net';
import { join } from 'path';

import { config } from '../config/index.js';
import { logger } from './logger.js';
import {
  settingsService,
  type CloudSyncSettings,
  type CloudSyncProvider,
} from './settings-service.js';
import {
  cloudTransferArgs,
  syncStallLimitMs,
  type CloudTransferSettings,
} from './cloud-transfer.js';
import { installIdentityService } from './install-identity-service.js';
import { gdriveAuthService, RCLONE_GDRIVE_REMOTE_NAME } from './gdrive-auth-service.js';
import { localFsService } from './local-fs-service.js';
import type { UplinkState } from '../schemas/cloud.js';
import { smbAuthService, RCLONE_SMB_REMOTE_NAME } from './smb-auth-service.js';
import { KopiaClient, KOPIA_LOG_LIMIT_ARGS } from './kopia-client.js';
import { isAnyRestoreActive } from './restore-lock.js';
import { syncEnded, syncStarting } from './maintenance-gate.js';
import type {
  BackupMetadata,
  CloudRestorePhase,
  CloudRestorePrepareResult,
} from '../types/backup.js';

/**
 * Provider-agnostic auth status. Each provider's auth-service must
 * project its own status shape into this minimal contract. The
 * `email?` field is the gdrive-style human-readable label for the
 * connection ("foo@gmail.com"); other providers can repurpose it
 * (e.g. `"user@host/share"` for SMB).
 */
interface ProviderAuthStatus {
  connected: boolean;
  configured: boolean;
  /** Human-readable label for the connected destination, when known. */
  email?: string;
}

/**
 * Provider-specific bits needed by the sync flow:
 *
 *  - `authService` — connect/disconnect/status, the gdrive-style auth flow.
 *  - `syncTarget` — how kopia is told to write to this destination.
 *    Two shapes today:
 *      - `kind: 'rclone'` for rclone-backed providers (gdrive, future smb).
 *        kopia talks to rclone, rclone talks to the destination.
 *      - `kind: 'filesystem'` for local/USB. kopia writes to a path
 *        directly; no rclone in the loop.
 *
 * Resolved per-call in cloud-sync-service so settings changes flow
 * through immediately without restarting anything.
 */
type SyncTarget =
  | {
      kind: 'rclone';
      remoteName: string;
      /**
       * True when reaching this destination requires WAN connectivity
       * (gdrive). False for LAN-local rclone backends (smb). Drives
       * the pre-sync internet-reachability check.
       */
      requiresInternet: boolean;
      /**
       * Root path of all installs at the destination, e.g.
       * `gdrive:SignalK-Backups` or `smb:dirk/SignalK-Backups`. Used by
       * listInstalls and the install-info.json sidecar — these paths
       * MUST go through here, not through string-concatenation against
       * `remoteName`, or SMB will be missing the `<share>/` segment.
       */
      installsRoot: string;
      /** Build the full kopia/rclone path for an install's backups folder. */
      remotePath: (folderId: string) => string;
      /** Extra `--rclone-args=…` to pass on every kopia sync for this provider. */
      rcloneFlags: () => string[];
    }
  | {
      kind: 'filesystem';
      /** Container-side directory under which `SignalK-Backups/{folderId}/` lives. */
      basePath: string;
      /** Build the full container-side path for an install's backups folder. */
      installPath: (folderId: string) => string;
    };

interface ProviderBindings {
  authService: { getStatus(): Promise<ProviderAuthStatus> };
  syncTarget: SyncTarget;
}

/**
 * Default `cloudSync` blob for fresh installs (no settings.json yet, or
 * cloudSync absent). Defaults to gdrive since that's been the only
 * provider since 0.1.0 — picking a different default would silently
 * change behaviour on upgrade.
 */
function defaultCloudSyncSettings(): CloudSyncSettings {
  return {
    provider: 'gdrive',
    syncMode: 'manual',
    syncFrequency: 'daily',
    lastSync: null,
    lastSyncError: null,
  };
}

/**
 * Resolve provider-specific bindings from a (possibly partial) cloudSync
 * settings blob. Variants that need extra config (local needs the
 * container-side path) read it from the settings; variants that don't
 * (gdrive) ignore it.
 *
 * Falls back to the gdrive defaults when `cloudSync` is undefined so
 * callers can run on a fresh install before the user has configured
 * anything.
 */
function getProviderBindings(cloudSync: CloudSyncSettings | undefined): ProviderBindings {
  const provider: CloudSyncProvider = cloudSync?.provider ?? 'gdrive';
  switch (provider) {
    case 'gdrive':
      return {
        authService: gdriveAuthService,
        syncTarget: {
          kind: 'rclone',
          remoteName: RCLONE_GDRIVE_REMOTE_NAME,
          requiresInternet: true,
          installsRoot: `${RCLONE_GDRIVE_REMOTE_NAME}:SignalK-Backups`,
          remotePath: (folderId) => `${RCLONE_GDRIVE_REMOTE_NAME}:SignalK-Backups/${folderId}`,
          rcloneFlags: () => [...GDRIVE_RCLONE_FLAGS],
        },
      };
    case 'local': {
      // The path comes from the settings; bindings can't be resolved for
      // 'local' without it.
      if (!cloudSync || cloudSync.provider !== 'local') {
        throw new Error('local provider requires cloudSync.containerPath');
      }
      const basePath = cloudSync.containerPath;
      return {
        authService: localFsService,
        syncTarget: {
          kind: 'filesystem',
          basePath,
          installPath: (folderId) => `${basePath}/SignalK-Backups/${folderId}`,
        },
      };
    }
    case 'smb': {
      if (!cloudSync || cloudSync.provider !== 'smb') {
        throw new Error('smb provider requires cloudSync.share');
      }
      const share = cloudSync.share;
      return {
        authService: smbAuthService,
        syncTarget: {
          kind: 'rclone',
          remoteName: RCLONE_SMB_REMOTE_NAME,
          // SMB shares are LAN-local — no WAN check before sync.
          requiresInternet: false,
          // rclone smb uses `<remote>:<share>/<path>` to reach a folder
          // inside the share — the `<share>/` segment is non-optional.
          installsRoot: `${RCLONE_SMB_REMOTE_NAME}:${share}/SignalK-Backups`,
          remotePath: (folderId) =>
            `${RCLONE_SMB_REMOTE_NAME}:${share}/SignalK-Backups/${folderId}`,
          // No SMB-specific tuning needed for first cut; rclone defaults
          // are reasonable on a LAN.
          rcloneFlags: () => [],
        },
      };
    }
    default: {
      // Exhaustiveness check so adding a new variant to CloudSyncProvider
      // surfaces here as a compile error.
      const _exhaustive: never = provider;
      throw new Error(`Unknown cloud sync provider: ${String(_exhaustive)}`);
    }
  }
}

const execFile = promisify(execFileCb);

const CLOUD_RESTORE_CONFIG_PATH = config.kopiaConfigPath + '-cloud-restore';

// Connecting to the cloud repo is a metadata-only operation; it shouldn't
// take more than a couple of minutes even on a slow LTE link. Capped so a
// hung rclone subprocess can't wedge a restore forever.
const CLOUD_CONNECT_TIMEOUT_MS = 5 * 60 * 1000;

// Closes a copy nobody restored from, such as after the browser was closed.
const OPEN_COPY_IDLE_MS = 30 * 60 * 1000;

/** A copy at the destination, opened to restore from. */
export interface OpenCopy {
  /** Reading only: the copy may belong to another server. */
  client: Pick<KopiaClient, 'restoreSnapshotWithProgress'>;
  backups: BackupMetadata[];
}

const CONNECTIVITY_TIMEOUT_MS = 5000;

const INTERNET_CHECK_TOTAL_ATTEMPTS = 3;
const INTERNET_CHECK_BASE_DELAY_MS = 2000;
const INTERNET_CHECK_CACHE_TTL_MS = 60_000;

const DAY_MS = 24 * 60 * 60 * 1000;

const WEEK_MS = 7 * DAY_MS;

// Drive prefers small chunks on high-latency links. rclone trashes deletes on Drive by default, and trashed blobs keep eating quota for 30 days, so the mirror must delete for real.
export const GDRIVE_RCLONE_FLAGS: readonly string[] = [
  '--rclone-args=--drive-chunk-size=256k',
  '--rclone-args=--drive-use-trash=false',
];

const SYNC_RETRY_MS = 60 * 60 * 1000;

// Automatic syncs over the internet wait for a link that is not metered, behind a captive portal or down; one the user starts always runs.
const AUTOMATIC_SYNC_BLOCKING_UPLINKS: ReadonlySet<UplinkState> = new Set([
  'metered',
  'captive',
  'offline',
]);

// The startup backup and an overdue sync start before the plugin can report the link; when it announces reports, they wait this long for the first one.
export const FIRST_UPLINK_REPORT_WAIT_MS = 3 * 60 * 1000;

// Counted from the last sync, not from startup: a timer that restarts with the process never fires on a box that restarts more often than the interval.
export function msUntilNextSync(lastSync: string | null, intervalMs: number, now: number): number {
  const lastSyncTime = lastSync ? new Date(lastSync).getTime() : 0;
  if (Number.isNaN(lastSyncTime)) return 0;
  return Math.max(0, lastSyncTime + intervalMs - now);
}

export interface SyncProgress {
  /** Total size of local kopia repo in bytes */
  totalBytes: number;
  /** Blobs processed so far (from kopia stderr) */
  processedBlobs?: number;
  /** Total blobs to sync (from kopia stderr) */
  totalBlobs?: number;
  /** Bytes processed so far (from kopia stderr) */
  processedBytes?: number;
}

const BYTE_UNIT_MULTIPLIER: Record<string, number> = {
  B: 1,
  KB: 1_000,
  MB: 1_000_000,
  GB: 1_000_000_000,
  TB: 1_000_000_000_000,
  KiB: 1_024,
  MiB: 1_024 ** 2,
  GiB: 1_024 ** 3,
  TiB: 1_024 ** 4,
};

// Accepts base2 (KiB/MiB/…) as well as base10 because kopia switches when
// KOPIA_BYTES_STRING_BASE_2 is set in the env.
function parseKopiaBytes(raw: string): number | null {
  const match = raw.trim().match(/^([\d.]+)\s*([KMGT]?i?B)$/);
  if (!match?.[1] || !match[2]) return null;
  const value = Number.parseFloat(match[1]);
  const multiplier = BYTE_UNIT_MULTIPLIER[match[2]];
  if (!Number.isFinite(value) || multiplier === undefined) return null;
  return Math.round(value * multiplier);
}

export function parseKopiaSyncProgress(line: string, progress: SyncProgress): SyncProgress {
  // Kopia redraws the same progress line via `\r`; strip so the regexes anchor.
  const cleaned = line.replace(/\r/g, '').trim();

  const sourceFound = cleaned.match(
    /Found\s+(\d+)\s+BLOBs?\s+\(([^)]+)\)\s+in\s+the\s+source\s+repository,\s+(\d+)\s+\(([^)]+)\)\s+to\s+copy/i
  );
  if (sourceFound?.[3]) {
    progress.totalBlobs = parseInt(sourceFound[3], 10);
    progress.processedBlobs = 0;
    progress.processedBytes = 0;
    return progress;
  }

  const copied = cleaned.match(/Copied\s+(\d+)\s+blobs?\s+\(([^)]+)\)/i);
  if (copied?.[1] && copied[2]) {
    progress.processedBlobs = parseInt(copied[1], 10);
    const bytes = parseKopiaBytes(copied[2]);
    if (bytes !== null) progress.processedBytes = bytes;
    return progress;
  }

  const destFound = cleaned.match(
    /Found\s+(\d+)\s+BLOBs?\s+in\s+the\s+destination\s+repository\s+\(([^)]+)\)/i
  );
  if (destFound?.[2]) {
    const bytes = parseKopiaBytes(destFound[2]);
    if (bytes !== null) progress.processedBytes = bytes;
    return progress;
  }

  return progress;
}

/**
 * What one kopia sync record says about progress, as a key that changes only when
 * something has moved: a new phase, or new counts on a listing or copy line. Speed
 * and ETA are left out, so the same counts printed again are not progress. Records
 * that say nothing about progress give null.
 */
export function kopiaSyncProgressKey(line: string): string | null {
  const cleaned = line.replace(/\r/g, '').trim();

  const dest = cleaned.match(
    /Found\s+(\d+)\s+BLOBs?\s+in\s+the\s+destination\s+repository\s+\(([^)]+)\)/i
  );
  if (dest) return `dest:${dest[1]}:${dest[2]}`;

  const source = cleaned.match(
    /Found\s+(\d+)\s+BLOBs?\s+\(([^)]+)\)\s+in\s+the\s+source\s+repository/i
  );
  if (source) return `source:${source[1]}:${source[2]}`;

  const copied = cleaned.match(/Copied\s+(\d+)\s+blobs?\s+\(([^)]+)\)/i);
  if (copied) return `copied:${copied[1]}:${copied[2]}`;

  if (
    /^(Looking for BLOBs to synchronize|Found\s+\d+\s+BLOBs?\s+to\s+delete|Copying\.\.\.)/i.test(
      cleaned
    )
  ) {
    return `phase:${cleaned}`;
  }
  return null;
}

export const SYNC_STALL_CHECK_MS = 30_000;
export const SYNC_STALL_KILL_GRACE_MS = 60_000;
/** kopia deletes one blob at a time and prints nothing meanwhile, so each one it announces extends the limit. */
export const SYNC_STALL_DELETE_ALLOWANCE_MS = 10_000;

/**
 * Tells whether a sync has gone `limitMs` without progress. The clock starts at
 * creation, so a sync that never reports anything is caught too. A limit of 0
 * never reports a stall.
 */
export class SyncStallWatchdog {
  private lastKey: string | null = null;
  private lastProgressAt: number;
  private deleteAllowanceMs = 0;

  constructor(
    private readonly limitMs: number,
    private readonly now: () => number = Date.now
  ) {
    this.lastProgressAt = now();
  }

  record(line: string): void {
    const toDelete = line.match(/Found\s+(\d+)\s+BLOBs?\s+to\s+delete/i);
    if (toDelete) this.deleteAllowanceMs = Number(toDelete[1]) * SYNC_STALL_DELETE_ALLOWANCE_MS;

    const key = kopiaSyncProgressKey(line);
    if (key !== null && key !== this.lastKey) {
      this.lastKey = key;
      this.lastProgressAt = this.now();
    }
  }

  idleMs(): number {
    return this.now() - this.lastProgressAt;
  }

  stalled(): boolean {
    return this.limitMs > 0 && this.idleMs() >= this.limitMs + this.deleteAllowanceMs;
  }
}

// Unconditional --delete: each install owns its server-UUID-derived folder, and without it the destination keeps every blob retention removed locally.
export function buildRcloneSyncArgs(
  direction: 'sync-to',
  remotePath: string,
  rcloneFlags: string[],
  transfer: CloudTransferSettings = {}
): string[] {
  return [
    'repository',
    direction,
    'rclone',
    '--remote-path',
    remotePath,
    '--rclone-exe',
    config.rcloneBinaryPath,
    '--rclone-startup-timeout=120s',
    `--rclone-args=--config=${config.rcloneConfigPath}`,
    '--rclone-args=--transfers=8',
    '--rclone-args=--checkers=16',
    '--delete',
    '--progress',
    ...cloudTransferArgs(transfer),
    ...rcloneFlags,
  ];
}

// Mirrors for the same reason.
export function buildFilesystemSyncArgs(direction: 'sync-to', installPath: string): string[] {
  return ['repository', direction, 'filesystem', '--path', installPath, '--delete', '--progress'];
}

export interface CloudSyncStatus {
  /** Active cloud provider (currently only `gdrive` is implemented). */
  provider: CloudSyncProvider;
  /** Whether the active provider is connected. */
  connected: boolean;
  /** Whether the active provider's credentials are configured. */
  configured: boolean;
  /** Whether a sync is currently running */
  syncing: boolean;
  /** Current sync mode */
  syncMode: CloudSyncSettings['syncMode'] | null;
  /** Sync frequency (for scheduled mode) */
  syncFrequency: CloudSyncSettings['syncFrequency'] | null;
  /** ISO timestamp of last successful sync */
  lastSync: string | null;
  /** Error from last sync attempt */
  lastSyncError: string | null;
  /** Whether internet is available */
  internetAvailable: boolean | null;
  /** The boat's internet link as last reported by the plugin; null when unknown */
  uplinkState: UplinkState;
  /** Human-readable label for the connected destination (gdrive email, etc). */
  email?: string;
  /** Progress info during active sync */
  syncProgress?: SyncProgress;
}

interface CloudInstall {
  /** Folder name on Google Drive */
  folder: string;
  /** Install info (if install-info.json exists) */
  info?: Record<string, unknown>;
}

// WHY `skipped`: covers non-after_backup mode + not-authenticated — neither is a failure.
export interface CloudBackupCompleteOutcome {
  result: 'success' | 'failure' | 'skipped';
  target?: CloudSyncProvider;
  error?: string;
}

class CloudSyncService {
  private syncing = false;
  private activeSyncProcess: ChildProcess | null = null;
  // True only when cancelSync() (i.e. the user-facing cancel route) sent the
  // SIGTERM. Lets the close-handler distinguish "Sync cancelled by user" from
  // any other source of SIGTERM (container shutdown, external `kill`, OOM).
  private syncCancelRequested = false;
  // Kopia has not started yet while the sync waits for a running maintenance, so a cancel is only recorded.
  private waitingForMaintenance = false;
  private syncScheduleTimeout: NodeJS.Timeout | null = null;
  private scheduleGeneration = 0;
  private internetAvailable: boolean | null = null;
  private internetCheckedAt: number | null = null;
  private internetCheckInFlight: Promise<boolean> | null = null;
  private uplinkState: UplinkState = null;
  private firstUplinkReportTimeout: NodeJS.Timeout | null = null;
  // A post-backup sync the link held back; it runs once the link clears.
  private afterBackupSyncPending = false;
  private afterBackupRetryTimeout: NodeJS.Timeout | null = null;
  private afterBackupHolds = 0;
  private syncProgress: SyncProgress | null = null;

  // Cloud restore state
  private cloudRestorePhase: CloudRestorePhase = 'idle';
  private cloudRestoreError: string | null = null;
  private openCopy: OpenCopy | null = null;
  private openCopyTimeout: NodeJS.Timeout | null = null;
  private disconnecting: Promise<void> = Promise.resolve();

  async getStatus(): Promise<CloudSyncStatus> {
    const settings = await settingsService.get();
    const provider = settings.cloudSync?.provider ?? 'gdrive';
    const bindings = getProviderBindings(settings.cloudSync);
    const authStatus = await bindings.authService.getStatus();

    const cacheExpired =
      this.internetCheckedAt === null ||
      Date.now() - this.internetCheckedAt >= INTERNET_CHECK_CACHE_TTL_MS;
    const lastWasFalse = this.internetAvailable === false;
    const requiresInternet =
      bindings.syncTarget.kind === 'rclone' && bindings.syncTarget.requiresInternet;
    if (requiresInternet && (cacheExpired || lastWasFalse)) {
      void this.refreshInternetAvailability().catch(() => undefined);
    }

    return {
      provider,
      connected: authStatus.connected,
      configured: authStatus.configured,
      syncing: this.syncing,
      syncMode: settings.cloudSync?.syncMode ?? null,
      syncFrequency: settings.cloudSync?.syncFrequency ?? null,
      lastSync: settings.cloudSync?.lastSync ?? null,
      lastSyncError: settings.cloudSync?.lastSyncError ?? null,
      internetAvailable: this.internetAvailable,
      uplinkState: this.uplinkState,
      email: authStatus.email,
      syncProgress: this.syncProgress ?? undefined,
    };
  }

  awaitFirstUplinkReport(): void {
    if (this.firstUplinkReportTimeout) return;
    this.firstUplinkReportTimeout = setTimeout(() => {
      logger.info('No internet link state reported; automatic cloud syncs no longer wait for one');
      this.applyUplinkState(this.uplinkState);
    }, FIRST_UPLINK_REPORT_WAIT_MS);
    this.firstUplinkReportTimeout.unref();
  }

  setUplinkState(state: UplinkState): void {
    if (state !== this.uplinkState) {
      logger.info({ from: this.uplinkState, to: state }, 'Internet link state changed');
    }
    this.applyUplinkState(state);
  }

  private applyUplinkState(state: UplinkState): void {
    const wasHeld = this.uplinkHoldsSyncs();
    if (this.firstUplinkReportTimeout) {
      clearTimeout(this.firstUplinkReportTimeout);
      this.firstUplinkReportTimeout = null;
    }
    this.uplinkState = state;
    // A sync held back by the link runs as soon as the link allows it, not at the next hourly retry.
    if (wasHeld && !this.uplinkHoldsSyncs()) {
      this.startSchedule().catch((error: unknown) => {
        logger.warn({ error }, 'Failed to restart the cloud sync schedule');
      });
      if (this.afterBackupSyncPending) void this.runHeldAfterBackupSync();
    }
  }

  private uplinkHoldsSyncs(): boolean {
    return (
      this.firstUplinkReportTimeout !== null ||
      AUTOMATIC_SYNC_BLOCKING_UPLINKS.has(this.uplinkState)
    );
  }

  // The held sync stays pending until it succeeds, so a failure once the link clears is retried rather than lost.
  private async runHeldAfterBackupSync(): Promise<void> {
    this.clearHeldAfterBackupSync();
    let failed: boolean;
    try {
      const outcome = await this.onBackupComplete();
      // A skip naming a target is a disconnected provider unless the link held the sync again (which re-sets pending).
      const providerDisconnected =
        outcome.result === 'skipped' &&
        outcome.target !== undefined &&
        !this.afterBackupSyncPending;
      failed = outcome.result === 'failure' || providerDisconnected;
    } catch (error) {
      logger.warn({ error }, 'Held post-backup cloud sync failed');
      failed = true;
    }
    if (!failed) return;
    this.afterBackupSyncPending = true;
    this.afterBackupRetryTimeout = setTimeout(() => {
      this.afterBackupRetryTimeout = null;
      void this.runHeldAfterBackupSync();
    }, SYNC_RETRY_MS);
    this.afterBackupRetryTimeout.unref();
  }

  private clearHeldAfterBackupSync(): void {
    if (this.afterBackupRetryTimeout) {
      clearTimeout(this.afterBackupRetryTimeout);
      this.afterBackupRetryTimeout = null;
    }
    this.afterBackupSyncPending = false;
  }

  private automaticSyncHold(cloudSync: CloudSyncSettings | undefined): string | null {
    if (this.isCopyInUse()) return 'a copy is open for a restore';
    const { syncTarget } = getProviderBindings(cloudSync);
    if (syncTarget.kind !== 'rclone' || !syncTarget.requiresInternet) return null;
    if (this.firstUplinkReportTimeout) return 'waiting for the internet link state';
    return AUTOMATIC_SYNC_BLOCKING_UPLINKS.has(this.uplinkState)
      ? `internet link is ${this.uplinkState}`
      : null;
  }

  isOpeningCopy(): boolean {
    return this.cloudRestorePhase === 'syncing' || this.cloudRestorePhase === 'listing';
  }

  /** From opening a copy until it is closed. sync-to runs with --delete, so a sync could remove what the restore still reads. */
  isCopyInUse(): boolean {
    return this.openCopy !== null || this.isOpeningCopy();
  }

  async syncToCloud(): Promise<void> {
    if (this.syncing) {
      throw new Error('Sync already in progress');
    }
    if (this.isCopyInUse()) {
      throw new Error('A copy at the destination is open for a restore');
    }

    // Set syncing flag immediately so status polls see it right away
    this.syncing = true;
    this.syncCancelRequested = false;

    const settings = await settingsService.get();
    const provider = settings.cloudSync?.provider ?? 'gdrive';
    const bindings = getProviderBindings(settings.cloudSync);

    try {
      const authStatus = await bindings.authService.getStatus();
      if (!authStatus.connected) {
        throw new Error(`Cloud provider not connected: ${provider}`);
      }

      // Internet connectivity is only relevant for WAN-bound rclone
      // targets (gdrive). LAN-local rclone (smb) and pure-filesystem
      // (local) work fine offline.
      if (bindings.syncTarget.kind === 'rclone' && bindings.syncTarget.requiresInternet) {
        const online = await this.refreshInternetAvailability();
        if (!online) {
          const error = 'No internet connection available';
          await this.updateSyncStatus(null, error);
          throw new Error(error);
        }
      }
    } catch (error) {
      this.syncing = false;
      throw error;
    }

    // Calculate repo size for progress display
    const repoSize = await this.getRepoSize();
    this.syncProgress = { totalBytes: repoSize };
    logger.info({ repoSizeBytes: repoSize, provider }, 'Starting cloud sync');

    try {
      this.waitingForMaintenance = true;
      try {
        await syncStarting();
      } finally {
        this.waitingForMaintenance = false;
      }
      if (this.syncCancelRequested) {
        throw new Error('Sync cancelled by user');
      }
      const folderId = await installIdentityService.getFolderId();

      if (bindings.syncTarget.kind === 'rclone') {
        const remotePath = bindings.syncTarget.remotePath(folderId);
        await this.runKopiaSync('sync-to', remotePath, undefined, bindings.syncTarget);
        await this.writeInstallInfoToRclone(bindings.syncTarget.installsRoot, folderId);
        logger.info({ remotePath, provider }, 'Cloud sync completed');
      } else {
        const installPath = bindings.syncTarget.installPath(folderId);
        await this.runKopiaSyncFilesystem('sync-to', installPath);
        await this.writeInstallInfoToFilesystem(folderId, bindings.syncTarget.basePath);
        logger.info({ installPath, provider }, 'Local sync completed');
      }

      const now = new Date().toISOString();
      await this.updateSyncStatus(now, null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.updateSyncStatus(null, message);
      logger.error({ error: message, provider }, 'Cloud sync failed');
      throw error;
    } finally {
      this.syncing = false;
      this.syncProgress = null;
      syncEnded();
    }
  }

  /**
   * Prepare a cloud restore: sync from cloud, then list available snapshots.
   *
   * @param folder - The cloud installation folder to sync from
   * @param password - Optional recovery password (for foreign installations)
   */
  async prepareCloudRestore(folder: string, password?: string): Promise<CloudRestorePrepareResult> {
    if (this.syncing) {
      throw new Error('Sync already in progress');
    }
    if (this.isOpeningCopy()) {
      throw new Error('Opening a copy is already in progress');
    }
    if (isAnyRestoreActive()) {
      throw new Error('A restore is already in progress');
    }

    this.cloudRestorePhase = 'syncing';
    this.cloudRestoreError = null;
    // No restore may start from an earlier copy while it is being replaced.
    this.forgetOpenCopy();

    let bindings: ProviderBindings;
    try {
      bindings = await this.requireReachableDestination();
    } catch (error) {
      await this.resetCloudRestore();
      throw error;
    }

    try {
      const client = await this.connectToCloudRepo(folder, password, bindings);

      this.cloudRestorePhase = 'listing';

      // Lazy import to avoid circular dependency
      const { backupService } = await import('./backup-service.js');
      const backups = await backupService.listBackupsIn(client);

      this.openCopy = { client, backups };
      this.closeWhenIdle(this.openCopy);
      this.cloudRestorePhase = 'ready';
      return { phase: 'ready', snapshots: backups };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.cloudRestorePhase = 'failed';
      this.cloudRestoreError = message;

      // Disconnect cloud repo on failure
      await this.disconnectCloudRepo();

      // Detect password errors specifically
      const isPasswordError =
        message.includes('invalid password') ||
        message.includes('wrong passphrase') ||
        message.includes('decryption') ||
        message.includes('invalid repository');

      return {
        phase: 'failed',
        snapshots: [],
        error: isPasswordError ? 'Wrong recovery password. Please check and try again.' : message,
      };
    }
  }

  private async requireReachableDestination(): Promise<ProviderBindings> {
    const settings = await settingsService.get();
    const provider = settings.cloudSync?.provider ?? 'gdrive';
    const bindings = getProviderBindings(settings.cloudSync);
    const authStatus = await bindings.authService.getStatus();
    if (!authStatus.connected) {
      throw new Error(`Cloud provider not connected: ${provider}`);
    }

    if (bindings.syncTarget.kind === 'rclone' && bindings.syncTarget.requiresInternet) {
      const online = await this.refreshInternetAvailability();
      if (!online) {
        throw new Error('No internet connection available');
      }
    }
    return bindings;
  }

  private closeWhenIdle(copy: OpenCopy): void {
    this.openCopyTimeout = setTimeout(() => {
      if (isAnyRestoreActive()) {
        this.closeWhenIdle(copy);
        return;
      }
      logger.info('Closing the copy opened for a restore: nothing was restored from it');
      void this.closeCopy(copy);
    }, OPEN_COPY_IDLE_MS);
    this.openCopyTimeout.unref();
  }

  private forgetOpenCopy(): void {
    this.openCopy = null;
    if (this.openCopyTimeout) {
      clearTimeout(this.openCopyTimeout);
      this.openCopyTimeout = null;
    }
  }

  /** Closes `copy` unless another one has been opened, or is being opened, since. */
  async closeCopy(copy: OpenCopy): Promise<void> {
    if (this.openCopy === copy) await this.resetCloudRestore();
  }

  getOpenCopy(): OpenCopy | null {
    return this.openCopy;
  }

  getCloudRestoreProgress(): { phase: CloudRestorePhase; error: string | null } {
    return {
      phase: this.cloudRestorePhase,
      error: this.cloudRestoreError,
    };
  }

  async resetCloudRestore(): Promise<void> {
    this.cloudRestorePhase = 'idle';
    this.cloudRestoreError = null;
    await this.disconnectCloudRepo();
  }

  async listCloudInstalls(): Promise<CloudInstall[]> {
    const settings = await settingsService.get();
    const bindings = getProviderBindings(settings.cloudSync);
    const authStatus = await bindings.authService.getStatus();
    if (!authStatus.connected) {
      return [];
    }

    if (bindings.syncTarget.kind === 'rclone') {
      return this.listInstallsViaRclone(bindings.syncTarget.installsRoot);
    }
    return this.listInstallsViaFilesystem(bindings.syncTarget.basePath);
  }

  private async listInstallsViaRclone(installsRoot: string): Promise<CloudInstall[]> {
    try {
      const { stdout } = await execFile(
        config.rcloneBinaryPath,
        ['lsjson', '--config', config.rcloneConfigPath, `${installsRoot}/`, '--dirs-only'],
        { timeout: 30000 }
      );

      const dirs = JSON.parse(stdout) as Array<{ Name: string; Path: string }>;
      const installs: CloudInstall[] = [];

      for (const dir of dirs) {
        const install: CloudInstall = { folder: dir.Name };

        // Try to read install-info.json
        try {
          const { stdout: infoJson } = await execFile(
            config.rcloneBinaryPath,
            [
              'cat',
              '--config',
              config.rcloneConfigPath,
              `${installsRoot}/${dir.Name}/install-info.json`,
            ],
            { timeout: 15000 }
          );
          install.info = JSON.parse(infoJson) as Record<string, unknown>;
        } catch {
          // No install-info.json or parse error, skip
        }

        installs.push(install);
      }

      return installs;
    } catch (error) {
      logger.error({ error }, 'Failed to list cloud installations');
      return [];
    }
  }

  private async listInstallsViaFilesystem(basePath: string): Promise<CloudInstall[]> {
    const root = `${basePath}/SignalK-Backups`;
    try {
      const entries = await readdir(root, { withFileTypes: true });
      const installs: CloudInstall[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const install: CloudInstall = { folder: entry.name };
        try {
          const infoJson = await readFile(`${root}/${entry.name}/install-info.json`, 'utf-8');
          install.info = JSON.parse(infoJson) as Record<string, unknown>;
        } catch {
          // No install-info.json or parse error, skip
        }
        installs.push(install);
      }
      return installs;
    } catch (error) {
      // ENOENT just means no backups have ever been written; return empty.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      logger.error({ error, root }, 'Failed to list local installations');
      return [];
    }
  }

  async updateConfig(updates: Partial<CloudSyncSettings>): Promise<CloudSyncSettings> {
    const settings = await settingsService.get();
    const current: CloudSyncSettings = settings.cloudSync ?? defaultCloudSyncSettings();

    // TypeScript can't narrow `Partial<A | B>` to a single variant, so cast
    // through the current variant — caller is responsible for staying within
    // one provider (the routes layer never lets you switch provider+other
    // fields in one update).
    const updated = { ...current, ...updates } as CloudSyncSettings;
    await settingsService.update({ cloudSync: updated });

    // Restart schedule if mode changed
    this.restartSchedule(updated);

    return updated;
  }

  // WHY return outcome: scheduler embeds it in the SSE event; legacy fire-and-forget callers ignore it.
  async onBackupComplete(): Promise<CloudBackupCompleteOutcome> {
    const settings = await settingsService.get();
    if (settings.cloudSync?.syncMode !== 'after_backup') {
      return { result: 'skipped' };
    }

    const provider = settings.cloudSync.provider;
    const bindings = getProviderBindings(settings.cloudSync);
    const authStatus = await bindings.authService.getStatus();
    if (!authStatus.connected) {
      logger.debug({ provider }, 'Skipping post-backup cloud sync: provider not connected');
      return { result: 'skipped', target: provider };
    }

    const hold = this.automaticSyncHold(settings.cloudSync);
    if (hold) {
      logger.info({ provider, reason: hold }, 'Holding post-backup cloud sync');
      this.afterBackupHolds++;
      this.afterBackupSyncPending = true;
      return { result: 'skipped', target: provider };
    }

    const holdsBefore = this.afterBackupHolds;
    try {
      await this.syncToCloud();
      // A backup held while this sync ran is not in it and still needs its own sync.
      if (this.afterBackupHolds === holdsBefore) this.clearHeldAfterBackupSync();
      return { result: 'success', target: provider };
    } catch (error) {
      // Don't fail the backup if cloud sync fails
      logger.warn({ error, provider }, 'Post-backup cloud sync failed (non-fatal)');
      const message = error instanceof Error ? error.message : String(error);
      return { result: 'failure', target: provider, error: message };
    }
  }

  /**
   * Start the cloud sync schedule (called on service startup)
   */
  async startSchedule(): Promise<void> {
    const settings = await settingsService.get();
    if (settings.cloudSync) {
      this.restartSchedule(settings.cloudSync);
    }
  }

  cancelSync(): boolean {
    if (this.syncing && this.waitingForMaintenance) {
      logger.info('Cancelling cloud sync before it starts');
      this.syncCancelRequested = true;
      return true;
    }
    if (!this.syncing || !this.activeSyncProcess) {
      return false;
    }

    logger.info('Cancelling cloud sync');
    this.syncCancelRequested = true;
    const signalled = this.activeSyncProcess.kill('SIGTERM');
    if (!signalled) {
      // Process already gone or signal refused — don't leave the flag dangling
      // or the next genuine external SIGTERM would be mis-labeled.
      this.syncCancelRequested = false;
      logger.warn('Failed to send SIGTERM to active cloud sync');
    }
    return signalled;
  }

  stopSchedule(): void {
    this.scheduleGeneration++;
    if (this.syncScheduleTimeout) {
      clearTimeout(this.syncScheduleTimeout);
      this.syncScheduleTimeout = null;
    }
  }

  /** Opens the copy with a config file of its own, so the local repository stays connected for backups. */
  private async connectToCloudRepo(
    folder: string,
    password: string | undefined,
    bindings: ProviderBindings
  ): Promise<KopiaClient> {
    logger.info({ folder, hasCustomPassword: !!password }, 'Connecting to cloud repository');

    const effectivePassword = password ?? (await settingsService.getKopiaPassword());

    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      KOPIA_CONFIG_PATH: CLOUD_RESTORE_CONFIG_PATH,
      KOPIA_PASSWORD: effectivePassword,
    };

    // A disconnect removes the config file by its path, also one written after it started.
    await this.disconnecting;

    // Disconnect any previous cloud restore connection
    try {
      await execFile(
        config.kopiaBinaryPath,
        ['repository', 'disconnect', ...KOPIA_LOG_LIMIT_ARGS],
        {
          env,
          timeout: 30000,
        }
      );
    } catch {
      // May not be connected, ignore
    }

    // Credentials ARE persisted so subsequent kopia commands (snapshot
    // list, snapshot restore) can start their own helper process (rclone,
    // fs walker, …). The config file is cleaned up on disconnect.
    const args =
      bindings.syncTarget.kind === 'rclone'
        ? [
            'repository',
            'connect',
            'rclone',
            '--remote-path',
            bindings.syncTarget.remotePath(folder),
            '--rclone-exe',
            config.rcloneBinaryPath,
            '--rclone-startup-timeout=120s',
            `--rclone-args=--config=${config.rcloneConfigPath}`,
          ]
        : [
            'repository',
            'connect',
            'filesystem',
            '--path',
            bindings.syncTarget.installPath(folder),
          ];

    await execFile(config.kopiaBinaryPath, [...args, ...KOPIA_LOG_LIMIT_ARGS], {
      env,
      timeout: CLOUD_CONNECT_TIMEOUT_MS,
    });

    logger.info({ folder, kind: bindings.syncTarget.kind }, 'Connected to restore repository');
    return new KopiaClient({ configPath: CLOUD_RESTORE_CONFIG_PATH, password: effectivePassword });
  }

  private async disconnectCloudRepo(): Promise<void> {
    this.forgetOpenCopy();
    this.disconnecting = this.disconnecting.then(() => this.runDisconnect());
    await this.disconnecting;
    if (this.afterBackupSyncPending) void this.runHeldAfterBackupSync();
  }

  private async runDisconnect(): Promise<void> {
    try {
      const env: Record<string, string> = {
        ...(process.env as Record<string, string>),
        KOPIA_CONFIG_PATH: CLOUD_RESTORE_CONFIG_PATH,
        KOPIA_PASSWORD: 'unused', // disconnect doesn't need the password
      };

      await execFile(
        config.kopiaBinaryPath,
        ['repository', 'disconnect', ...KOPIA_LOG_LIMIT_ARGS],
        {
          env,
          timeout: 30000,
        }
      );

      logger.info('Disconnected from cloud repository');
    } catch (error) {
      logger.warn({ error }, 'Failed to disconnect cloud restore repo (non-fatal)');
    }
  }

  private async runKopiaSync(
    direction: 'sync-to',
    remotePath: string,
    passwordOverride: string | undefined,
    target: Extract<SyncTarget, { kind: 'rclone' }>
  ): Promise<void> {
    const settings = await settingsService.get();
    return this.execKopiaSync(
      buildRcloneSyncArgs(direction, remotePath, target.rcloneFlags(), settings),
      passwordOverride,
      syncStallLimitMs(config.cloudSyncStallMinutes * 60_000, settings)
    );
  }

  private async runKopiaSyncFilesystem(direction: 'sync-to', installPath: string): Promise<void> {
    // Ensure the parent dir exists — kopia's filesystem target writes to it
    // without auto-creating intermediate parents.
    await mkdir(installPath, { recursive: true });
    return this.execKopiaSync(buildFilesystemSyncArgs(direction, installPath), undefined);
  }

  private execKopiaSync(
    args: string[],
    passwordOverride: string | undefined,
    stallLimitMs = config.cloudSyncStallMinutes * 60_000
  ): Promise<void> {
    return (async () => {
      const effectivePassword = passwordOverride ?? (await settingsService.getKopiaPassword());

      const env: Record<string, string> = {
        ...(process.env as Record<string, string>),
        KOPIA_CONFIG_PATH: config.kopiaConfigPath,
        KOPIA_PASSWORD: effectivePassword,
      };

      logger.debug({ args }, 'Running kopia sync command');

      // Use spawn (not execFile) so kopia's --progress output streams freely.
      // execFile's maxBuffer would otherwise trip on multi-hour syncs.
      // No overall timeout: initial gdrive uploads over LTE routinely run all night.
      // What stops a sync is the user's Cancel button, process exit, or the stall
      // watchdog when kopia reports no progress for cloudSyncStallMinutes.
      return new Promise<void>((resolve, reject) => {
        const child = spawn(config.kopiaBinaryPath, [...args, ...KOPIA_LOG_LIMIT_ARGS], { env });
        this.activeSyncProcess = child;

        const watchdog = new SyncStallWatchdog(stallLimitMs);
        let stalled = false;
        let idleMinutes = 0;
        let killTimer: NodeJS.Timeout | null = null;
        const stallTimer =
          stallLimitMs > 0
            ? setInterval(() => {
                if (stalled || !watchdog.stalled()) return;
                stalled = true;
                idleMinutes = Math.floor(watchdog.idleMs() / 60_000);
                logger.warn({ idleMinutes }, 'Cloud sync made no progress, stopping it');
                child.kill('SIGTERM');
                killTimer = setTimeout(() => child.kill('SIGKILL'), SYNC_STALL_KILL_GRACE_MS);
                killTimer.unref();
              }, SYNC_STALL_CHECK_MS)
            : null;
        stallTimer?.unref();
        const stopStallTimers = (): void => {
          if (stallTimer) clearInterval(stallTimer);
          if (killTimer) clearTimeout(killTimer);
        };

        let lastStderrTail = '';
        // kopia writes one progress record per line and overwrites the in-place
        // tick via `\r`; chunks from the OS can split a record. Buffer the
        // leftover and only feed the parser whole records.
        let partial = '';
        if (child.stderr) {
          child.stderr.on('data', (data: Buffer) => {
            const chunk = data.toString();
            lastStderrTail = (lastStderrTail + chunk).slice(-2048);
            partial += chunk;
            const records = partial.split(/[\r\n]+/);
            partial = records.pop() ?? '';
            for (const record of records) {
              if (record.length > 0) {
                this.parseKopiaSyncProgress(record);
                watchdog.record(record);
              }
            }
            // kopia starts each progress tick with `\r` and never ends it, so the
            // latest tick is still in `partial` until the next one arrives.
            if (partial.length > 0) watchdog.record(partial);
          });
        }

        child.once('error', (err) => {
          stopStallTimers();
          this.activeSyncProcess = null;
          this.syncCancelRequested = false;
          reject(new Error('kopia sync failed to start', { cause: err }));
        });

        child.once('close', (code, signal) => {
          stopStallTimers();
          this.activeSyncProcess = null;
          const wasUserCancel = this.syncCancelRequested;
          this.syncCancelRequested = false;
          if (signal === 'SIGTERM' && wasUserCancel) {
            reject(new Error('Sync cancelled by user'));
            return;
          }
          if (stalled) {
            reject(new Error(`Sync stalled: no progress for ${String(idleMinutes)} min`));
            return;
          }
          if (signal) {
            reject(new Error(`kopia sync terminated by signal ${signal}`));
            return;
          }
          if (code !== 0) {
            const tail = lastStderrTail.trim();
            reject(
              new Error(`kopia sync exited with code ${String(code)}${tail ? `: ${tail}` : ''}`)
            );
            return;
          }
          if (lastStderrTail.trim()) {
            logger.debug({ stderr: lastStderrTail.trim() }, 'Kopia sync stderr tail');
          }
          resolve();
        });
      });
    })();
  }

  private parseKopiaSyncProgress(line: string): void {
    if (this.syncProgress) {
      parseKopiaSyncProgress(line, this.syncProgress);
    }
  }

  private async writeInstallInfoToRclone(installsRoot: string, folderId: string): Promise<void> {
    try {
      const info = await installIdentityService.getInstallInfo();
      const tmpPath = '/tmp/install-info.json';
      await writeFile(tmpPath, JSON.stringify(info, null, 2), 'utf-8');

      await execFile(
        config.rcloneBinaryPath,
        [
          'copyto',
          '--config',
          config.rcloneConfigPath,
          tmpPath,
          `${installsRoot}/${folderId}/install-info.json`,
        ],
        { timeout: 30000 }
      );
    } catch (error) {
      // Non-fatal — the backup itself is fine
      logger.warn({ error }, 'Failed to write install-info.json to cloud');
    }
  }

  private async writeInstallInfoToFilesystem(folderId: string, basePath: string): Promise<void> {
    try {
      const info = await installIdentityService.getInstallInfo();
      const dir = `${basePath}/SignalK-Backups/${folderId}`;
      await mkdir(dir, { recursive: true });
      await writeFile(`${dir}/install-info.json`, JSON.stringify(info, null, 2), 'utf-8');
    } catch (error) {
      // Non-fatal — the backup itself is fine
      logger.warn({ error, folderId }, 'Failed to write install-info.json to filesystem');
    }
  }

  private async getRepoSize(): Promise<number> {
    let total = 0;
    const walk = async (dir: string): Promise<void> => {
      try {
        const entries = await readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = join(dir, entry.name);
          if (entry.isFile()) {
            const s = await stat(fullPath);
            total += s.size;
          } else if (entry.isDirectory()) {
            await walk(fullPath);
          }
        }
      } catch {
        // Permission or access error — skip
      }
    };
    await walk(config.kopiaRepoPath);
    return total;
  }

  private refreshInternetAvailability(): Promise<boolean> {
    if (this.internetCheckInFlight) {
      return this.internetCheckInFlight;
    }

    const check: Promise<boolean> = this.checkInternet()
      .then((available) => {
        if (this.internetCheckInFlight === check) {
          this.internetAvailable = available;
          this.internetCheckedAt = Date.now();
        }
        return available;
      })
      .finally(() => {
        if (this.internetCheckInFlight === check) {
          this.internetCheckInFlight = null;
        }
      });

    this.internetCheckInFlight = check;
    return check;
  }

  private checkInternet(): Promise<boolean> {
    const attempt = async (retry: number): Promise<boolean> => {
      const result = await new Promise<boolean>((resolve) => {
        const socket: Socket = connect(
          { host: 'www.googleapis.com', port: 443, timeout: CONNECTIVITY_TIMEOUT_MS },
          () => {
            socket.destroy();
            resolve(true);
          }
        );
        socket.on('error', () => {
          socket.destroy();
          resolve(false);
        });
        socket.on('timeout', () => {
          socket.destroy();
          resolve(false);
        });
      });

      if (result) return true;
      if (retry >= INTERNET_CHECK_TOTAL_ATTEMPTS) return false;

      const delay = INTERNET_CHECK_BASE_DELAY_MS * 2 ** (retry - 1);
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
      return attempt(retry + 1);
    };

    return attempt(1);
  }

  private async updateSyncStatus(
    lastSync: string | null,
    lastSyncError: string | null
  ): Promise<void> {
    const settings = await settingsService.get();
    const cloudSync: CloudSyncSettings = settings.cloudSync ?? defaultCloudSyncSettings();

    if (lastSync !== null) {
      cloudSync.lastSync = lastSync;
    }
    cloudSync.lastSyncError = lastSyncError;
    await settingsService.update({ cloudSync });
  }

  private restartSchedule(cloudSync: CloudSyncSettings): void {
    this.stopSchedule();

    if (cloudSync.syncMode !== 'scheduled') {
      return;
    }

    const intervalMs = cloudSync.syncFrequency === 'weekly' ? WEEK_MS : DAY_MS;
    const delayMs = msUntilNextSync(cloudSync.lastSync, intervalMs, Date.now());

    logger.info(
      { frequency: cloudSync.syncFrequency, intervalMs, delayMs, lastSync: cloudSync.lastSync },
      'Starting cloud sync schedule'
    );

    this.scheduleNextSync(intervalMs, delayMs);
  }

  private scheduleNextSync(intervalMs: number, delayMs: number): void {
    const generation = this.scheduleGeneration;
    this.syncScheduleTimeout = setTimeout(() => {
      this.syncScheduleTimeout = null;
      void this.runScheduledSync(intervalMs, generation);
    }, delayMs);
  }

  // One-shot and re-read each time: a manual sync or one that outlasts the interval moves the next run instead of colliding with it.
  private async runScheduledSync(intervalMs: number, generation: number): Promise<void> {
    const readLastSync = async (): Promise<string | null> =>
      (await settingsService.get()).cloudSync?.lastSync ?? null;

    try {
      const settings = await settingsService.get();
      if (generation !== this.scheduleGeneration) return;
      const hold = this.automaticSyncHold(settings.cloudSync);
      const due =
        msUntilNextSync(settings.cloudSync?.lastSync ?? null, intervalMs, Date.now()) === 0;
      if (due && hold) {
        logger.info({ reason: hold }, 'Scheduled cloud sync waiting');
      } else if (due) {
        await this.syncToCloud();
      }
    } catch (error) {
      logger.warn({ error }, 'Scheduled cloud sync failed');
    }

    if (generation !== this.scheduleGeneration) return;

    let delayMs = SYNC_RETRY_MS;
    try {
      delayMs = msUntilNextSync(await readLastSync(), intervalMs, Date.now()) || SYNC_RETRY_MS;
    } catch (error) {
      logger.warn({ error }, 'Failed to read last cloud sync time; retrying later');
    }
    if (generation === this.scheduleGeneration) {
      this.scheduleNextSync(intervalMs, delayMs);
    }
  }
}

export const cloudSyncService = new CloudSyncService();
