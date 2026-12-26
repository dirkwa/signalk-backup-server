import { createReadStream, createWriteStream, existsSync, readdirSync } from 'fs';
import { mkdir, rm, readdir, stat, lstat, writeFile, copyFile, open } from 'fs/promises';
import { join, dirname, basename } from 'path';
import { ZipArchive } from 'archiver';
import { Extract } from 'unzip-stream';

import { config } from '../config/index.js';
import { logger } from './logger.js';
import { versionService } from './version-service.js';
import { kopiaClient, type KopiaClient, type KopiaSnapshot } from './kopia-client.js';
import { settingsService } from './settings-service.js';
import { runMaintenance } from './maintenance-gate.js';
import { isIgnoredDir, unreadableIgnoreLines } from './ignore-match.js';
// keeper used historyBackupService here; in signalk-backup history is
// deferred to v2 (no InfluxDB/Grafana access from inside the plugin).
import type {
  BackupMetadata,
  BackupRequest,
  BackupResult,
  BackupType,
  CleanupResult,
  StorageStats,
  BackupSizeEstimate,
  RetentionConfig,
  RepositoryStats,
} from '../types/backup.js';
import { DEFAULT_RETENTION } from '../types/backup.js';
import type { ImageVersion } from '../types/version.js';

const UNKNOWN_VERSION: ImageVersion = {
  tag: 'unknown',
  fullRef: 'unknown',
  registry: 'unknown',
  owner: 'unknown',
  repository: 'unknown',
  channel: 'stable',
};

const CONFIG_FILES = ['settings.json', 'security.json', 'package.json', 'baseDeltas.json'];

const CONFIG_DIRS = ['plugin-config-data', 'applicationData'];

const CA_BACKUP_DIR = '.https-ca';

const HISTORY_BACKUP_DIR = '.history-backup';

// appstore-cache/ is refilled by signalk-server on its own and changes whenever the App Store is opened.
const DEFAULT_BACKUP_EXCLUSIONS = ['node_modules/', 'charts*/', 'appstore-cache/'];

/**
 * Patterns that are ALWAYS excluded, regardless of user settings.
 *
 * `.kopiaignore` — the file we write right next to the snapshot root.
 *
 * Inside our own plugin-config-data/signalk-backup/ tree, we must
 * exclude things that would cause snapshot N to contain snapshot N-1
 * of itself (kopia-repo grows without bound) but we deliberately
 * INCLUDE database-exports/ — that's the staging area the plugin uses
 * to drop QuestDB parquets that should travel with the snapshot.
 *
 * Architectural — these patterns are never user-toggleable.
 */
const ALWAYS_EXCLUDED = [
  '.kopiaignore',
  'plugin-config-data/signalk-backup/kopia-repo/',
  // Also matches the config and password file of a copy that is open for restoring.
  'plugin-config-data/signalk-backup/kopia-config*',
  'plugin-config-data/signalk-backup/rclone.conf*',
  'plugin-config-data/signalk-backup/restore-pending',
  'plugin-config-data/signalk-backup/settings.json',
  'plugin-config-data/signalk-backup/install-id',
  'plugin-config-data/signalk-backup/.tmp/',
];

/**
 * Plugin-config-data subdirectories that contain *live database state*
 * (running InfluxDB / QuestDB / Grafana files, etc.). Filesystem-level
 * snapshots of these while the DB is writing can produce silently
 * inconsistent backups that look fine on disk but fail to restore.
 *
 * Excluded by default for safety — the user can override via
 * `dbDataExclusionsOverride: false` in settings to include them anyway,
 * which is appropriate when SignalK (and the DB containers) are stopped,
 * or when the user accepts the risk.
 *
 * The list is a glob-pattern match against the *immediate* subdirectory
 * name under plugin-config-data — `*` is a single-segment wildcard.
 */
const DB_PLUGIN_DEFAULT_EXCLUSIONS = [
  'plugin-config-data/signalk-questdb/',
  'plugin-config-data/signalk-grafana/',
  'plugin-config-data/signalk-influxdb*/',
  'plugin-config-data/signalk-history*/',
];

/**
 * Caches that plugins rebuild on demand. Backing them up costs snapshot
 * space and cloud upload for nothing; signalk-charts-provider-simple's
 * raster tile cache alone can reach 1 GiB and is keyed by chart file
 * mtime, so a restored copy is stale anyway. The plugins' settings next
 * to these directories are still backed up.
 */
const PLUGIN_CACHE_EXCLUSIONS = [
  // Matched by name one level inside each plugin's data directory; caches named otherwise carry a CACHEDIR.TAG.
  'plugin-config-data/*/cache/',
  'plugin-config-data/*/.cache/',
  'plugin-config-data/*/*-cache/',
  'plugin-config-data/*/tmp/',
  'plugin-config-data/*/.tmp/',
  'plugin-config-data/*/temp/',
  // A WASM plugin's data directory is vfs/, the root of the virtual filesystem the server keeps for it.
  'plugin-config-data/*/vfs/cache/',
  'plugin-config-data/*/vfs/.cache/',
  'plugin-config-data/*/vfs/*-cache/',
  'plugin-config-data/*/vfs/tmp/',
  'plugin-config-data/*/vfs/.tmp/',
  'plugin-config-data/*/vfs/temp/',
];

const CA_FILES = ['ca-cert.pem', 'ca-key.pem'];

