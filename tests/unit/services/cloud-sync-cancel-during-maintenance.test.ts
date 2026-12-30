import { afterEach, describe, expect, it, vi } from 'vitest';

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
}));

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execFile: vi.fn((...args: unknown[]) => {
    const cb = args[args.length - 1];
    if (typeof cb === 'function') queueMicrotask(() => cb(null, '', ''));
  }),
  spawn: vi.fn(() => {
    throw new Error('kopia must not start');
  }),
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
    get: vi.fn(async () => ({ cloudSync: { ...settingsState.cloudSync } })),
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

import { spawn } from 'child_process';
import { cloudSyncService } from '../../../src/services/cloud-sync-service.js';
import { runMaintenance } from '../../../src/services/maintenance-gate.js';

describe('cancelling a cloud sync that waits for maintenance', () => {
  let finishMaintenance: () => void = () => undefined;

  afterEach(() => {
    finishMaintenance();
  });

  it('is accepted and stops the sync before kopia starts', async () => {
    const maintenance = runMaintenance(
      () =>
        new Promise<void>((resolve) => {
          finishMaintenance = resolve;
        })
    );
    const result = cloudSyncService.syncToCloud().then(
      () => 'ok',
      (error: unknown) => error
    );
    await vi.waitFor(() => expect(cloudSyncService.cancelSync()).toBe(true));

    finishMaintenance();
    await maintenance;

    expect(await result).toEqual(new Error('Sync cancelled by user'));
    expect(spawn).not.toHaveBeenCalled();
    expect(settingsState.cloudSync.lastSyncError).toBe('Sync cancelled by user');
    expect(cloudSyncService.cancelSync()).toBe(false);
  });
});
