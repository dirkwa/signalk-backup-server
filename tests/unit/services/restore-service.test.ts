import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { chmod, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

vi.mock('../../../src/services/logger.js', () => {
  const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { logger: { ...logger, child: () => logger } };
});

const mockConfig = { signalkDataPath: '', dataDir: '', rcloneConfigPath: '' };
vi.mock('../../../src/config/index.js', () => ({ config: mockConfig }));

const backup = (id: string) => ({ id, path: `kopia://${id}`, type: 'manual' });
vi.mock('../../../src/services/backup-service.js', () => ({
  backupService: {
    getBackup: vi.fn(async (id: string) => backup(id)),
    createBackup: vi.fn(async () => ({ success: true, backup: backup('safety') })),
    restoreCaFiles: vi.fn(),
  },
}));

const restoreSnapshotWithProgress = vi.fn();
const restoreSnapshot = vi.fn();
vi.mock('../../../src/services/kopia-client.js', () => ({
  kopiaClient: { restoreSnapshotWithProgress, restoreSnapshot },
}));

const { restoreService } = await import('../../../src/services/restore-service.js');

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'restore-service-'));
  mockConfig.signalkDataPath = dir;
  mockConfig.dataDir = dir;
  mockConfig.rcloneConfigPath = join(dir, 'rclone.conf');
  restoreSnapshotWithProgress.mockReset();
  restoreSnapshot.mockReset();
});

afterEach(async () => {
  restoreService.reset();
  await rm(dir, { recursive: true, force: true });
});

describe('restore keeps the current destination credentials', () => {
  const oldBackupWritesItsOwn = async (): Promise<void> => {
    await writeFile(mockConfig.rcloneConfigPath, '[old]');
    await chmod(mockConfig.rcloneConfigPath, 0o644);
    await utimes(mockConfig.rcloneConfigPath, new Date('2026-01-01'), new Date('2026-01-01'));
  };

  it('puts rclone.conf back when the backup holds an older one', async () => {
    await writeFile(mockConfig.rcloneConfigPath, '[current]');
    restoreSnapshotWithProgress.mockImplementation(oldBackupWritesItsOwn);

    expect(await restoreService.restore('b1')).toMatchObject({ success: true });

    expect(await readFile(mockConfig.rcloneConfigPath, 'utf-8')).toBe('[current]');
    expect((await stat(mockConfig.rcloneConfigPath)).mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).not.toContain('rclone.conf.tmp');
  });

  it('puts it back when the restore fails halfway', async () => {
    await writeFile(mockConfig.rcloneConfigPath, '[current]');
    restoreSnapshotWithProgress.mockImplementation(async () => {
      await oldBackupWritesItsOwn();
      throw new Error('disk full');
    });

    expect(await restoreService.restore('b1')).toMatchObject({
      success: false,
      error: 'disk full',
    });

    expect(await readFile(mockConfig.rcloneConfigPath, 'utf-8')).toBe('[current]');
    expect(restoreSnapshot).toHaveBeenCalledWith('safety', dir);
  });

  it('keeps a destination that was connected during the restore', async () => {
    await writeFile(mockConfig.rcloneConfigPath, '[current]');
    restoreSnapshotWithProgress.mockImplementation(async () => {
      await oldBackupWritesItsOwn();
      await writeFile(mockConfig.rcloneConfigPath, '[new]');
    });

    await restoreService.restore('b1');

    expect(await readFile(mockConfig.rcloneConfigPath, 'utf-8')).toBe('[new]');
  });

  it('leaves the one from the backup when nothing is connected', async () => {
    restoreSnapshotWithProgress.mockImplementation(oldBackupWritesItsOwn);

    await restoreService.restore('b1');

    expect(await readFile(mockConfig.rcloneConfigPath, 'utf-8')).toBe('[old]');
  });
});