// A plugin subdirectory this big, mostly in files modified within the window, is suggested as a cache to exclude.
const CACHE_CANDIDATE_MIN_BYTES = 100 * 1024 * 1024;
const CACHE_CANDIDATE_MIN_RECENT_SHARE = 0.5;
const CACHE_CANDIDATE_WINDOW_MS = 24 * 60 * 60 * 1000;

const CACHEDIR_TAG_SIGNATURE = 'Signature: 8a477f597d28d172789f06886806bc55';

// Kopia's default policy skips the contents of a directory whose CACHEDIR.TAG starts with the signature (https://bford.info/cachedir/).
async function hasCacheDirTag(dirPath: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(join(dirPath, 'CACHEDIR.TAG'), 'r');
    const buf = Buffer.alloc(CACHEDIR_TAG_SIGNATURE.length);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString('latin1') === CACHEDIR_TAG_SIGNATURE;
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

// lstat, not stat: an entry swapped for a symlink after readdir must not lead the scan outside the data directory.
async function isRealDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

// An empty/absent dir is safe to `repository create`; non-empty means a repo we must connect to, never create over.
export function hasRepositoryData(repoPath: string): boolean {
  if (!existsSync(repoPath)) return false;
  try {
    return readdirSync(repoPath).length > 0;
  } catch {
    // Unreadable directory: assume it holds data so we never create over it.
    return true;
  }
}

// A failed connect never modifies storage, so every branch reassures the user their backups are safe.
export function classifyConnectFailure(stderr: string, repoPath: string): Error {
  if (
    /password is invalid|access denied|invalid password|invalid repository password/i.test(stderr)
  ) {
    return new Error(
      'Your existing backups are SAFE. The configured backup password does not match ' +
        'the one the repository was created with. Set the original password (the one used ' +
        'when backups were first created) and restart. The repository will NOT be modified.'
    );
  }
  if (/found existing data in storage location/i.test(stderr)) {
    return new Error(
      'Your existing backups are SAFE, but the local connection state (kopia-config) is ' +
        'missing or stale. Reconnect from a shell with: ' +
        `kopia repository connect filesystem --path ${repoPath} ` +
        '(using your backup password). The repository will NOT be re-created.'
    );
  }
  return new Error(`Cannot connect to the existing Kopia repository (backups are safe): ${stderr}`);
}

/**
 * Convert a Kopia snapshot to BackupMetadata for API compatibility
 */
function snapshotToMetadata(snapshot: KopiaSnapshot): BackupMetadata {
  // Kopia prefixes user tags with "tag:" in JSON output — strip the prefix
  const rawTags = snapshot.tags ?? {};
  const tags: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawTags)) {
    tags[key.replace(/^tag:/, '')] = value;
  }

  // Parse version from tags
  let version: ImageVersion = UNKNOWN_VERSION;
  const versionTag = tags['signalk-version'];
  if (versionTag) {
    try {
      version = JSON.parse(versionTag) as ImageVersion;
    } catch {
      version = { ...UNKNOWN_VERSION, tag: versionTag };
    }
  }

  return {
    id: snapshot.id,
    createdAt: snapshot.startTime,
    version,
    type: (tags['type'] ?? 'manual') as BackupType,
    size: snapshot.rootEntry?.summ?.size ?? 0,
    path: `kopia://${snapshot.id}`,
    description: snapshot.description || undefined,
    checksum: `kopia:${snapshot.id}`,
    includesPlugins: tags['includes-plugins'] === 'true',
    includesPluginData: tags['includes-plugin-data'] === 'true',
    includesHistory: tags['includes-history'] === 'true',
  };
}

class BackupService {
  private initialized = false;
  private retentionQueue: Promise<unknown> = Promise.resolve();

