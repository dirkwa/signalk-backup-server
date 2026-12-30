import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import { createServer, type Server } from 'http';
import { AddressInfo } from 'net';

vi.mock('../../../src/services/logger.js', () => {
  const fakeLogger = {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fakeLogger,
  };
  return { logger: fakeLogger };
});
vi.mock('../../../src/services/settings-service.js', () => ({
  settingsService: { update: vi.fn(async () => ({})) },
}));

const { settingsRouter } = await import('../../../src/api/settings-routes.js');
const { settingsService } = await import('../../../src/services/settings-service.js');

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/settings', settingsRouter);
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/settings`;
});

afterAll(() => {
  return new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

beforeEach(() => {
  vi.clearAllMocks();
});

async function put(body: unknown): Promise<{ status: number; code?: string }> {
  const res = await fetch(base, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { error?: { code?: string } };
  return { status: res.status, code: json.error?.code };
}

describe('saving cloud transfer settings', () => {
  it('stores a bandwidth limit and a parallelism', async () => {
    const body = { cloudSyncBandwidthLimit: '08:00,512k 20:00,off', cloudSyncParallel: 4 };
    expect((await put(body)).status).toBe(200);
    expect(settingsService.update).toHaveBeenCalledWith(body);
  });

  it('stores a rate written as rclone takes it without a leading zero', async () => {
    expect((await put({ cloudSyncBandwidthLimit: '.5M' })).status).toBe(200);
    expect(settingsService.update).toHaveBeenCalledWith({ cloudSyncBandwidthLimit: '.5M' });
  });

  it('rejects a value rclone or kopia would not take, and stores nothing', async () => {
    expect(await put({ cloudSyncBandwidthLimit: '1M --config=/tmp/x' })).toEqual({
      status: 400,
      code: 'INVALID_SETTINGS',
    });
    expect(await put({ cloudSyncParallel: 0 })).toEqual({ status: 400, code: 'INVALID_SETTINGS' });
    expect(settingsService.update).not.toHaveBeenCalled();
  });
});
