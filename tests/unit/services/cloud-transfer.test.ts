import { describe, it, expect } from 'vitest';

import { cloudTransferArgs, cloudTransferProblem } from '../../../src/services/cloud-transfer.js';

describe('cloudTransferArgs', () => {
  it('adds nothing when neither setting is set', () => {
    expect(cloudTransferArgs({})).toEqual([]);
    expect(cloudTransferArgs({ cloudSyncBandwidthLimit: '  ' })).toEqual([]);
  });

  it('passes the limit to rclone and the parallelism to kopia', () => {
    expect(
      cloudTransferArgs({ cloudSyncBandwidthLimit: ' 08:00,512k 20:00,off ', cloudSyncParallel: 4 })
    ).toEqual(['--parallel=4', '--rclone-args=--bwlimit=08:00,512k 20:00,off']);
  });
});

describe('cloudTransferProblem', () => {
  it.each(['', '512k', '1.5M', '10MiB', 'off', '1M:off', '08:00,512k 20:00,off', 'Mon-08:00,1M'])(
    'accepts the bandwidth limit %j',
    (limit) => {
      expect(cloudTransferProblem({ cloudSyncBandwidthLimit: limit })).toBeNull();
    }
  );

  it.each(['fast', '512k --config=/tmp/x', '25:00,1M,2M', '1M;rm'])(
    'rejects the bandwidth limit %j',
    (limit) => {
      expect(cloudTransferProblem({ cloudSyncBandwidthLimit: limit })).toMatch(/--bwlimit/);
    }
  );

  it('accepts a parallelism from 1 to 16 and nothing else', () => {
    expect(cloudTransferProblem({ cloudSyncParallel: 1 })).toBeNull();
    expect(cloudTransferProblem({ cloudSyncParallel: 16 })).toBeNull();
    for (const bad of [0, 17, 2.5, '4' as unknown as number]) {
      expect(cloudTransferProblem({ cloudSyncParallel: bad })).toMatch(/1 to 16/);
    }
  });

  it('ignores updates that do not touch these settings', () => {
    expect(cloudTransferProblem({ backupsEnabled: false })).toBeNull();
  });
});
