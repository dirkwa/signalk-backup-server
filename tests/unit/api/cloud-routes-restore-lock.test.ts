import type { AddressInfo } from 'net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/services/logger.js', () => {
  const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { logger: { ...logger, child: () => logger } };
});
vi.mock('../../../src/config/index.js', () => ({ config: {} }));
vi.mock('../../../src/services/cloud-sync-service.js', () => ({ cloudSyncService: {} }));
vi.mock('../../../src/services/restore-service.js', () => ({ restoreService: {} }));
vi.mock('../../../src/services/settings-service.js', () => ({
  settingsService: { get: vi.fn(async () => ({})), update: vi.fn() },
}));
vi.mock('../../../src/services/smb-auth-service.js', () => ({
  smbAuthService: { connect: vi.fn(), disconnect: vi.fn() },
}));
vi.mock('../../../src/services/gdrive-auth-service.js', () => ({
  gdriveAuthService: {
    startAuthorize: vi.fn(async () => ({ authUrl: 'https://example.com' })),
    disconnect: vi.fn(),
  },
}));

const { cloudRouter } = await import('../../../src/api/cloud-routes.js');
const { registerRestoreActiveProbe } = await import('../../../src/services/restore-lock.js');

let restoring = false;
registerRestoreActiveProbe(() => restoring);

async function post(path: string): Promise<number> {
  const server = express().use(express.json()).use(cloudRouter).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: 'nas', share: 'backups', user: '', password: '' }),
    });
    return res.status;
  } finally {
    server.close();
  }
}

afterEach(() => {
  restoring = false;
});

describe.each(['/gdrive/connect', '/gdrive/disconnect', '/smb/connect', '/smb/disconnect'])(
  'POST %s',
  (path) => {
    it('is refused while a restore is running, and works otherwise', async () => {
      restoring = true;
      expect(await post(path)).toBe(409);

      restoring = false;
      expect(await post(path)).toBe(200);
    });
  }
);
