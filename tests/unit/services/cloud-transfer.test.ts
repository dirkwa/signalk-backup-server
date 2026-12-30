import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';

import {
  cloudTransferArgs,
  cloudTransferProblem,
  KOPIA_MAX_PACK_BYTES,
  slowestRate,
  slowestUploadRate,
  syncStallLimitMs,
} from '../../../src/services/cloud-transfer.js';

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

  it('passes a limit as written', () => {
    expect(cloudTransferArgs({ cloudSyncBandwidthLimit: '.5M' })).toEqual([
      '--rclone-args=--bwlimit=.5M',
    ]);
  });

  it("extends rclone's request deadlines when the blobs in flight need longer than an hour", () => {
    expect(cloudTransferArgs({ cloudSyncBandwidthLimit: '1k' })).toEqual([
      '--rclone-args=--bwlimit=1k',
      '--rclone-args=--server-read-timeout=40960s',
      '--rclone-args=--server-write-timeout=40960s',
    ]);
    expect(cloudTransferArgs({ cloudSyncBandwidthLimit: '1M:1k' })).toContain(
      '--rclone-args=--server-write-timeout=40960s'
    );
    expect(
      cloudTransferArgs({ cloudSyncBandwidthLimit: '08:00,64k 20:00,off', cloudSyncParallel: 16 })
    ).toContain('--rclone-args=--server-read-timeout=10240s');
    expect(cloudTransferArgs({ cloudSyncBandwidthLimit: '1M', cloudSyncParallel: 16 })).toEqual([
      '--parallel=16',
      '--rclone-args=--bwlimit=1M',
    ]);
    expect(cloudTransferArgs({ cloudSyncBandwidthLimit: '0.5b' })).toEqual([
      '--rclone-args=--bwlimit=0.5b',
    ]);
  });
});