  /**
   * Initialize backup service - set up Kopia repository
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    try {
      // Get repository password (always a string; default if no custom password set)
      const password = await settingsService.getKopiaPassword();
      kopiaClient.setPassword(password);

      // Check if repository already exists and is connected
      const connected = await kopiaClient.isRepositoryConnected();

      if (!connected) {
        if (hasRepositoryData(config.kopiaRepoPath)) {
          await this.connectExistingRepository();
        } else {
          // Genuinely empty/absent storage — safe to create.
          await kopiaClient.initRepository();
          logger.info('Created new Kopia repository');
        }
      } else {
        // connectRepository adopts the owner itself; this heals an identity that drifted on an earlier connect.
        await kopiaClient.adoptMaintenanceOwner();
      }

      if (config.kopiaCacheMb > 0) {
        try {
          await kopiaClient.setCacheLimits(config.kopiaCacheMb);
        } catch (error) {
          // A cache over budget costs disk, not backups; never fail start-up on it.
          logger.warn({ error }, 'Could not set the kopia cache limits');
        }
      }

      await this.applyKopiaRetentionPolicy();

      this.initialized = true;
      logger.info('Backup service initialized with Kopia');
    } catch (error) {
      logger.error({ error }, 'Failed to initialize backup service');
      throw error;
    }
  }

  // Storage exists, so connect — never create-over (kopia refuses, and a create would orphan snapshots).
  // A lost kopia-config is recoverable via connect; a password mismatch is not, so we classify the failure.
  private async connectExistingRepository(): Promise<void> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await kopiaClient.connectRepository();
        logger.info(
          attempt === 1
            ? 'Connected to existing Kopia repository'
            : 'Connected to existing Kopia repository (after retry)'
        );
        return;
      } catch (error) {
        if (attempt === 1) {
          logger.warn({ error }, 'Kopia connect failed, retrying');
          continue;
        }
        logger.error({ error }, 'Cannot connect to existing Kopia repository');
        const message = error instanceof Error ? error.message : String(error);
        throw classifyConnectFailure(message, config.kopiaRepoPath);
      }
    }
  }

  // Re-key the local repository in place so a password change keeps the
  // existing snapshots. Three defenses against the kopia#3049 lockout class:
  // (1) connect with the OLD password first — refuse if it doesn't open the
  // repo; (2) stash kopia-config* before touching it and restore on any
  // failure; (3) after change-password, prove the NEW password reconnects
  // before the caller persists it. On any failure the old password still
  // works and nothing is persisted. Cloud repos are out of scope.
  async rekeyRepository(oldPassword: string, newPassword: string): Promise<void> {
    if (!hasRepositoryData(config.kopiaRepoPath)) {
      // No repo yet — nothing to re-key; the new password is used when the
      // repo is first created. Caller persists it.
      kopiaClient.setPassword(newPassword);
      this.initialized = false;
      return;
    }

    kopiaClient.setPassword(oldPassword);
    if (!(await kopiaClient.isRepositoryConnected())) {
      try {
        await kopiaClient.connectRepository();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error({ error }, 'Re-key aborted: cannot open repository with the current password');
        throw classifyConnectFailure(message, config.kopiaRepoPath);
      }
    }

    const stash = await this.stashKopiaConfig();
    try {
      await kopiaClient.changePassword(newPassword);
    } catch (error) {
      await this.restoreKopiaConfig(stash);
      kopiaClient.setPassword(oldPassword);
      logger.error(
        { error },
        'change-password failed; restored prior config, repository unchanged'
      );
      throw new Error(
        'Could not change the repository password. Your existing backups are SAFE and the ' +
          'previous password still works — nothing was changed.',
        { cause: error }
      );
    }

    try {
      await kopiaClient.disconnectRepository();
      kopiaClient.setPassword(newPassword);
      await kopiaClient.connectRepository();
    } catch (error) {
      await this.restoreKopiaConfig(stash);
      kopiaClient.setPassword(oldPassword);
      try {
        await kopiaClient.connectRepository();
      } catch {
        // best effort — the restored config still holds the working state
      }
      logger.error({ error }, 'Re-key could not be verified with the new password; rolled back');
      throw new Error(
        'The password change could not be verified, so it was rolled back. Your existing ' +
          'backups are SAFE and the previous password still works.',
        { cause: error }
      );
    }

    await this.discardStash(stash);
    this.initialized = true;
    logger.info('Repository password changed and verified');
  }

  // Copy kopia-config and any kopia-config.* siblings aside so a failed
  // re-key can be rolled back. Returns the list of (original, backup) pairs.
  private async stashKopiaConfig(): Promise<Array<[string, string]>> {
    const dir = dirname(config.kopiaConfigPath);
    const prefix = basename(config.kopiaConfigPath);
    const pairs: Array<[string, string]> = [];
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return pairs;
    }
    for (const name of entries) {
      if (name === prefix || name.startsWith(`${prefix}.`)) {
        const original = join(dir, name);
        const backup = `${original}.rekey-bak`;
        try {
          await copyFile(original, backup);
          pairs.push([original, backup]);
        } catch (error) {
          logger.warn({ error, file: name }, 'Could not stash kopia config file');
        }
      }
    }
    return pairs;
  }

  private async restoreKopiaConfig(stash: Array<[string, string]>): Promise<void> {
    for (const [original, backup] of stash) {
      try {
        await copyFile(backup, original);
        await rm(backup, { force: true });
      } catch (error) {
        logger.warn({ error, file: original }, 'Could not restore stashed kopia config file');
      }
    }
  }

  private async discardStash(stash: Array<[string, string]>): Promise<void> {
    for (const [, backup] of stash) {
      await rm(backup, { force: true }).catch(() => {});
    }
  }

  async createBackup(request: BackupRequest = {}): Promise<BackupResult> {
    await this.ensureInitialized();

    const type = request.type ?? 'manual';
    const includePlugins = request.includePlugins ?? false;
    const includePluginData = request.includePluginData ?? false;

    // includeHistory: use explicit request flag if provided, else fall back to setting
    let includeHistory = request.includeHistory ?? undefined;
    if (includeHistory === undefined) {
      includeHistory = (await settingsService.getSetting('includeHistoryInBackups')) ?? false;
    }

    logger.info({ type, includePlugins, includePluginData, includeHistory }, 'Creating backup');

    try {
      // Get current SignalK version
      const version = await versionService.getCurrentVersion();

      // Build tags for this snapshot
      const tags: Record<string, string> = {
        type: type,
        'signalk-version': JSON.stringify(version ?? UNKNOWN_VERSION),
        'includes-plugins': String(includePlugins),
        'includes-plugin-data': String(includePluginData),
        'includes-history': String(includeHistory),
      };

      // Build description
      const description = request.description ?? `${type} backup`;

      // Build .kopiaignore from DB plugin defaults + plugin caches +
      // user-configured exclusions + architectural defaults + per-backup
      // flags. A later `!pattern` re-includes what an earlier line excluded,
      // so the user's rules can bring back a DB directory or cache, and
      // ALWAYS_EXCLUDED comes last so no user rule can bring back our own
      // repository.
      const exclusions = await this.getExclusions();
      // Saving rejects such lines; one stored before that would fail the snapshot, so it is left out.
      const unreadable = unreadableIgnoreLines(exclusions);
      if (unreadable.length > 0) {
        logger.warn({ unreadable }, 'Skipping exclusion patterns kopia cannot read');
      }
      const ignoreLines = [
        ...DB_PLUGIN_DEFAULT_EXCLUSIONS,
        ...PLUGIN_CACHE_EXCLUSIONS,
        ...exclusions.filter((e) => !unreadable.includes(e)),
        ...ALWAYS_EXCLUDED,
      ];

      // Per-backup flags can override user exclusions
      if (includePlugins) {
        const idx = ignoreLines.indexOf('node_modules/');
        if (idx !== -1) ignoreLines.splice(idx, 1);
      }
      if (includePluginData) {
        const idx = ignoreLines.indexOf('plugin-config-data/');
        if (idx !== -1) ignoreLines.splice(idx, 1);
      }

      const ignorePath = join(config.signalkDataPath, '.kopiaignore');
      if (ignoreLines.length > 0) {
        await writeFile(ignorePath, ignoreLines.join('\n') + '\n');
        logger.debug({ ignoreLines }, 'Wrote .kopiaignore for backup exclusions');
      } else {
        await rm(ignorePath, { force: true });
      }

      // Stage CA files into signalk data dir so they're included in the snapshot
      const caBackupPath = join(config.signalkDataPath, CA_BACKUP_DIR);
      await this.stageCaFiles(caBackupPath);

      // keeper staged history data (InfluxDB/Grafana) here. In
      // signalk-backup-server history backups are deferred to v2 — the
      // plugin has no access to the host history dir or the InfluxDB
      // process. The flag is preserved for tag compatibility but does
      // nothing. See HISTORY_BACKUP_DIR below for the marker path.
      void HISTORY_BACKUP_DIR;

      try {
        // Create Kopia snapshot of SignalK data
        const snapshot = await kopiaClient.createSnapshot(config.signalkDataPath, {
          tags,
          description,
        });

        const metadata = snapshotToMetadata(snapshot);

        // Enforce retention policy
        await this.enforceRetention();

        logger.info(
          { backupId: metadata.id, size: metadata.size, type },
          'Backup created successfully'
        );

        return {
          success: true,
          backup: metadata,
        };
      } finally {
        // Always clean up staged files. History staging is a no-op in
        // this build (deferred to v2); only the ignore file and CA staging
        // dir need cleanup. See backup-service.stageHistoryFiles() above.
        await rm(ignorePath, { force: true });
        await rm(caBackupPath, { recursive: true, force: true });
      }
    } catch (error) {
      logger.error({ error, type }, 'Failed to create backup');
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  async listBackups(): Promise<BackupMetadata[]> {
    if (!this.initialized) {
      try {
        await this.initialize();
      } catch {
        return [];
      }
    }

    return this.listBackupsIn(kopiaClient);
  }

  /** The backups in the repository of `client`, newest first. */
  async listBackupsIn(client: Pick<KopiaClient, 'listSnapshots'>): Promise<BackupMetadata[]> {
    const snapshots = await client.listSnapshots();
    return snapshots
      .map(snapshotToMetadata)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  async listBackupsByType(type: BackupType): Promise<BackupMetadata[]> {
    await this.ensureInitialized();

    const snapshots = await kopiaClient.listSnapshots({
      tags: { type },
    });
    return snapshots
      .map(snapshotToMetadata)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  async getBackup(id: string): Promise<BackupMetadata | null> {
    await this.ensureInitialized();

    const snapshots = await kopiaClient.listSnapshots();
    const snapshot = snapshots.find((s) => s.id === id);
    return snapshot ? snapshotToMetadata(snapshot) : null;
  }

  async getLastBackupTime(): Promise<number> {
    const backups = await this.listBackups();
    if (backups.length === 0) return 0;

    const latest = backups[0];
    return latest ? new Date(latest.createdAt).getTime() : 0;
  }

  async deleteBackup(id: string): Promise<boolean> {
    await this.ensureInitialized();

    const backup = await this.getBackup(id);
    if (!backup) {
      logger.warn({ backupId: id }, 'Backup not found');
      return false;
    }

    try {
      await kopiaClient.deleteSnapshot(id);
      // Run maintenance to reclaim space from deleted snapshots
      await runMaintenance(() => kopiaClient.maintenanceRun());
      logger.info({ backupId: id }, 'Backup deleted');
      return true;
    } catch (error) {
      logger.error({ error, backupId: id }, 'Failed to delete backup');
      return false;
    }
  }

  // kopia prunes by count at snapshot-creation time and cannot see the type tags, so any ceiling here deletes manual backups the app promises to keep; enforceRetention is the only thing that may delete.
  async applyKopiaRetentionPolicy(): Promise<void> {
    await kopiaClient.setPolicy(config.signalkDataPath, {
      keepLatest: 0,
      keepHourly: 0,
      keepDaily: 0,
      keepWeekly: 0,
      keepMonthly: 0,
      keepAnnual: 0,
    });
  }

  // Hourly and daily backups both fire at midnight; run concurrently, both passes list the same expired snapshots and the loser fails to delete what the winner already removed.
  async enforceRetention(): Promise<CleanupResult> {
    const run = this.retentionQueue.then(() => this.runRetention());
    this.retentionQueue = run.catch(() => undefined);
    return run;
  }

  private async runRetention(): Promise<CleanupResult> {
    await this.ensureInitialized();

    // Per-user retention from settings, falling back to DEFAULT_RETENTION
    // for fresh installs or any field the user hasn't customised.
    const settings = await settingsService.get();
    const userRetention = settings.retention;
    const retention: RetentionConfig = {
      hourly: userRetention?.hourly ?? DEFAULT_RETENTION.hourly,
      daily: userRetention?.daily ?? DEFAULT_RETENTION.daily,
      weekly: userRetention?.weekly ?? DEFAULT_RETENTION.weekly,
      startup: userRetention?.startup ?? DEFAULT_RETENTION.startup,
    };

    const result: CleanupResult = {
      deletedCount: 0,
      freedBytes: 0,
      deletedIds: [],
    };

    const tiers: (keyof RetentionConfig)[] = ['hourly', 'daily', 'weekly', 'startup'];

    for (const tier of tiers) {
      const maxCount = retention[tier];
      const snapshots = await kopiaClient.listSnapshots({ tags: { type: tier } });
      const sorted = snapshots
        .map(snapshotToMetadata)
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

      const toDelete = sorted.slice(maxCount);

      for (const backup of toDelete) {
        try {
          await kopiaClient.deleteSnapshot(backup.id);
          result.freedBytes += backup.size;
          result.deletedIds.push(backup.id);
          result.deletedCount++;
        } catch (error) {
          logger.warn({ error, backupId: backup.id }, 'Failed to delete expired backup');
        }
      }
    }

    if (result.deletedCount > 0) {
      // Run maintenance to reclaim space
      try {
        await runMaintenance(() => kopiaClient.maintenanceRun());
      } catch (error) {
        logger.warn({ error }, 'Kopia maintenance after retention cleanup failed');
      }

      logger.info(
        { deletedCount: result.deletedCount, freedBytes: result.freedBytes },
        'Retention policy enforced'
      );
    }

    return result;
  }

  async getStorageStats(): Promise<StorageStats> {
    if (!this.initialized) {
      try {
        await this.initialize();
      } catch {
        return {
          totalSize: 0,
          countByType: {
            hourly: 0,
            daily: 0,
            weekly: 0,
            startup: 0,
            manual: 0,
            'pre-update': 0,
            'pre-restore': 0,
          },
          sizeByType: {
            hourly: 0,
            daily: 0,
            weekly: 0,
            startup: 0,
            manual: 0,
            'pre-update': 0,
            'pre-restore': 0,
          },
          oldestBackup: null,
          newestBackup: null,
        };
      }
    }

    const snapshots = await kopiaClient.listSnapshots();
    const backups = snapshots.map(snapshotToMetadata);

    const countByType: Record<BackupType, number> = {
      hourly: 0,
      daily: 0,
      weekly: 0,
      startup: 0,
      manual: 0,
      'pre-update': 0,
      'pre-restore': 0,
    };

    const sizeByType: Record<BackupType, number> = {
      hourly: 0,
      daily: 0,
      weekly: 0,
      startup: 0,
      manual: 0,
      'pre-update': 0,
      'pre-restore': 0,
    };

    let totalSize = 0;
    let oldestBackup: string | null = null;
    let newestBackup: string | null = null;

    for (const backup of backups) {
      countByType[backup.type]++;
      sizeByType[backup.type] += backup.size;
      totalSize += backup.size;

      if (!oldestBackup || backup.createdAt < oldestBackup) {
        oldestBackup = backup.createdAt;
      }
      if (!newestBackup || backup.createdAt > newestBackup) {
        newestBackup = backup.createdAt;
      }
    }

    return {
      totalSize,
      countByType,
      sizeByType,
      oldestBackup,
      newestBackup,
    };
  }

  async getRepositoryStats(): Promise<RepositoryStats> {
    await this.ensureInitialized();

    try {
      const status = await kopiaClient.getRepositoryStatus();
      const snapshots = await kopiaClient.listSnapshots();
      const backups = snapshots.map(snapshotToMetadata);

      const originalSize = backups.reduce((sum, b) => sum + b.size, 0);
      const totalSize = await this.getDirectorySize(config.kopiaRepoPath);
      // Clamp: filesystem metadata can briefly exceed logical size on a first tiny snapshot.
      const dedupSavings = Math.max(0, originalSize - totalSize);

      return {
        totalSize,
        originalSize,
        snapshotCount: backups.length,
        dedupSavings,
        compressionRatio: 0,
        status: status.status ?? 'connected',
      };
    } catch (error) {
      logger.warn({ error }, 'Failed to get repository stats');
      return {
        totalSize: 0,
        originalSize: 0,
        snapshotCount: 0,
        dedupSavings: 0,
        compressionRatio: 0,
        status: 'error',
      };
    }
  }

  async calculateBackupSize(
    options: {
      includePlugins?: boolean;
      includePluginData?: boolean;
      includeHistory?: boolean;
    } = {}
  ): Promise<BackupSizeEstimate> {
    const signalkPath = config.signalkDataPath;
    let configSize = 0;
    let pluginsSize = 0;
    const pluginDataSize = 0;
    let historySize = 0;

    for (const file of CONFIG_FILES) {
      const filePath = join(signalkPath, file);
      if (existsSync(filePath)) {
        const stats = await stat(filePath);
        configSize += stats.size;
      }
    }

    for (const dir of CONFIG_DIRS) {
      const dirPath = join(signalkPath, dir);
      if (existsSync(dirPath)) {
        configSize += await this.getDirSize(dirPath);
      }
    }

    if (options.includePlugins) {
      const nodeModulesPath = join(signalkPath, 'node_modules');
      if (existsSync(nodeModulesPath)) {
        pluginsSize = await this.getDirSize(nodeModulesPath);
      }
    }

    // keeper measured config.historyDataPath here; history is deferred to v2
    // in signalk-backup-server, so historySize stays 0 even when the
    // includeHistory flag is set.
    if (options.includeHistory) {
      historySize = 0;
    }

    const totalSize = configSize + pluginsSize + pluginDataSize + historySize;

    let warning: string | undefined;
    if (totalSize > 100 * 1024 * 1024) {
      warning = `Backup will be ~${Math.round(totalSize / (1024 * 1024))} MB. Kopia deduplication will reduce actual storage needed.`;
    }

    return {
      configSize,
      pluginsSize,
      pluginDataSize,
      historySize,
      totalSize,
      warning,
    };
  }

  private async getDirSize(dirPath: string): Promise<number> {
    let size = 0;

    try {
      const entries = await readdir(dirPath, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = join(dirPath, entry.name);

        if (entry.isDirectory()) {
          size += await this.getDirSize(fullPath);
        } else if (entry.isFile()) {
          const stats = await stat(fullPath);
          size += stats.size;
        }
      }
    } catch {
      // Ignore errors (permission issues, etc.)
    }

    return size;
  }

  /**
   * Convert backup to ZIP format for download.
   * Restores snapshot to temp dir, then creates ZIP.
   */
  async createZipFromBackup(id: string, outputPath: string): Promise<boolean> {
    await this.ensureInitialized();

    const backup = await this.getBackup(id);
    if (!backup) return false;

    // keeper used config.backupPath here; in signalk-backup that role is
    // played by config.dataDir (the plugin's data sub-path).
    const tempDir = join(config.dataDir, '.tmp', id);
    await mkdir(tempDir, { recursive: true });

    try {
      // Restore Kopia snapshot to temp directory
      await kopiaClient.restoreSnapshot(id, tempDir);

      // Create ZIP from restored files
      const output = createWriteStream(outputPath);
      const archive = new ZipArchive({ zlib: { level: 9 } });

      await new Promise<void>((resolve, reject) => {
        output.on('close', resolve);
        archive.on('error', reject);

        archive.pipe(output);
        archive.directory(tempDir, false);
        archive.finalize();
      });

      return true;
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  /**
   * Import a backup from uploaded ZIP file
   */
  async importFromZip(zipPath: string, description?: string): Promise<BackupResult> {
    await this.ensureInitialized();

    const tempDir = join(config.dataDir, '.tmp', `import-${Date.now()}`);

    try {
      await mkdir(tempDir, { recursive: true });

      // Extract ZIP
      await new Promise<void>((resolve, reject) => {
        createReadStream(zipPath)
          .pipe(Extract({ path: tempDir }))
          .on('close', resolve)
          .on('error', reject);
      });

      const requiredFiles = ['settings.json', 'security.json'];
      for (const file of requiredFiles) {
        if (!existsSync(join(tempDir, file))) {
          throw new Error(`Invalid backup: missing ${file}`);
        }
      }

      const version = await versionService.getCurrentVersion();

      const tags: Record<string, string> = {
        type: 'manual',
        'signalk-version': JSON.stringify(version ?? UNKNOWN_VERSION),
        'includes-plugins': String(existsSync(join(tempDir, 'node_modules'))),
        'includes-plugin-data': 'false',
        'includes-history': 'false',
      };

      // Create Kopia snapshot from extracted content
      const snapshot = await kopiaClient.createSnapshot(tempDir, {
        tags,
        description: description ?? 'Uploaded backup',
      });

      const metadata = snapshotToMetadata(snapshot);
      logger.info({ backupId: metadata.id }, 'Backup imported from ZIP');

      return {
        success: true,
        backup: metadata,
      };
    } catch (error) {
      logger.error({ error }, 'Failed to import backup from ZIP');
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  async verifyBackup(id: string): Promise<{ valid: boolean; error?: string }> {
    await this.ensureInitialized();

    const backup = await this.getBackup(id);
    if (!backup) {
      return { valid: false, error: 'Backup not found' };
    }

    const result = await kopiaClient.verifySnapshot(id);
    if (!result.verified) {
      return { valid: false, error: result.errors.join('; ') || 'Verification failed' };
    }

    return { valid: true };
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      await this.initialize();
    }
  }

  /**
   * keeper used config.httpsDataPath to stage HTTPS CA files into the
   * snapshot. signalk-backup-server doesn't manage HTTPS, so this is a
   * no-op. Kept as a method to preserve callers in createBackup().
   */
  private async stageCaFiles(_destDir: string): Promise<void> {
    // No HTTPS in signalk-backup-server. Reference args to satisfy lint.
    void _destDir;
    void CA_FILES;
  }

  /**
   * keeper used config.httpsDataPath to restore HTTPS CA files after a
   * restore. signalk-backup-server doesn't manage HTTPS, so this is a
   * no-op.
   */
  async restoreCaFiles(): Promise<void> {
    // No HTTPS in signalk-backup-server.
    void CA_BACKUP_DIR;
  }
  /**
   * Get the current list of excluded directory patterns.
   * Returns user-configured exclusions, or defaults if none are set.
   */
  async getExclusions(): Promise<string[]> {
    const settings = await settingsService.get();
    return settings.backupExclusions ?? [...DEFAULT_BACKUP_EXCLUSIONS];
  }

  // Existing snapshots are kept with the newly excluded data; tier retention prunes the scheduled ones, and manual, pre-update and pre-restore ones stay until deleted.
  async setExclusions(exclusions: string[]): Promise<void> {
    // Normalize: ensure trailing slash for directories
    const normalized = exclusions.map((e) => (e.endsWith('/') ? e : `${e}/`));

    // Separate history toggle from regular .kopiaignore exclusions
    const HISTORY_PATTERN = 'history (InfluxDB)/';
    const historyExcluded = normalized.includes(HISTORY_PATTERN);
    const dirExclusions = normalized.filter((e) => e !== HISTORY_PATTERN);

    await settingsService.update({
      backupExclusions: dirExclusions,
      includeHistoryInBackups: !historyExcluded,
    });
    logger.info(
      { exclusions: dirExclusions, includeHistory: !historyExcluded },
      'Backup exclusions updated'
    );
  }

  /**
   * List top-level directories in the SignalK data directory with sizes
   * and their exclusion status.
   *
   * `excluded`: matches a user-toggleable exclusion in `backupExclusions`.
   *             User can uncheck to include.
   * `lockedExcluded`: matches an architectural always-on exclusion (kopia
   *                   self-dir) or a DB plugin default. The UI should
   *                   render these as locked (read-only checked).
   * `lockReason`: human-readable why a row is locked.
   */
  async getDataDirectories(): Promise<
    Array<{
      name: string;
      size: number;
      excluded: boolean;
      lockedExcluded?: boolean;
      lockReason?: string;
      type?: 'dir' | 'history';
    }>
  > {
    const dataPath = config.signalkDataPath;
    const exclusions = await this.getExclusions();
    const includeHistory = (await settingsService.getSetting('includeHistoryInBackups')) ?? false;

    const entries = await readdir(dataPath, { withFileTypes: true });
    const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.'));

    const results = await Promise.all(
      dirs.map(async (dir) => {
        const dirPath = join(dataPath, dir.name);
        const size = await this.getDirectorySize(dirPath);
        const excluded = this.isExcluded(dir.name, exclusions);
        return {
          name: dir.name,
          size,
          excluded,
          type: 'dir' as const,
        };
      })
    );

    // keeper added a 'history (InfluxDB)' entry from config.historyDataPath
    // here. signalk-backup-server has no host history dir; we drop the row.
    void includeHistory;

    // Sort by size descending
    return results.sort((a, b) => b.size - a.size);
  }

  /**
   * List subdirectories of plugin-config-data with sizes and their
   * exclusion status. Distinct from getDataDirectories() because the UI
   * needs to render plugin-state separately — DB plugins (questdb, grafana,
   * influxdb) are auto-excluded for safety, our own state (signalk-backup)
   * is auto-excluded architecturally, and the user can toggle the rest.
   *
   * Only DB plugins and our own dir are flagged `lockedExcluded` in v0.1
   * — the override toggle for DB data lives in v0.2 (see docs/QuestDB-API
   * integration plan).
   */
  async getPluginDataDirectories(): Promise<
    Array<{
      name: string;
      size: number;
      excluded: boolean;
      lockedExcluded?: boolean;
      lockReason?: string;
    }>
  > {
    const pluginDataPath = join(config.signalkDataPath, 'plugin-config-data');
    if (!existsSync(pluginDataPath)) return [];
    const exclusions = await this.getExclusions();

    const entries = await readdir(pluginDataPath, { withFileTypes: true });
    const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.'));

    const results = await Promise.all(
      dirs.map(async (dir) => {
        const dirPath = join(pluginDataPath, dir.name);
        const size = await this.getDirectorySize(dirPath);
        const lockInfo = this.lockedReasonForPluginDir(dir.name);
        return {
          name: dir.name,
          size,
          // The webapp seeds each checkbox from this flag and rebuilds the list from the checkboxes on Save.
          excluded: lockInfo !== null || isIgnoredDir(`plugin-config-data/${dir.name}`, exclusions),
          lockedExcluded: lockInfo !== null,
          lockReason: lockInfo ?? undefined,
        };
      })
    );
    return results.sort((a, b) => b.size - a.size);
  }

  // Each hourly snapshot stores a new copy of what changed, so a big directory rewritten daily is likely a cache. A file counts in full once modified, so an appended log or database can show up too; these are only suggestions.
  async getCacheCandidates(): Promise<Array<{ path: string; size: number; recentBytes: number }>> {
    const pluginDataPath = join(config.signalkDataPath, 'plugin-config-data');
    if (!existsSync(pluginDataPath)) return [];
    const lines = [
      ...DB_PLUGIN_DEFAULT_EXCLUSIONS,
      ...PLUGIN_CACHE_EXCLUSIONS,
      ...(await this.getExclusions()),
      ...ALWAYS_EXCLUDED,
    ];
    const since = Date.now() - CACHE_CANDIDATE_WINDOW_MS;
    const candidates: Array<{ path: string; size: number; recentBytes: number }> = [];

    for (const plugin of await readdir(pluginDataPath, { withFileTypes: true })) {
      if (!plugin.isDirectory()) continue;
      const pluginRel = `plugin-config-data/${plugin.name}`;
      if (isIgnoredDir(pluginRel, lines)) continue;
      candidates.push(...(await this.cacheCandidatesIn(pluginRel, lines, since)));
    }
    return candidates.sort((a, b) => b.recentBytes - a.recentBytes);
  }

  private async cacheCandidatesIn(
    dataRel: string,
    lines: readonly string[],
    since: number
  ): Promise<Array<{ path: string; size: number; recentBytes: number }>> {
    const dataDir = join(config.signalkDataPath, dataRel);
    if (!(await isRealDirectory(dataDir)) || (await hasCacheDirTag(dataDir))) return [];
    let children;
    try {
      children = await readdir(dataDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const found: Array<{ path: string; size: number; recentBytes: number }> = [];
    for (const child of children) {
      if (!child.isDirectory()) continue;
      const rel = `${dataRel}/${child.name}`;
      const dirPath = join(config.signalkDataPath, rel);
      // A WASM plugin's data directory is vfs/, the root of its virtual filesystem; suggesting all of it would drop the plugin's own data too.
      if (child.name === 'vfs' && dirname(dataRel) === 'plugin-config-data') {
        if (!isIgnoredDir(rel, lines)) {
          found.push(...(await this.cacheCandidatesIn(rel, lines, since)));
        }
        continue;
      }
      const stats = await this.backedUpStats(dirPath, rel, lines, since);
      if (
        stats &&
        stats.size >= CACHE_CANDIDATE_MIN_BYTES &&
        stats.recentBytes >= stats.size * CACHE_CANDIDATE_MIN_RECENT_SHARE
      ) {
        found.push({ path: `${rel}/`, ...stats });
      }
    }
    return found;
  }

  // Null when a snapshot skips the directory: an ignore line matches it, it holds a cache tag, or it is no longer a directory (kopia stores a symlink without following it).
  private async backedUpStats(
    dirPath: string,
    rel: string,
    lines: readonly string[],
    since: number
  ): Promise<{ size: number; recentBytes: number } | null> {
    if (
      isIgnoredDir(rel, lines) ||
      !(await isRealDirectory(dirPath)) ||
      (await hasCacheDirTag(dirPath))
    ) {
      return null;
    }
    const stats = { size: 0, recentBytes: 0 };
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      return stats;
    }
    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name);
      if (entry.isFile()) {
        try {
          const s = await lstat(fullPath);
          if (!s.isFile()) continue;
          stats.size += s.size;
          if (s.mtimeMs >= since) stats.recentBytes += s.size;
        } catch {
          // Removed since readdir
        }
      } else if (entry.isDirectory()) {
        const sub = await this.backedUpStats(fullPath, `${rel}/${entry.name}`, lines, since);
        if (sub) {
          stats.size += sub.size;
          stats.recentBytes += sub.recentBytes;
        }
      }
    }
    return stats;
  }

  private lockedReasonForPluginDir(name: string): string | null {
    if (name === 'signalk-backup') {
      return 'Self-exclusion: backing up our own kopia repository would create infinite recursion.';
    }
    // Match against the DB defaults — these patterns are scoped to
    // plugin-config-data/<name>, so strip the prefix when comparing.
    for (const pattern of DB_PLUGIN_DEFAULT_EXCLUSIONS) {
      const stripped = pattern.replace(/^plugin-config-data\//, '').replace(/\/$/, '');
      if (this.matchesGlob(name, stripped)) {
        return 'Live database state — filesystem snapshot may be inconsistent.';
      }
    }
    return null;
  }

  private matchesGlob(name: string, pattern: string): boolean {
    if (!pattern.includes('*')) return name === pattern;
    const regex = new RegExp('^' + pattern.replace(/\*/g, '.*') + '$');
    return regex.test(name);
  }

  /**
   * Check if a directory name matches any exclusion pattern.
   * Supports trailing slash and glob patterns (e.g., "charts*").
   */
  private isExcluded(dirName: string, exclusions: string[]): boolean {
    for (const pattern of exclusions) {
      const base = pattern.replace(/\/$/, '');
      if (base.includes('*')) {
        // Simple glob: convert "charts*" to regex
        const regex = new RegExp('^' + base.replace(/\*/g, '.*') + '$');
        if (regex.test(dirName)) return true;
      } else {
        if (dirName === base) return true;
      }
    }
    return false;
  }

  /**
   * Get the total size of a directory in bytes.
   */
  private async getDirectorySize(dirPath: string): Promise<number> {
    let total = 0;
    try {
      const entries = await readdir(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = join(dirPath, entry.name);
        if (entry.isFile()) {
          const s = await stat(fullPath);
          total += s.size;
        } else if (entry.isDirectory()) {
          total += await this.getDirectorySize(fullPath);
        }
      }
    } catch {
      // Permission denied or inaccessible — return 0
    }
    return total;
  }
}

export const backupService = new BackupService();
