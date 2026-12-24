// A copy opened to restore from must not take over the commands meant for the local repository.
import { EventEmitter } from 'events';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const LOCAL = '/data/kopia-config';
const COPY = '/data/kopia-config-cloud-restore';

const mockConfig = vi.hoisted(() => ({
  kopiaBinaryPath: 'kopia',
  rcloneBinaryPath: 'rclone',
  kopiaRepoPath: '/data/kopia-repo',
  kopiaConfigPath: '/data/kopia-config',
  rcloneConfigPath: '/data/rclone.conf',
  signalkDataPath: '',
  dataDir: '',
}));
vi.mock('../../../src/config/index.js', () => ({ config: mockConfig }));

vi.mock('../../../src/services/logger.js', () => {
  const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { logger: { ...logger, child: () => logger } };
});

vi.mock('../../../src/services/settings-service.js', () => ({
  settingsService: {
    get: vi.fn(async () => ({
      cloudSync: {
        provider: 'local',
        syncMode: 'after_backup',
        containerPath: mockConfig.dataDir,
        hostPath: '/media/usb',
      },
      retention: { hourly: 1, daily: 1, weekly: 1, startup: 1 },
    })),
    update: vi.fn(async () => undefined),
    getSetting: vi.fn(async () => false),
    getKopiaPassword: vi.fn(async () => 'local-password'),
  },
}));

vi.mock('../../../src/services/local-fs-service.js', () => ({
  localFsService: { getStatus: vi.fn(async () => ({ connected: true, configured: true })) },
}));

interface Command {
  args: string[];
  config: string | undefined;
  password: string | undefined;
}
const commands: Command[] = [];
let processRunning: (() => void) | null = null;
let commandDelayMs = 0;

const snapshot = (id: string, type = 'manual', hour = 0): object => ({
  id,
  source: { host: 'boat', userName: 'node', path: '/signalk-data' },
  startTime: `2026-12-01T0${hour}:00:00Z`,
  endTime: `2026-12-01T0${hour}:00:01Z`,
  tags: { 'tag:type': type },
});

function kopia(args: string[], env: NodeJS.ProcessEnv): string {
  commands.push({ args, config: env.KOPIA_CONFIG_PATH, password: env.KOPIA_PASSWORD });
  if (args[0] === 'snapshot' && args[1] === 'list') {
    if (args.includes('--tags') && !args.includes('type:hourly')) return '[]';
    return JSON.stringify(
      env.KOPIA_CONFIG_PATH === COPY
        ? [snapshot('in-copy')]
        : [snapshot('in-local', 'hourly', 2), snapshot('expired', 'hourly', 1)]
    );
  }
  if (args[0] === 'snapshot' && args[1] === 'create') return JSON.stringify(snapshot('created'));
  return '{}';
}

vi.mock('child_process', () => ({
  execFile: (
    _bin: string,
    args: string[],
    options: { env: NodeJS.ProcessEnv },
    done: (error: Error | null, result: { stdout: string; stderr: string }) => void
  ) => {
    const stdout = kopia(args, options.env);
    const finish = (): void => {
      done(null, { stdout, stderr: '' });
    };
    if (commandDelayMs > 0) setTimeout(finish, commandDelayMs);
    else queueMicrotask(finish);
  },
  spawn: (_bin: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    kopia(args, options.env);
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    processRunning = () => child.emit('close', 0);
    return child;
  },
}));

const { cloudSyncService } = await import('../../../src/services/cloud-sync-service.js');
const { backupService } = await import('../../../src/services/backup-service.js');
const { restoreService } = await import('../../../src/services/restore-service.js');
const { localFsService } = await import('../../../src/services/local-fs-service.js');

const run = (...name: string[]): Command[] =>
  commands.filter((c) => name.every((part, i) => c.args[i] === part));

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cloud-restore-copy-'));
  mockConfig.signalkDataPath = dir;
  mockConfig.dataDir = dir;
  commands.length = 0;
  processRunning = null;
  vi.mocked(localFsService.getStatus).mockClear();
});

afterEach(async () => {
  await cloudSyncService.resetCloudRestore();
  restoreService.reset();
  await rm(dir, { recursive: true, force: true });
});

