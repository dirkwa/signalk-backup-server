import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/services/logger.js', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../../src/services/settings-service.js', () => ({
  settingsService: {
    get: vi.fn(async () => ({ retention: { hourly: 1, daily: 7, weekly: 4, startup: 3 } })),
  },
}));

vi.mock('../../../src/services/kopia-client.js', () => ({
  kopiaClient: {
    listSnapshots: vi.fn(async (options: { tags?: Record<string, string> }) =>
      options.tags?.['type'] === 'hourly'
        ? ['a', 'b'].map((id, i) => ({
            id,
            startTime: new Date(Date.UTC(2026, 8, 24, i)).toISOString(),
            tags: { 'tag:type': 'hourly' },
          }))
        : []
    ),
    deleteSnapshot: vi.fn(async () => undefined),
    maintenanceRun: vi.fn(async () => undefined),
  },
}));

import { backupService } from '../../../src/services/backup-service.js';
import { kopiaClient } from '../../../src/services/kopia-client.js';
import { syncEnded, syncStarting } from '../../../src/services/maintenance-gate.js';

// A retention pass during a long sync used to run full maintenance under it.
describe('retention while a cloud sync runs', () => {
  beforeEach(() => {
    vi.mocked(kopiaClient.maintenanceRun).mockClear();
    vi.spyOn(backupService, 'initialize').mockResolvedValue();
  });

  it('deletes the expired snapshots but holds maintenance until the sync ends', async () => {
    await syncStarting();

    await expect(backupService.enforceRetention()).resolves.toMatchObject({ deletedCount: 1 });
    expect(kopiaClient.maintenanceRun).not.toHaveBeenCalled();

    syncEnded();
    await vi.waitFor(() => expect(kopiaClient.maintenanceRun).toHaveBeenCalledTimes(1));
  });
});
