import { describe, it, expect, vi, beforeEach } from 'vitest';

type Gate = typeof import('../../../src/services/maintenance-gate.js');

// Full maintenance can delete pack blobs a running sync-to listed before, which fails the sync with BLOB not found.
describe('maintenance and cloud sync never overlap', () => {
  let gate: Gate;

  beforeEach(async () => {
    vi.resetModules();
    gate = await import('../../../src/services/maintenance-gate.js');
  });

  it('runs maintenance at once when no sync is running', async () => {
    const run = vi.fn().mockResolvedValue(undefined);

    await expect(gate.runMaintenance(run)).resolves.toBe('ran');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('holds maintenance asked for during a sync and runs it once when the sync ends', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    await gate.syncStarting();

    await expect(gate.runMaintenance(run)).resolves.toBe('held');
    await expect(gate.runMaintenance(run)).resolves.toBe('held');
    expect(run).not.toHaveBeenCalled();

    gate.syncEnded();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  });

  it('makes a sync wait for a maintenance that is already running', async () => {
    let finish!: () => void;
    const run = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const maintenance = gate.runMaintenance(run);

    let started = false;
    const sync = gate.syncStarting().then(() => (started = true));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toBe(false);

    finish();
    await maintenance;
    await sync;
    expect(started).toBe(true);
  });

  it('lets the sync go ahead when the maintenance it waited for fails', async () => {
    const maintenance = gate.runMaintenance(() => Promise.reject(new Error('kopia failed')));

    await expect(gate.syncStarting()).resolves.toBeUndefined();
    await expect(maintenance).rejects.toThrow('kopia failed');
  });

  it('does not hold maintenance after a sync has ended', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    await gate.syncStarting();
    gate.syncEnded();

    await expect(gate.runMaintenance(run)).resolves.toBe('ran');
  });
});
