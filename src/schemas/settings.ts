import { Type, type Static } from '@sinclair/typebox';
import { CLOUD_SYNC_PARALLEL_MAX, BANDWIDTH_LIMIT_MAX_LENGTH } from '../services/cloud-transfer.js';

/** Schema for PUT /api/settings. */
export const settingsUpdateSchema = Type.Object(
  {
    backupsEnabled: Type.Optional(Type.Boolean()),
    backupExclusions: Type.Optional(
      Type.Array(Type.String(), { description: 'Extra kopia ignore patterns' })
    ),
    includeHistoryInBackups: Type.Optional(Type.Boolean()),
    cloudSyncBandwidthLimit: Type.Optional(
      Type.String({
        maxLength: BANDWIDTH_LIMIT_MAX_LENGTH,
        description:
          "rclone --bwlimit for syncs to Google Drive and SMB: a rate, an upload:download pair, or a timetable of '[Day-]HH:MM,rate' entries. Empty means no limit.",
        examples: ['512k', '08:00,512k 20:00,off'],
      })
    ),
    cloudSyncParallel: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: CLOUD_SYNC_PARALLEL_MAX,
        description: 'How many blobs kopia copies at once to Google Drive and SMB',
      })
    ),
  },
  { additionalProperties: false, $id: 'SettingsUpdateBody' }
);

export type SettingsUpdateBody = Static<typeof settingsUpdateSchema>;
