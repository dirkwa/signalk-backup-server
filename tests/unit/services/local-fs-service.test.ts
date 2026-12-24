import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/services/logger.js', () => {
  const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { logger: { ...logger, child: () => logger } };
});

vi.mock('../../../src/services/settings-service.js', () => ({
  settingsService: { get: vi.fn(async () => ({})) },
}));

const ROOT_FS = 1;
type Dir = { dev: number; writable?: boolean };
let dirs: Record<string, Dir> = {};

const missing = (): never => {
  throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
};

// Mount points cannot be created in a unit test, so the device numbers come from this table.
vi.mock('fs/promises', () => ({
  readdir: vi.fn(async (dir: string) => {
    if (!dirs[dir]) missing();
    return Object.keys(dirs)
      .filter((p) => p.slice(0, p.lastIndexOf('/')) === dir)
      .map((p) => ({
        name: p.slice(p.lastIndexOf('/') + 1),
        isDirectory: () => true,
        isSymbolicLink: () => false,
      }));
  }),
  stat: vi.fn(async (p: string) =>
    dirs[p] ? { dev: dirs[p].dev, isDirectory: () => true } : missing()
  ),
  statfs: vi.fn(async () => ({ bavail: 10, bsize: 1024, blocks: 100 })),
  access: vi.fn(async (p: string) => {
    if (dirs[p]?.writable === false) throw Object.assign(new Error('denied'), { code: 'EACCES' });
  }),
  realpath: vi.fn(async (p: string) => p),
}));

const { localFsService } = await import('../../../src/services/local-fs-service.js');

const hostPaths = async (): Promise<string[]> =>
  (await localFsService.discover()).map((c) => c.hostPath);

describe('discover', () => {
  beforeEach(() => {
    dirs = { '/host-media': { dev: ROOT_FS }, '/host-mnt': { dev: ROOT_FS } };
  });

  it('offers a drive mounted at /media/<user>/<drive>', async () => {
    dirs['/host-media/boat'] = { dev: ROOT_FS, writable: false };
    dirs['/host-media/boat/BACKUP'] = { dev: 7 };

    expect(await localFsService.discover()).toEqual([
      {
        containerPath: '/host-media/boat/BACKUP',
        hostPath: '/media/boat/BACKUP',
        freeBytes: 10 * 1024,
        totalBytes: 100 * 1024,
        writable: true,
      },
    ]);
  });

  it('offers every drive of a user, and not the plain directories next to them', async () => {
    dirs['/host-media/boat'] = { dev: ROOT_FS, writable: false };
    dirs['/host-media/boat/BACKUP'] = { dev: 7 };
    dirs['/host-media/boat/CHARTS'] = { dev: 8 };
    dirs['/host-media/boat/left-over'] = { dev: ROOT_FS };

    expect(await hostPaths()).toEqual(['/media/boat/BACKUP', '/media/boat/CHARTS']);
  });

  it('keeps a drive mounted directly below /media or /mnt, without looking into it', async () => {
    dirs['/host-media/usb'] = { dev: 7 };
    dirs['/host-media/usb/nested'] = { dev: 9 };
    dirs['/host-mnt/nas'] = { dev: 8 };

    expect(await hostPaths()).toEqual(['/media/usb', '/mnt/nas']);
  });

  it('keeps a plain directory that has no drives below it', async () => {
    dirs['/host-mnt/backups'] = { dev: ROOT_FS };
    dirs['/host-mnt/backups/old'] = { dev: ROOT_FS };

    expect(await hostPaths()).toEqual(['/mnt/backups']);
  });
});
