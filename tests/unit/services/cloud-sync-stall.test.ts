import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settingsState = vi.hoisted(() => ({
  cloudSync: {
    provider: 'smb' as const,
    syncMode: 'manual' as const,
    syncFrequency: 'daily' as const,
    lastSync: null as string | null,
    lastSyncError: null as string | null,
    host: 'nas.local',
    share: 'backups',
    user: 'signalk',
  },
  transfer: {} as { cloudSyncBandwidthLimit?: string },
}));

interface FakeChild extends EventEmitter {
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
}

const children = vi.hoisted(() => ({ list: [] as unknown[], ignoreSigterm: false }));

vi.mock('child_process', async (importOriginal) => {
  const { EventEmitter: Emitter } = await import('events');
  return {
    ...(await importOriginal<typeof import('child_process')>()),
    // No real rclone: a successful sync also copies install-info.json.
    execFile: vi.fn((...args: unknown[]) => {
      const cb = args[args.length - 1];
      if (typeof cb === 'function') queueMicrotask(() => cb(null, '', ''));
    }),
    spawn: vi.fn(() => {
      const child = new Emitter() as FakeChild;
      child.stderr = new Emitter();
      child.kill = vi.fn((signal: string) => {
        if (signal === 'SIGTERM' && children.ignoreSigterm) return true;
        queueMicrotask(() => child.emit('close', null, signal));
        return true;
      });
      children.list.push(child);
      return child;
    }),
  };
});

vi.mock('fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('fs/promises')>()),
  writeFile: vi.fn(async () => undefined),
}));

vi.mock('../../../src/services/logger.js', () => {
  const logger = {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  };
  return { logger };
});

vi.mock('../../../src/services/settings-service.js', () => ({
  settingsService: {
    get: vi.fn(async () => ({
      cloudSync: { ...settingsState.cloudSync },
      ...settingsState.transfer,
    })),
    update: vi.fn(async (u: { cloudSync: typeof settingsState.cloudSync }) => {
      settingsState.cloudSync = { ...u.cloudSync };
    }),
    getKopiaPassword: vi.fn(async () => 'secret'),
  },
}));

vi.mock('../../../src/services/smb-auth-service.js', () => ({
  RCLONE_SMB_REMOTE_NAME: 'smb',
  smbAuthService: {
    getStatus: vi.fn(async () => ({ connected: true, configured: true })),
  },
}));

vi.mock('../../../src/services/install-identity-service.js', () => ({
  installIdentityService: {
    getFolderId: vi.fn(async () => 'install-1'),
    getInstallInfo: vi.fn(async () => ({})),
  },
}));

import { execFile } from 'child_process';
import { writeFile } from 'fs/promises';
import { config } from '../../../src/config/index.js';
import {
  cloudSyncService,
  kopiaSyncProgressKey,
  SYNC_STALL_CHECK_MS,
  SYNC_STALL_DELETE_ALLOWANCE_MS,
  SYNC_STALL_KILL_GRACE_MS,
  SyncStallWatchdog,
} from '../../../src/services/cloud-sync-service.js';

const MINUTE = 60_000;

describe('kopiaSyncProgressKey', () => {
  it('keys the listing and copy lines on their counts, not on speed or ETA', () => {
    expect(kopiaSyncProgressKey('  Found 120 BLOBs in the destination repository (2.1 GB)')).toBe(
      'dest:120:2.1 GB'
    );
    expect(
      kopiaSyncProgressKey('  Found 300 BLOBs (5 GB) in the source repository, 12 (240 MB) to copy')
    ).toBe('source:300:5 GB');
    const a = kopiaSyncProgressKey(
      '\r  Copied 3 blobs (60 MB), Speed: 1 MB/s, ETA: 3m (2026-12-17 10:00:00 UTC)'
    );
    const b = kopiaSyncProgressKey(
      '\r  Copied 3 blobs (60 MB), Speed: 0.9 MB/s, ETA: 4m (2026-12-17 10:01:00 UTC)'
    );
    expect(a).toBe('copied:3:60 MB');
    expect(b).toBe(a);
  });

  it('counts the phase lines as progress', () => {
    expect(kopiaSyncProgressKey('Looking for BLOBs to synchronize...')).not.toBeNull();
    expect(
      kopiaSyncProgressKey('  Found 4 BLOBs to delete (80 MB), 296 in sync (4.8 GB)')
    ).not.toBeNull();
    expect(kopiaSyncProgressKey('Copying...')).not.toBeNull();
  });

  it('ignores lines that say nothing about progress', () => {
    expect(kopiaSyncProgressKey('Synchronizing repositories:')).toBeNull();
    expect(kopiaSyncProgressKey('  Destination: rclone:smb:backups/install-1')).toBeNull();
  });
});

