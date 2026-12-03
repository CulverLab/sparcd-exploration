// The local copy of what was read, so a collection opened before renders at
// once. One row per upload folder, keyed by (account, bucket, folder), with
// the parsed rows and the ETag of each file they came from. An account is
// endpoint plus access key, so another server or key never sees these rows.
// Signing out clears nothing.

import Dexie, { type Table } from 'dexie';
import type { Media, NullableDeployment, Observation, UploadMetaJson } from '@sparcd/camtrap';
import type { RegistryLocation } from './locations';
import type { Species } from './species';

export const UPLOAD_FILES = ['UploadMeta.json', 'deployments.csv', 'media.csv', 'observations.csv'] as const;
export type UploadFile = (typeof UPLOAD_FILES)[number];

/** One upload folder's parsed files. `etags` names the version each file's rows came from. */
export type LoadedUpload = {
  folder: string; // `Collections/<uuid>/Uploads/<stamp>/`
  etags: Partial<Record<UploadFile, string>>;
  meta: UploadMetaJson | null;
  deployments: NullableDeployment[];
  media: Media[];
  observations: Observation[];
};

/** A file or listing that could not be read. Its rows are missing until a later read succeeds. */
export type ReadProblem = { folder: string; file: UploadFile | 'listing'; message: string };

export type CachedUpload = LoadedUpload & { account: string; bucket: string };

/** Written only after a full read, so a cancelled first open never looks complete. */
export type CachedCollection = {
  account: string;
  bucket: string;
  uuid: string;
  folders: string[];
  hiddenUploads: string[];
  problems: ReadProblem[];
  checkedAt: number;
};

/**
 * The species list and location registry a collection was last named with,
 * whichever file they came from (its own, or the settings bucket's), so a
 * cached collection opens with its common names at once.
 */
export type CachedRegistries = {
  account: string;
  /** The collection's key, `<bucket>::<uuid>`. */
  collection: string;
  species: Species[];
  registry: RegistryLocation[];
};

/**
 * The media.csv rows of one upload folder whose files storage doesn't have,
 * as of the media.csv with ETag `mediaEtag`. `converted` pairs the key of a
 * video row with the key its file is stored under.
 */
export type CachedFileCheck = {
  account: string;
  bucket: string;
  folder: string;
  mediaEtag: string;
  missing: string[];
  converted?: [string, string][];
};

export class ExplorerDb extends Dexie {
  uploads!: Table<CachedUpload, [string, string, string]>;
  collections!: Table<CachedCollection, [string, string, string]>;
  registries!: Table<CachedRegistries, [string, string]>;
  files!: Table<CachedFileCheck, [string, string, string]>;

  constructor(name = 'sparcd-explorer') {
    super(name);
    this.version(1).stores({
      uploads: '[account+bucket+folder], [account+bucket]',
      collections: '[account+bucket+uuid]',
    });
    this.version(2).stores({ registries: '[account+collection]' });
    this.version(3).stores({ files: '[account+bucket+folder], [account+bucket]' });
  }
}

export async function cachedUploads(db: ExplorerDb, account: string, bucket: string): Promise<Map<string, CachedUpload>> {
  const rows = await db.uploads.where('[account+bucket]').equals([account, bucket]).toArray();
  return new Map(rows.map((row) => [row.folder, row]));
}

export async function cachedCollectionKeys(db: ExplorerDb, account: string): Promise<Set<string>> {
  const rows = await db.collections.filter((c) => c.account === account).toArray();
  return new Set(rows.map((c) => `${c.bucket}::${c.uuid}`));
}

export function stripAccount({ account: _a, bucket: _b, ...upload }: CachedUpload): LoadedUpload {
  return upload;
}