describe('while a copy is open', () => {
  it('lists the backups of the copy, with the password given for it', async () => {
    const result = await cloudSyncService.prepareCloudRestore('boat-1234', 'their-password');

    expect(result.phase).toBe('ready');
    expect(result.snapshots.map((s) => s.id)).toEqual(['in-copy']);
    expect(run('repository', 'connect')).toMatchObject([
      { config: COPY, password: 'their-password' },
    ]);
  });

  it('keeps backups, their list and the retention on the local repository', async () => {
    await cloudSyncService.prepareCloudRestore('boat-1234', 'their-password');
    commands.length = 0;

    await backupService.createBackup({ type: 'hourly' });
    const list = await backupService.listBackups();

    expect(list.map((b) => b.id)).toEqual(['in-local', 'expired']);
    expect(run('snapshot', 'create')).toMatchObject([{ config: LOCAL }]);
    expect(run('snapshot', 'delete', 'expired')).toMatchObject([{ config: LOCAL }]);
    expect(run('maintenance', 'run')).toMatchObject([{ config: LOCAL }]);
    expect(commands.filter((c) => c.config !== LOCAL)).toEqual([]);
  });

  it('restores from the copy and puts the safety backup into the local repository', async () => {
    await cloudSyncService.prepareCloudRestore('boat-1234', 'their-password');
    const copy = cloudSyncService.getOpenCopy();
    commands.length = 0;

    const done = restoreService.restore('in-copy', undefined, copy ?? undefined);
    await vi.waitFor(() => {
      expect(processRunning).not.toBeNull();
    });
    await expect(cloudSyncService.prepareCloudRestore('boat-5678')).rejects.toThrow(
      'A restore is already in progress'
    );
    processRunning?.();

    expect(await done).toMatchObject({ success: true });
    expect(run('snapshot', 'create')).toMatchObject([{ config: LOCAL }]);
    expect(run('snapshot', 'restore', 'in-copy')).toMatchObject([
      { config: COPY, password: 'their-password' },
    ]);
  });

  it('does not start next to a local restore that is still looking up its backup', async () => {
    await cloudSyncService.prepareCloudRestore('boat-1234');
    const copy = cloudSyncService.getOpenCopy();

    const local = restoreService.restore('unknown');
    expect(await restoreService.restore('in-copy', undefined, copy ?? undefined)).toMatchObject({
      success: false,
      error: 'A restore operation is already in progress',
    });
    expect(await local).toMatchObject({ success: false, error: 'Backup not found' });
    expect(restoreService.isRestoring()).toBe(false);
  });

  it('is opened only after an earlier disconnect has finished', async () => {
    vi.useFakeTimers();
    try {
      await cloudSyncService.prepareCloudRestore('boat-1234');
      commandDelayMs = 1000;
      const closing = cloudSyncService.resetCloudRestore();
      await vi.advanceTimersByTimeAsync(0);
      commandDelayMs = 0;
      commands.length = 0;
      const opening = cloudSyncService.prepareCloudRestore('boat-5678');
      await vi.advanceTimersByTimeAsync(500);
      expect(run('repository', 'connect')).toEqual([]);

      await vi.advanceTimersByTimeAsync(1000);
      await closing;
      expect((await opening).phase).toBe('ready');
    } finally {
      commandDelayMs = 0;
      vi.useRealTimers();
    }
  });

  it('refuses a backup that is not in the copy', async () => {
    await cloudSyncService.prepareCloudRestore('boat-1234');
    const copy = cloudSyncService.getOpenCopy();

    expect(await restoreService.restore('in-local', undefined, copy ?? undefined)).toMatchObject({
      success: false,
      error: 'Backup not found',
    });
  });

  it('holds the sync back until the copy is closed, because it deletes at the destination', async () => {
    await cloudSyncService.prepareCloudRestore('boat-1234');

    await expect(cloudSyncService.syncToCloud()).rejects.toThrow('open for a restore');
    expect(await cloudSyncService.onBackupComplete()).toEqual({
      result: 'skipped',
      target: 'local',
    });
    expect(run('repository', 'sync-to')).toEqual([]);

    await cloudSyncService.resetCloudRestore();
    await vi.waitFor(() => {
      expect(run('repository', 'sync-to')).toMatchObject([{ config: LOCAL }]);
    });
    processRunning?.();
    await vi.waitFor(async () => {
      expect((await cloudSyncService.getStatus()).syncing).toBe(false);
    });
  });

  it('is not touched by the timer or the restore of an earlier copy', async () => {
    vi.useFakeTimers();
    try {
      await cloudSyncService.prepareCloudRestore('boat-1234');
      const first = cloudSyncService.getOpenCopy();
      await vi.advanceTimersByTimeAsync(29 * 60 * 1000);

      commandDelayMs = 2 * 60 * 1000;
      const second = cloudSyncService.prepareCloudRestore('boat-5678');
      expect(cloudSyncService.getOpenCopy()).toBeNull();
      if (first) await cloudSyncService.closeCopy(first);
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);

      expect((await second).phase).toBe('ready');
      expect(cloudSyncService.getOpenCopy()).not.toBeNull();
      expect(run('repository', 'disconnect')).toHaveLength(2);
    } finally {
      commandDelayMs = 0;
      vi.useRealTimers();
    }
  });

  it('runs the held sync when the destination turns out to be unreachable', async () => {
    let fail = (_error: Error): void => undefined;
    vi.mocked(localFsService.getStatus).mockImplementationOnce(
      () => new Promise((_resolve, reject) => (fail = reject))
    );
    const opening = cloudSyncService.prepareCloudRestore('boat-1234');
    await vi.waitFor(() => {
      expect(localFsService.getStatus).toHaveBeenCalled();
    });
    expect(await cloudSyncService.onBackupComplete()).toMatchObject({ result: 'skipped' });

    fail(new Error('drive unplugged'));
    await expect(opening).rejects.toThrow('drive unplugged');

    expect(cloudSyncService.isCopyInUse()).toBe(false);
    await vi.waitFor(() => {
      expect(run('repository', 'sync-to')).toHaveLength(1);
    });
    processRunning?.();
    await vi.waitFor(async () => {
      expect((await cloudSyncService.getStatus()).syncing).toBe(false);
    });
  });

  it('closes the copy when nothing is restored from it', async () => {
    vi.useFakeTimers();
    try {
      await cloudSyncService.prepareCloudRestore('boat-1234');
      expect(cloudSyncService.getOpenCopy()).not.toBeNull();

      await vi.advanceTimersByTimeAsync(31 * 60 * 1000);

      expect(cloudSyncService.getOpenCopy()).toBeNull();
      expect(cloudSyncService.getCloudRestoreProgress().phase).toBe('idle');
    } finally {
      vi.useRealTimers();
    }
  });
});