describe('cloudTransferProblem', () => {
  it.each([
    '',
    '512k',
    '1.5M',
    '10MiB',
    '2Gi',
    '100',
    '4096b',
    'off',
    'OFF',
    '1M:off',
    '08:00,512k 20:00,off',
    '08:00,512k;20:00,off',
    'Mon-08:00,1M',
    'saturday-23:59,1M:2M',
    '.5M',
    '5.',
    '+5k',
    '-0',
    '1e3',
    '1.e3k',
    '2e',
    '1KI',
    '1Kib',
    '0x1p10b',
    '0x_1.8p1k',
    '1e-400',
    '1_000',
    '0x0p1024b',
  ])('accepts the bandwidth limit %j', (limit) => {
    expect(cloudTransferProblem({ cloudSyncBandwidthLimit: limit })).toBeNull();
  });

  it.each([
    'fast',
    '512k --config=/tmp/x',
    '25:00,1M,2M',
    '1M;rm',
    '25:00,1M',
    '8:00,1M',
    '08:60,1M',
    '1M 2M',
    '08:00,1M 2M',
    'Mo-08:00,1M',
    '9000000000E',
    '1MB',
    '1KIB',
    '1M:2M:3M',
    '.',
    'k',
    'i',
    '-1',
    '-0.5k',
    '1e400',
    'Infk',
    'NaN',
    '0x10',
    '0x1_p0',
    '0x_.8p1',
    '8e',
  ])('rejects the bandwidth limit %j', (limit) => {
    expect(cloudTransferProblem({ cloudSyncBandwidthLimit: limit })).toMatch(/--bwlimit/);
  });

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

describe('slowestUploadRate', () => {
  it('reads rclone sizes in bytes per second, KiB when no unit is given', () => {
    expect(slowestUploadRate('100')).toBe(100 * 1024);
    expect(slowestUploadRate('4096b')).toBe(4096);
    expect(slowestUploadRate('1.5M')).toBe(1.5 * 1024 * 1024);
    expect(slowestUploadRate('10MiB:1k')).toBe(10 * 1024 * 1024);
  });

  it('takes the slowest upload rate of a timetable and ignores times without a limit', () => {
    expect(slowestUploadRate('08:00,512k 12:00,1M 20:00,off')).toBe(512 * 1024);
    expect(slowestUploadRate('08:00,off 20:00,0')).toBeNull();
    expect(slowestUploadRate('off')).toBeNull();
  });

  it('counts whole bytes as rclone does, so a rate under one byte sets no limit', () => {
    expect(slowestUploadRate('1.9b')).toBe(1);
    expect(slowestUploadRate('0.5b')).toBeNull();
    expect(slowestUploadRate('08:00,0.5b 20:00,1k')).toBe(1024);
  });

  it("reads amounts as Go's ParseInt and ParseFloat do", () => {
    expect(slowestUploadRate('.5M')).toBe(slowestUploadRate('0.5M'));
    expect(slowestUploadRate('.5M')).toBe(512 * 1024);
    expect(slowestUploadRate('1e3')).toBe(1000 * 1024);
    expect(slowestUploadRate('+5k')).toBe(5 * 1024);
    expect(slowestUploadRate('2e')).toBe(2 * 1024 ** 6);
    expect(slowestUploadRate('0x1p10b')).toBe(1024);
    expect(slowestUploadRate('0x_1.8p1k')).toBe(3 * 1024);
    expect(slowestUploadRate('-0')).toBeNull();
    expect(slowestUploadRate('1e-400')).toBeNull();
  });

  it('takes the largest rate rclone takes and refuses the next', () => {
    expect(slowestUploadRate('9223372036854775807b')).toBe(Number(2n ** 63n - 1n));
    expect(slowestUploadRate('9223372036854775808b')).toBeUndefined();
    expect(slowestUploadRate('8191Pi')).toBe(8191 * 1024 ** 5);
    expect(slowestUploadRate('8Ei')).toBeUndefined();
    expect(slowestUploadRate('7.99Ei')).toBe(Math.trunc(7.99 * 1024 ** 6));
    expect(slowestUploadRate('8.0Ei')).toBeUndefined();
    expect(slowestUploadRate('99999999999999999999b')).toBeUndefined();
  });
});

// Limits with rclone 1.76.1's own answers, from tools/rclone-bwlimit-oracle: [limit, false] when it
// refuses the limit, else [limit, slowest upload bytes/s, slowest in either direction], null for none.
const RCLONE_CASES = JSON.parse(
  readFileSync(new URL('./rclone-bwlimit-1.76.1.json', import.meta.url), 'utf8')
) as ([string, false] | [string, number | null, number | null])[];

describe('rclone 1.76.1 agreement', () => {
  it.each(RCLONE_CASES)('reads %j as rclone does', (limit, upload, slowest) => {
    if (upload === false) {
      expect(slowestUploadRate(limit)).toBeUndefined();
    } else {
      expect(slowestUploadRate(limit)).toBe(upload);
      expect(slowestRate(limit)).toBe(slowest);
    }
  });
});

describe('any text', () => {
  it('is answered without throwing, however long or odd its numbers', () => {
    let seed = 1;
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    const alphabet = '0123456789._+-eEpPxXabfiIbBkKmMoOn:,; ';
    for (let i = 0; i < 5000; i++) {
      let limit = '';
      for (let j = next(40) + 1; j > 0; j--) limit += alphabet[next(alphabet.length)];
      limit = limit.replace(/[eEpP]/, next(2) ? 'e99999999999999999999' : 'p-2000000000');
      expect(() => cloudTransferProblem({ cloudSyncBandwidthLimit: limit })).not.toThrow();
      expect(() => cloudTransferArgs({ cloudSyncBandwidthLimit: limit })).not.toThrow();
    }
  });
});

describe('syncStallLimitMs', () => {
  const HOUR = 60 * 60 * 1000;

  it('keeps the configured limit without a bandwidth limit or with a fast one', () => {
    expect(syncStallLimitMs(HOUR, {})).toBe(HOUR);
    expect(syncStallLimitMs(HOUR, { cloudSyncBandwidthLimit: '10M' })).toBe(HOUR);
    expect(syncStallLimitMs(0, { cloudSyncBandwidthLimit: '1k' })).toBe(0);
    expect(syncStallLimitMs(HOUR, { cloudSyncBandwidthLimit: '0.5b' })).toBe(HOUR);
  });

  it('allows the blobs in flight twice the time they need at a slow limit', () => {
    const rate = 1024;
    expect(syncStallLimitMs(HOUR, { cloudSyncBandwidthLimit: '1k' })).toBe(
      Math.ceil(((2 * KOPIA_MAX_PACK_BYTES) / rate) * 1000)
    );
    expect(
      syncStallLimitMs(HOUR, {
        cloudSyncBandwidthLimit: '08:00,1k 20:00,off',
        cloudSyncParallel: 4,
      })
    ).toBe(Math.ceil(((2 * 4 * KOPIA_MAX_PACK_BYTES) / rate) * 1000));
  });
});
