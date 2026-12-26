import { logger } from './logger.js';

// Full maintenance deletes pack blobs that a running sync-to may already have listed (BLOB not found), so the two never overlap: maintenance asked for during a sync runs once the sync ends, and a sync waits for a maintenance already running.

type MaintenanceRun = () => Promise<void>;

let syncing = false;
let pending: MaintenanceRun | null = null;
let running: Promise<void> | null = null;

function track(run: MaintenanceRun): Promise<void> {
  const current = (running ?? Promise.resolve()).catch(() => undefined).then(run);
  running = current;
  void current
    .finally(() => {
      if (running === current) running = null;
    })
    .catch(() => undefined);
  return current;
}

export async function runMaintenance(run: MaintenanceRun): Promise<'ran' | 'held'> {
  if (syncing) {
    // Several requests during one sync need one run afterwards, not one each.
    pending = run;
    logger.info('Kopia maintenance held until the cloud sync ends');
    return 'held';
  }
  await track(run);
  return 'ran';
}

export async function syncStarting(): Promise<void> {
  syncing = true;
  if (running) {
    logger.info('Cloud sync waits for kopia maintenance to finish');
    await running.catch(() => undefined);
  }
}

export function syncEnded(): void {
  syncing = false;
  const run = pending;
  pending = null;
  if (run) {
    track(run).catch((error: unknown) => {
      logger.warn({ error }, 'Kopia maintenance held for a cloud sync failed');
    });
  }
}