describe('SyncStallWatchdog', () => {
  it('reports a stall once the limit passes with no new counts', () => {
    let now = 0;
    const watchdog = new SyncStallWatchdog(30 * MINUTE, () => now);
    watchdog.record('  Copied 1 blobs (20 MB), Speed: 1 MB/s, ETA: 1m');
    now = 20 * MINUTE;
    watchdog.record('  Copied 1 blobs (20 MB), Speed: 0 B/s, ETA: unknown');
    expect(watchdog.stalled()).toBe(false);
    now = 30 * MINUTE;
    expect(watchdog.stalled()).toBe(true);
  });

  it('restarts the clock when the counts move', () => {
    let now = 0;
    const watchdog = new SyncStallWatchdog(30 * MINUTE, () => now);
    now = 25 * MINUTE;
    watchdog.record('  Copied 1 blobs (20 MB), Speed: 1 MB/s, ETA: 1m');
    now = 50 * MINUTE;
    expect(watchdog.stalled()).toBe(false);
  });

  it('waits longer when kopia has blobs to delete, which it does silently', () => {
    let now = 0;
    const watchdog = new SyncStallWatchdog(30 * MINUTE, () => now);
    watchdog.record('  Found 600 BLOBs to delete (1.2 GB), 296 in sync (4.8 GB)');
    watchdog.record('Copying...');
    const limit = 30 * MINUTE + 600 * SYNC_STALL_DELETE_ALLOWANCE_MS;
    now = limit - 1;
    expect(watchdog.stalled()).toBe(false);
    now = limit;
    expect(watchdog.stalled()).toBe(true);
  });

  it('never reports a stall with a limit of 0', () => {
    let now = 0;
    const watchdog = new SyncStallWatchdog(0, () => now);
    now = 7 * 24 * 60 * MINUTE;
    expect(watchdog.stalled()).toBe(false);
  });
});

describe('a cloud sync that stops making progress', () => {
  const originalStall = config.cloudSyncStallMinutes;

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 17, 12) });
    children.list.length = 0;
    children.ignoreSigterm = false;
    settingsState.cloudSync.lastSyncError = null;
    settingsState.transfer = {};
    config.cloudSyncStallMinutes = 60;
  });

  afterEach(() => {
    vi.useRealTimers();
    config.cloudSyncStallMinutes = originalStall;
  });

  async function startSync(): Promise<{ child: FakeChild; result: Promise<unknown> }> {
    const result = cloudSyncService.syncToCloud().then(
      () => 'ok',
      (error: unknown) => error
    );
    await vi.waitFor(() => expect(children.list).toHaveLength(1));
    return { child: children.list[0] as FakeChild, result };
  }

  it('is stopped, records why, and lets the next sync start', async () => {
    const { child, result } = await startSync();
    child.stderr.emit('data', Buffer.from('\r  Copied 3 blobs (60 MB), Speed: 1 MB/s, ETA: 3m'));

    await vi.advanceTimersByTimeAsync(59 * MINUTE);
    expect(child.kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(MINUTE + SYNC_STALL_CHECK_MS);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');

    const error = await result;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Sync stalled: no progress for 60 min');
    expect(settingsState.cloudSync.lastSyncError).toBe('Sync stalled: no progress for 60 min');
    expect((await cloudSyncService.getStatus()).syncing).toBe(false);
  });

  it('keeps running while the counts move', async () => {
    const { child, result } = await startSync();
    for (let blobs = 1; blobs <= 6; blobs++) {
      await vi.advanceTimersByTimeAsync(50 * MINUTE);
      child.stderr.emit(
        'data',
        Buffer.from(`\r  Copied ${String(blobs)} blobs (${String(blobs * 20)} MB)`)
      );
    }
    expect(child.kill).not.toHaveBeenCalled();

    child.emit('close', 0, null);
    await expect(result).resolves.toBe('ok');
    // The install-info copy went to the mocks, not to a real rclone remote.
    expect(vi.mocked(writeFile)).toHaveBeenCalled();
    expect(vi.mocked(execFile)).toHaveBeenCalledWith(
      config.rcloneBinaryPath,
      expect.arrayContaining(['copyto']),
      expect.anything(),
      expect.any(Function)
    );
  });

  it('waits longer at a bandwidth limit too low to copy a blob within the limit', async () => {
    settingsState.transfer = { cloudSyncBandwidthLimit: '1k' };
    const { child } = await startSync();

    await vi.advanceTimersByTimeAsync(5 * 60 * MINUTE);
    expect(child.kill).not.toHaveBeenCalled();

    child.emit('close', 0, null);
  });

  it('is killed if it ignores SIGTERM', async () => {
    children.ignoreSigterm = true;
    const { child, result } = await startSync();

    await vi.advanceTimersByTimeAsync(60 * MINUTE + SYNC_STALL_CHECK_MS);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');

    await vi.advanceTimersByTimeAsync(SYNC_STALL_KILL_GRACE_MS);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(((await result) as Error).message).toBe('Sync stalled: no progress for 60 min');
  });

  it('is never stopped with the watchdog off', async () => {
    config.cloudSyncStallMinutes = 0;
    const { child, result } = await startSync();

    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    expect(child.kill).not.toHaveBeenCalled();

    child.emit('close', 0, null);
    await expect(result).resolves.toBe('ok');
  });
});
