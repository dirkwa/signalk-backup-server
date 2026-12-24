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
      cloudSync: { provider: 'local', containerPath: '/host-media/usb', hostPath: '/media/usb' },
    })),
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
let restoreRunning: (() => void) | null = null;

const snapshot = (id: string): object => ({
  id,
  source: { host: 'boat', userName: 'node', path: '/signalk-data' },
  startTime: '2026-12-01T00:00:00Z',
  endTime: '2026-12-01T00:00:01Z',
  tags: { 'tag:type': 'manual' },
});

function kopia(args: string[], env: NodeJS.ProcessEnv): string {
  commands.push({ args, config: env.KOPIA_CONFIG_PATH, password: env.KOPIA_PASSWORD });
  if (args[0] === 'snapshot' && args[1] === 'list') {
    return JSON.stringify([snapshot(env.KOPIA_CONFIG_PATH === COPY ? 'in-copy' : 'in-local')]);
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
    queueMicrotask(() => {
      done(null, { stdout, stderr: '' });
    });
  },
  spawn: (_bin: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    kopia(args, options.env);
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    restoreRunning = () => child.emit('close', 0);
    return child;
  },
}));

const { cloudSyncService } = await import('../../../src/services/cloud-sync-service.js');
const { backupService } = await import('../../../src/services/backup-service.js');
const { restoreService } = await import('../../../src/services/restore-service.js');

const run = (...name: string[]): Command[] =>
  commands.filter((c) => name.every((part, i) => c.args[i] === part));

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cloud-restore-copy-'));
  mockConfig.signalkDataPath = dir;
  mockConfig.dataDir = dir;
  commands.length = 0;
  restoreRunning = null;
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

    expect(list.map((b) => b.id)).toEqual(['in-local']);
    expect(run('snapshot', 'create')).toMatchObject([{ config: LOCAL }]);
    expect(commands.filter((c) => c.config !== LOCAL)).toEqual([]);
  });

  it('restores from the copy and puts the safety backup into the local repository', async () => {
    await cloudSyncService.prepareCloudRestore('boat-1234', 'their-password');
    const copy = cloudSyncService.getOpenCopy();
    commands.length = 0;

    const done = restoreService.restore('in-copy', undefined, copy ?? undefined);
    await vi.waitFor(() => {
      expect(restoreRunning).not.toBeNull();
    });
    await expect(cloudSyncService.prepareCloudRestore('boat-5678')).rejects.toThrow(
      'A restore is already in progress'
    );
    restoreRunning?.();

    expect(await done).toMatchObject({ success: true });
    expect(run('snapshot', 'create')).toMatchObject([{ config: LOCAL }]);
    expect(run('snapshot', 'restore', 'in-copy')).toMatchObject([
      { config: COPY, password: 'their-password' },
    ]);
  });

  it('refuses a backup that is not in the copy', async () => {
    await cloudSyncService.prepareCloudRestore('boat-1234');
    const copy = cloudSyncService.getOpenCopy();

    expect(await restoreService.restore('in-local', undefined, copy ?? undefined)).toMatchObject({
      success: false,
      error: 'Backup not found',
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
