// Camtrap-DP-flavored types shared by the SPARC'd tools. Pure TS — no React,
// no S3. The uploader becomes the writer-of-record here; the tagger reads.
//
// The writer below produces the exact byte shape SPARC'd already writes,
// verified against the live Educational Test collection and the upstream
// `camtrap/v016` module: three no-header CSVs whose readers parse by fixed
// column *position*, plus the `UploadMeta.json` shape. SPARC'd's writer
// quotes every field (QUOTE_ALL), terminates each row with a bare LF, and
// leaves a trailing newline — matched here so a round-trip is byte-stable.

/** One row of `deployments.csv` — a camera location for one upload. */
export type TimestampSource = 'manual' | 'spread' | 'interpolated' | 'offset' | 'file-modified' | 'exif-modify';

export type Deployment = {
  timestampIssues?: boolean;
  deploymentId: string; // "<collection-uuid>:<location-id>"
  locationId: string;
  locationName: string;
  latitude: number | null;
  longitude: number | null;
  elevation: number; // metres; serialized into the v016 `camera_height` column
};

/** One row of `media.csv` — one image blob. */
export type Media = {
  comments?: string;
  mediaId: string;
  deploymentId: string;
  mediaPath: string; // full S3 object key under the upload prefix
  fileName: string; // local filename
  timestamp: string; // ISO, from EXIF
  mimeType: string; // "image/jpeg"
};

/**
 * One row of `observations.csv` — species + count. The uploader writes one row
 * per media file at upload time with the species fields blank (`scientificName:
 * ''`, `count: undefined`) since nothing has been identified yet; the tagger
 * later fills them in via `mergeObservations`.
 */
export type Observation = {
  observationId: string;
  mediaId: string;
  deploymentId: string;
  timestamp: string; // ISO; v016 observation timestamp column
  observationType: 'animal' | 'blank'; // "blank" = no species identified yet
  scientificName: string;
  count?: number; // undefined → written as 0 (no species identified)
  tags: string; // concatenated [PREFIX:value] markers
  classifiedBy?: string;
  classificationTimestamp?: string; // ISO; when the original identification was made
  reviewEvents?: ReviewEvent[];
};

/** All three collections for one upload bundle. */
export type CamtrapBundle = {
  deployments: Deployment[];
  media: Media[];
  observations: Observation[];
};

// ---------------------------------------------------------------------------
// CSV writer — v016 fixed-position layout
//
// Verified live (Educational Test bucket) and against upstream `camtrap/v016`:
//   deployments.csv  23 columns
//   media.csv        11 columns
//   observations.csv 20 columns (one row per file on initial upload, species
//                     columns blank until the tagger identifies something)
// Every field is quoted; rows are LF-terminated including a trailing newline.
// Readers index by position, so column count and order are the contract.
// ---------------------------------------------------------------------------

function csvRow(fields: string[]): string {
  return fields.map((f) => `"${f.replace(/"/g, '""')}"`).join(',') + '\n';
}

// SPARC'd writes coordinates / camera geometry with six decimals; integer-ish
// fields (uncertainty, interval, heading) stay bare. Matches the live bytes.
const f6 = (n: number | null): string => n === null ? '' : n.toFixed(6);

/** Serialize `deployments.csv` (one row per deployment), v016 23-column shape. */
export function serializeDeployments(deployments: Deployment[]): string {
  return deployments
    .map((d) =>
      csvRow([
        d.deploymentId, // 0  deployment_id
        d.locationId, // 1  location_id
        d.locationName, // 2  location_name
        f6(d.longitude), // 3  longitude  (note: before latitude)
        f6(d.latitude), // 4  latitude
        '0', // 5  coordinate_uncertainty
        '', // 6  start
        '', // 7  end
        '', // 8  setup_by
        '', // 9  camera_id
        '', // 10 camera_model
        '0', // 11 camera_interval
        f6(d.elevation), // 12 camera_height (elevation)
        '0.000000', // 13 camera_tilt
        '0', // 14 camera_heading
        d.timestampIssues ? 'true' : 'false', // 15 timestamp_issues
        '', // 16 bait_use
        '', // 17 session
        '', // 18 array
        '', // 19 feature_type
        '', // 20 habitat
        '', // 21 tags
        '', // 22 comments
      ]),
    )
    .join('');
}

/**
 * Serialize `media.csv` (one row per image), v016 11-column shape. The full S3
 * object key is repeated in the media_id / sequence_id / file_path positions,
 * matching SPARC'd's own writer.
 *
 * Col 4 carries `m.timestamp` verbatim — the uploader is the writer-of-record
 * for capture time and stamps a DST-corrected full ISO 8601 timestamp with a
 * numeric timezone offset (`YYYY-MM-DDTHH:mm:ss.sss±HH:MM`) here. It is
 * empty only when capture time is genuinely absent (e.g. a video without
 * container metadata, routed to manual entry). The tagger still merges later
 * per-image corrections via `mergeMedia`.
 */
export function serializeMedia(media: Media[]): string {
  return media
    .map((m) =>
      csvRow([
        m.mediaPath, // 0  media_id (= full key)
        m.deploymentId, // 1  deployment_id
        m.mediaPath, // 2  sequence_id (= full key)
        '', // 3  capture_method
        m.timestamp, // 4  timestamp (offset-bearing ISO 8601, DST-corrected by uploader)
        m.mediaPath, // 5  file_path (= full key)
        m.fileName, // 6  file_name
        m.mimeType, // 7  file_media_type
        '', // 8  exif_data
        'false', // 9  favorite
        m.comments ?? '', // 10 comments
      ]),
    )
    .join('');
}

// The Java app parses these three columns as numbers. A blank one throws, and
// every upload after that one disappears from its list. These are the values
// Java and SPARC'd web write.
const NUMBER_DEFAULTS = { count: '0', countNew: '0', classificationConfidence: '1.0' } as const;

/**
 * Serialize `observations.csv`, v016 20-column shape. An upload-time
 * placeholder row, before any species is identified, has a count of 0. An empty
 * `observations` array still serializes to `''`.
 */
export function serializeObservations(observations: Observation[]): string {
  if (observations.length === 0) return '';
  return observations
    .map((o) =>
      csvRow([
        o.observationId, // 0  observation_id
        o.deploymentId, // 1  deployment_id
        '', // 2  sequence_id
        o.mediaId, // 3  media_id (= full key)
        o.timestamp, // 4  timestamp
        o.observationType, // 5  observation_type
        'false', // 6  camera_setup
        '', // 7  taxon_id
        o.scientificName, // 8  scientific_name
        String(o.count ?? NUMBER_DEFAULTS.count), // 9  count
        NUMBER_DEFAULTS.countNew, // 10 count_new
        '', // 11 life_stage
        '', // 12 sex
        '', // 13 behaviour
        '', // 14 individual_id
        '', // 15 classification_method
        o.classifiedBy ?? '', // 16 classified_by
        o.classificationTimestamp ?? '', // 17 classification_timestamp
        NUMBER_DEFAULTS.classificationConfidence, // 18 classification_confidence
        o.tags, // 19 comments ([COMMONNAME:…])
      ]),
    )
    .join('');
}

// ---------------------------------------------------------------------------
// UploadMeta.json — matched byte-for-byte to the live shape (2-space pretty,
// LF newlines, no trailing newline). `uploadDate` is a nested Java
// LocalDateTime-style object.
// ---------------------------------------------------------------------------

export type UploadDate = {
  date: { year: number; month: number; day: number };
  time: { hour: number; minute: number; second: number; nano: number };
};

export type UploadMetaJson = {
  uploadUser: string;
  uploadDate: UploadDate;
  imagesWithSpecies: number;
  imageCount: number;
  editComments: string[];
  bucket: string;
  uploadPath: string;
  description: string;
  /** IANA zone used to interpret camera/estimated wall-clock capture times. */
  captureTimeZone?: string;
};

const pad = (n: number): string => String(n).padStart(2, '0');

/** The `<YYYY.MM.DD.HH.MM.SS>` stamp SPARC'd uses in upload prefix names. */
export function uploadStamp(d: Date): string {
  return (
    `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}.` +
    `${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`
  );
}

/** Local-time `uploadDate`, consistent with the prefix stamp from the same Date. */
export function uploadDateFrom(d: Date): UploadDate {
  return {
    date: { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() },
    time: {
      hour: d.getHours(),
      minute: d.getMinutes(),
      second: d.getSeconds(),
      nano: d.getMilliseconds() * 1_000_000,
    },
  };
}

export function buildUploadMeta(input: {
  uploadUser: string;
  date: Date;
  imageCount: number;
  imagesWithSpecies: number;
  bucket: string;
  uploadPath: string;
  description: string;
  captureTimeZone?: string;
}): UploadMetaJson {
  // Key order matches the live file so the serialized bytes line up.
  return {
    uploadUser: input.uploadUser,
    uploadDate: uploadDateFrom(input.date),
    imagesWithSpecies: input.imagesWithSpecies,
    imageCount: input.imageCount,
    editComments: [],
    bucket: input.bucket,
    uploadPath: input.uploadPath,
    description: input.description,
    ...(input.captureTimeZone ? { captureTimeZone: input.captureTimeZone } : {}),
  };
}

/** Serialize `UploadMeta.json` exactly as the live file: 2-space, LF, no trailing newline. */
export function serializeUploadMeta(meta: UploadMetaJson): string {
  return JSON.stringify(meta, null, 2);
}

// ---------------------------------------------------------------------------
// UploadComplete.json — this project's own completion sentinel (additive; not
// read by upstream SPARC'd, which keys completion off UploadMeta.json). Blobs
// live under the upload prefix, so there is no separate blob prefix to record.
// ---------------------------------------------------------------------------

export type UploadCompleteFile = { media_path: string; size: number; sha256: string };

export type UploadCompleteJson = {
  schemaVersion: 1;
  uploadPath: string;
  fileCount: number;
  metadataBundleSha256: string;
  files: UploadCompleteFile[];
  completedAt: string;
};

export function serializeUploadComplete(c: UploadCompleteJson): string {
  return JSON.stringify(c, null, 2);
}

// ===========================================================================
// v016 readers + tagger merge helpers (added for sparcd-tagger, P0).
//
// The writers above are the byte-shape contract; everything below is the
// inverse plus the surgical merge the tagger needs. Two hard rules drive the
// design:
//
//   1. Round-trip stability. `serializeCsvRows(parseCsvRows(s))` reproduces a
//      writer-shaped string byte-for-byte, so a merge that only touches edited
//      rows leaves every other byte untouched.
//   2. Preserve unrelated data. Merge operates on *raw* string rows, never on
//      the typed view, so columns this package doesn't model (taxon_id,
//      behaviour, count_new, …) and rows for images the tagger never touched
//      survive a sync exactly as Java / sparcd-web wrote them.
// ===========================================================================

// --- Low-level CSV ---------------------------------------------------------

/**
 * Tokenize CSV text into raw rows of fields. Handles the writer's QUOTE_ALL
 * output (every field quoted, `""` escaping, LF rows) *and* the looser shapes
 * seen in live Java / sparcd-web files (bare fields, embedded commas/newlines
 * inside quotes, stray CR). Truly empty lines are dropped; a quoted empty
 * field (`""`) is preserved. Empty input → `[]`.
 */
export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let inQuotes = false;
  let sawAny = false; // any char (incl. a quote) seen in the current row

  const endField = () => {
    row.push(field);
    field = '';
  };
  const endRow = () => {
    endField();
    rows.push(row);
    row = [];
    sawAny = false;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
      sawAny = true;
    } else if (ch === '"') {
      inQuotes = true;
      sawAny = true;
    } else if (ch === ',') {
      endField();
      sawAny = true;
    } else if (ch === '\n') {
      if (sawAny) endRow();
      else {
        field = '';
        row = [];
      }
    } else if (ch === '\r') {
      // tolerate CRLF — drop the CR
    } else {
      field += ch;
      sawAny = true;
    }
  }
  if (sawAny || field !== '' || row.length > 0) endRow();
  return rows;
}

/** Serialize raw rows with the writer's QUOTE_ALL + LF policy (inverse of `parseCsvRows`). */
export function serializeCsvRows(rows: string[][]): string {
  return rows.map(csvRow).join('');
}

// Fixed-position column indices — the v016 contract. Readers/merge reference
// these names instead of magic numbers; the writer above is their source.
export const MEDIA_COL = {
  mediaId: 0,
  deploymentId: 1,
  sequenceId: 2,
  captureMethod: 3,
  timestamp: 4,
  filePath: 5,
  fileName: 6,
  mediaType: 7,
  exif: 8,
  favorite: 9,
  comments: 10,
} as const;

export const OBS_COL = {
  observationId: 0,
  deploymentId: 1,
  sequenceId: 2,
  mediaId: 3,
  timestamp: 4,
  observationType: 5,
  cameraSetup: 6,
  taxonId: 7,
  scientificName: 8,
  count: 9,
  countNew: 10,
  lifeStage: 11,
  sex: 12,
  behaviour: 13,
  individualId: 14,
  classificationMethod: 15,
  classifiedBy: 16,
  classificationTimestamp: 17,
  classificationConfidence: 18,
  comments: 19,
} as const;

export const DEPLOY_COL = {
  deploymentId: 0,
  locationId: 1,
  locationName: 2,
  longitude: 3,
  latitude: 4,
  cameraHeight: 12,
  timestampIssues: 15,
} as const;

export const OBS_COLUMN_COUNT = 20;
export const MEDIA_COLUMN_COUNT = 11;
export const DEPLOY_COLUMN_COUNT = 23;

// --- Typed readers ---------------------------------------------------------

/** Parse `deployments.csv` into typed rows (note: longitude precedes latitude). */
export function parseDeployments(csv: string): Deployment[] {
  const coordinate = (value: string | undefined): number | null => {
    if (value === undefined || value.trim() === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  return parseCsvRows(csv).map((r) => ({
    deploymentId: r[DEPLOY_COL.deploymentId] ?? '',
    locationId: r[DEPLOY_COL.locationId] ?? '',
    locationName: r[DEPLOY_COL.locationName] ?? '',
    longitude: coordinate(r[DEPLOY_COL.longitude]),
    latitude: coordinate(r[DEPLOY_COL.latitude]),
    elevation: Number(r[DEPLOY_COL.cameraHeight]),
    timestampIssues: r[DEPLOY_COL.timestampIssues] === 'true',
  }));
}

/** Parse `media.csv` into typed rows. `mediaPath` is the full object key (col 0). */
export function parseMedia(csv: string): Media[] {
  return parseCsvRows(csv).map((r) => ({
    mediaId: r[MEDIA_COL.mediaId] ?? '',
    deploymentId: r[MEDIA_COL.deploymentId] ?? '',
    mediaPath: r[MEDIA_COL.mediaId] ?? '',
    fileName: r[MEDIA_COL.fileName] ?? '',
    timestamp: r[MEDIA_COL.timestamp] ?? '',
    mimeType: r[MEDIA_COL.mediaType] ?? '',
    comments: r[MEDIA_COL.comments] ?? '',
  }));
}

// Some producers (e.g. video ingestion) never populate observationType at
// all, leaving it empty even on rows that name a real species — infer
// "animal" from scientificName in that case. An explicit non-'animal'
// value (e.g. "human", "vehicle") is trusted as-is and stays 'blank',
// since other producers do use it to mean something other than blank.
function isAnimalRow(r: string[]): boolean {
  const rawType = r[OBS_COL.observationType] ?? '';
  return rawType === 'animal' ||
    (rawType === '' && (r[OBS_COL.scientificName] ?? '') !== '' && Number(r[OBS_COL.count] ?? '0') > 0);
}

/** Parse `observations.csv` into typed rows. `tags` is the raw col-19 comments. */
export function parseObservations(csv: string): Observation[] {
  return parseCsvRows(csv).map((r) => {
    const scientificName = r[OBS_COL.scientificName] ?? '';
    const count = Number(r[OBS_COL.count] ?? '0');
    const observationType = isAnimalRow(r) ? 'animal' : 'blank';
    const tags = r[OBS_COL.comments] ?? '';
    const reviewEvents = reviewEventsFromComments(tags);
    return {
      observationId: r[OBS_COL.observationId] ?? '',
      mediaId: r[OBS_COL.mediaId] ?? '',
      deploymentId: r[OBS_COL.deploymentId] ?? '',
      timestamp: r[OBS_COL.timestamp] ?? '',
      observationType,
      scientificName,
      count,
      tags,
      classifiedBy: r[OBS_COL.classifiedBy] || undefined,
      classificationTimestamp: r[OBS_COL.classificationTimestamp] || undefined,
      ...(reviewEvents.length ? { reviewEvents } : {}),
    };
  });
}

// --- Tag marker grammar ----------------------------------------------------

export type TagMarker = { prefix: string; value: string };
export type ReviewEvent = { reviewedBy: string; reviewedAt: string; reversedBy?: string; reversedAt?: string };

/** Reserved prefixes for v0. Unknown prefixes are tolerated and preserved. */
export const TIMESTAMP_PREFIX = 'TIMESTAMP';
export const NEED_EXPERT_PREFIX = 'NEED_EXPERT';
export function buildMediaComments(input: { timestampSource?: TimestampSource }): string {
  return input.timestampSource ? serializeTagMarkers([{ prefix: TIMESTAMP_PREFIX, value: input.timestampSource }]) : '';
}

export function timestampSourceFromComments(comments: string): TimestampSource | null {
  const value = parseTagMarkers(comments).find((m) => m.prefix === TIMESTAMP_PREFIX)?.value;
  return value === 'manual' || value === 'spread' || value === 'interpolated' || value === 'offset' || value === 'file-modified' || value === 'exif-modify' ? value : null;
}

/** A missing marker is the legacy/inactive state. */
export function needExpertFromComments(comments: string): boolean {
  return parseTagMarkers(comments).some((marker) => marker.prefix === NEED_EXPERT_PREFIX && marker.value === 'true');
}

export const COMMONNAME_PREFIX = 'COMMONNAME';
export const REQUESTED_SPECIES_PREFIX = 'REQUESTED_SPECIES';
export const CORRECTED_FROM_PREFIX = 'CORRECTED_FROM';
export const REMOVED_PREFIX = 'REMOVED';
export const REVIEWED_BY_PREFIX = 'REVIEWED_BY';
export const REVIEWED_AT_PREFIX = 'REVIEWED_AT';

// `[PREFIX:value]` markers concatenated in the col-19 comments field. Prefixes
// are upper snake; values run to the next `]`.
const MARKER_RE = /\[([A-Z0-9_]+):([^\]]*)\]/g;

export function parseTagMarkers(comments: string): TagMarker[] {
  const out: TagMarker[] = [];
  for (const m of comments.matchAll(MARKER_RE)) out.push({ prefix: m[1], value: m[2] });
  return out;
}

export function serializeTagMarkers(markers: TagMarker[]): string {
  return markers.map((m) => `[${m.prefix}:${m.value}]`).join('');
}

/** First `[COMMONNAME:…]` value, or null. */
export function commonNameFromComments(comments: string): string | null {
  const m = parseTagMarkers(comments).find((t) => t.prefix === COMMONNAME_PREFIX);
  return m ? m.value : null;
}

/** First `[REQUESTED_SPECIES:…]` value, or null. */
export function requestedSpeciesFromComments(comments: string): string | null {
  const m = parseTagMarkers(comments).find((t) => t.prefix === REQUESTED_SPECIES_PREFIX);
  return m ? m.value : null;
}

/** Prior scientific name for an explicit species correction, or null. */
export function correctedFromFromComments(comments: string): string | null {
  const m = parseTagMarkers(comments).find((t) => t.prefix === CORRECTED_FROM_PREFIX);
  return m?.value || null;
}

/** All scientific names explicitly removed in this edit, or an empty list. */
export function removedSpeciesFromComments(comments: string): string[] {
  return parseTagMarkers(comments)
    .filter((t) => t.prefix === REMOVED_PREFIX)
    .map((t) => t.value)
    .filter(Boolean);
}

/** Read repeatable reviewer events from an observation's comments markers. */
export function reviewEventsFromComments(comments: string): ReviewEvent[] {
  const markers = parseTagMarkers(comments);
  const events: ReviewEvent[] = [];
  for (let i = 0; i < markers.length - 1; i++) {
    const reviewer = markers[i];
    const timestamp = markers[i + 1];
    if (reviewer.prefix === REVIEWED_BY_PREFIX && timestamp.prefix === REVIEWED_AT_PREFIX && reviewer.value && timestamp.value) {
      const reversal = markers[i + 2]?.prefix === 'REVIEW_REVERSED_BY' && markers[i + 3]?.prefix === 'REVIEW_REVERSED_AT'
        ? { reversedBy: markers[i + 2].value, reversedAt: markers[i + 3].value } : {};
      events.push({ reviewedBy: reviewer.value, reviewedAt: timestamp.value, ...reversal });
      i++;
    }
  }
  return events;
}

/**
 * Build the col-19 comments string for one observation. `commonName` and
 * `requestedSpecies` land as reserved markers; `extra` carries through any
 * markers a future tool added so this writer never strips them.
 */
export function buildObservationComments(input: {
  commonName?: string;
  requestedSpecies?: string;
  correctedFrom?: string;
  removedSpecies?: string[];
  reviewEvents?: ReviewEvent[];
  extra?: TagMarker[];
}): string {
  const markers: TagMarker[] = [];
  if (input.commonName) markers.push({ prefix: COMMONNAME_PREFIX, value: input.commonName });
  if (input.requestedSpecies)
    markers.push({ prefix: REQUESTED_SPECIES_PREFIX, value: input.requestedSpecies });
  if (input.correctedFrom)
    markers.push({ prefix: CORRECTED_FROM_PREFIX, value: input.correctedFrom });
  for (const species of input.removedSpecies ?? [])
    if (species) markers.push({ prefix: REMOVED_PREFIX, value: species });
  for (const event of input.reviewEvents ?? []) {
    if (event.reviewedBy && event.reviewedAt) {
      markers.push({ prefix: REVIEWED_BY_PREFIX, value: event.reviewedBy });
      markers.push({ prefix: REVIEWED_AT_PREFIX, value: event.reviewedAt });
      if (event.reversedBy && event.reversedAt) {
        markers.push({ prefix: 'REVIEW_REVERSED_BY', value: event.reversedBy });
        markers.push({ prefix: 'REVIEW_REVERSED_AT', value: event.reversedAt });
      }
    }
  }
  if (input.extra) markers.push(...input.extra);
  return serializeTagMarkers(markers);
}

// --- Tagger merge ----------------------------------------------------------

/** One species/label applied to an image (a SPARC'd observation is species + count only). */
export type ObservationInput = {
  restorationRow?: string[]; // Undo may restore columns lost when the species was removed
  scientificName: string; // col 8 (e.g. "Canis latrans", "Casper" for Ghost)
  count: number; // col 9
  commonName?: string; // → [COMMONNAME:…] in col 19
  requestedSpecies?: string; // → [REQUESTED_SPECIES:…] in col 19
  removedSpecies?: string[]; // → [REMOVED:…] in col 19
  reviewEvents?: ReviewEvent[]; // → [REVIEWED_BY/REVIEWED_AT:…] in col 19
  extraMarkers?: TagMarker[]; // preserved through-markers
  correctedFrom?: string; // prior scientific name for an explicit replacement
  /** Existing attribution is retained when Tagger replaces an observation row. */
  classifiedBy?: string;
  /** ISO timestamp paired with classifiedBy — when the original attribution was made. */
  classificationTimestamp?: string;
};

/**
 * The full edited state for one image. `observations` is the *complete*
 * replacement set for this media id — `[]` means detag. `timestamp` stamps the
 * image's observation rows (col 4); when it is blank, each row keeps the time it
 * (or its Undo restoration row) had and new rows take the image's earliest
 * camera time.
 * `mediaTimestamp`, when set, also rewrites the media row's col 4 (a synced
 * time correction).
 */
export type MediaEdit = {
  mediaId: string; // full object key, = media.csv col 0 / observations col 3
  deploymentId: string;
  timestamp: string; // ISO stamped on the image's observation rows; blank keeps theirs
  mediaTimestamp?: string; // if set, overwrite media.csv col 4 for this image
  needExpert?: boolean; // when set, update the per-image marker in media.csv col 10
  /** When a flagged capture time is corrected, replace its source marker in col 10. */
  timestampSource?: TimestampSource | null;
  /** Species explicitly removed in this edit; written once on the replacement row. */
  removedSpecies?: string[];
  observations: ObservationInput[];
};

/** Default observation-id scheme for tagger-created rows (deterministic; readers key on media id, not this). */
export const defaultObservationId = (mediaId: string, index: number): string =>
  `${mediaId}:${index}`;

// Drop zero/negative-count observations exactly as sparcd-web does before a row
// is considered "species present".
const positiveCount = (o: ObservationInput): boolean => o.count > 0;

/**
 * Fill the blank cells of a rebuilt row: the ones that describe the image come
 * from the rows it already has, the numeric ones get `NUMBER_DEFAULTS`.
 */
function fillBlanks(row: string[], imageRows: string[][]): void {
  const fill = (col: number, value: string) => {
    if (!row[col]?.trim()) row[col] = value;
  };
  const fromImage = (col: number) => imageRows.map((r) => r[col] ?? '').find((v) => v.trim()) ?? '';
  fill(OBS_COL.sequenceId, fromImage(OBS_COL.sequenceId));
  fill(OBS_COL.cameraSetup, fromImage(OBS_COL.cameraSetup) || 'false');
  fill(OBS_COL.count, NUMBER_DEFAULTS.count);
  fill(OBS_COL.countNew, NUMBER_DEFAULTS.countNew);
  fill(OBS_COL.classificationConfidence, NUMBER_DEFAULTS.classificationConfidence);
}

function buildObservationRow(
  edit: MediaEdit,
  o: ObservationInput,
  observationId: string,
  timestamp: string,
  imageRows: string[][],
  existingRow?: string[],
): string[] {
  const template = existingRow ?? o.restorationRow;
  const row = template ? [...template] : new Array<string>(OBS_COLUMN_COUNT).fill('');
  row[OBS_COL.observationId] = existingRow?.[OBS_COL.observationId] || observationId;
  row[OBS_COL.deploymentId] = edit.deploymentId;
  row[OBS_COL.mediaId] = edit.mediaId;
  row[OBS_COL.timestamp] = timestamp;
  row[OBS_COL.observationType] = 'animal';
  row[OBS_COL.scientificName] = o.scientificName;
  row[OBS_COL.count] = String(o.count);
  fillBlanks(row, imageRows);
  const knownPrefixes = new Set(['COMMONNAME', 'REQUESTED_SPECIES', 'CORRECTED_FROM', 'REMOVED', 'REVIEWED_BY', 'REVIEWED_AT', 'REVIEW_REVERSED_BY', 'REVIEW_REVERSED_AT']);
  const preservedMarkers = parseTagMarkers(template?.[OBS_COL.comments] ?? '').filter(
    (marker) => !knownPrefixes.has(marker.prefix),
  );
  row[OBS_COL.comments] = buildObservationComments({
    commonName: o.commonName,
    requestedSpecies: o.requestedSpecies,
    correctedFrom: o.correctedFrom,
    removedSpecies: o.removedSpecies,
    reviewEvents: o.reviewEvents,
    extra: [...preservedMarkers, ...(o.extraMarkers ?? [])],
  });
  row[OBS_COL.classifiedBy] = o.classifiedBy ?? '';
  row[OBS_COL.classificationTimestamp] = o.classificationTimestamp ?? '';
  return row;
}

function buildBlankObservationRow(edit: MediaEdit, observationId: string, timestamp: string, imageRows: string[][]): string[] {
  const row = new Array<string>(OBS_COLUMN_COUNT).fill('');
  row[OBS_COL.observationId] = observationId;
  row[OBS_COL.deploymentId] = edit.deploymentId;
  row[OBS_COL.mediaId] = edit.mediaId;
  row[OBS_COL.timestamp] = timestamp;
  row[OBS_COL.observationType] = 'blank';
  fillBlanks(row, imageRows);
  row[OBS_COL.comments] = buildObservationComments({ removedSpecies: edit.removedSpecies });
  return row;
}

/**
 * Merge time corrections into `media.csv`. Only rows whose media id appears in
 * an edit with a `mediaTimestamp` are touched (col 4). A source update replaces
 * that row's `[TIMESTAMP:…]` marker in col 10 without disturbing other comment
 * text or markers; every un-edited row is preserved.
 */
export function mergeMedia(canonicalMediaCsv: string, edits: MediaEdit[]): string {
  const changes = new Map<string, { timestamp?: string; source?: TimestampSource | null; needExpert?: boolean }>();
  for (const e of edits) {
    if (e.mediaTimestamp !== undefined || e.needExpert !== undefined || e.timestampSource !== undefined)
      changes.set(e.mediaId, {
        ...changes.get(e.mediaId),
        ...(e.mediaTimestamp !== undefined ? { timestamp: e.mediaTimestamp, source: e.timestampSource } : {}),
        ...(e.timestampSource !== undefined ? { source: e.timestampSource } : {}),
        ...(e.needExpert !== undefined ? { needExpert: e.needExpert } : {}),
      });
  }
  if (changes.size === 0) return canonicalMediaCsv;
  const rows = parseCsvRows(canonicalMediaCsv);
  for (const row of rows) {
    const change = changes.get(row[MEDIA_COL.mediaId]);
    if (!change) continue;
    if (change.timestamp !== undefined) row[MEDIA_COL.timestamp] = change.timestamp;
    if (change.source !== undefined) {
      const comments = row[MEDIA_COL.comments] ?? '';
      const source = change.source ? `[TIMESTAMP:${change.source}]` : '';
      row[MEDIA_COL.comments] = /\[TIMESTAMP:[^\]]*\]/.test(comments) ? comments.replace(/\[TIMESTAMP:[^\]]*\]/g, source) : `${comments}${source}`;
    }
    if (change.needExpert !== undefined) {
      const withoutStatus = (row[MEDIA_COL.comments] ?? '').replace(/\[NEED_EXPERT:[^\]]*\]/g, '');
      row[MEDIA_COL.comments] = change.needExpert ? `${withoutStatus}[NEED_EXPERT:true]` : withoutStatus;
    }
  }
  return serializeCsvRows(rows);
}

// A camera time is plain YYYY-MM-DDTHH:MM:SS, so text order is time order.
// A fraction or a zone marks when someone uploaded or tagged the image.
const CAMERA_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;

/** The time a new row takes when the edit has none: the image's earliest camera time, else its first time, else ''. */
function heldTime(rows: string[][]): string {
  let camera = '';
  let first = '';
  for (const row of rows) {
    const time = row[OBS_COL.timestamp] ?? '';
    if (!time) continue;
    first ||= time;
    if (CAMERA_TIME.test(time) && (!camera || time < camera)) camera = time;
  }
  return camera || first;
}

export type MergeObservationsOptions = {
  observationId?: (mediaId: string, index: number) => string;
};

/**
 * Merge tagger edits into `observations.csv`. For each edited media id, all
 * existing rows are removed and replaced by the edit's positive-count
 * observations; unrelated media keep their rows untouched and in order. New
 * rows take the slot of that media's first existing row, or append (in edit
 * order) when the image had none. Zero-count rows are dropped (sparcd-web
 * parity); when the resulting set is empty a blank placeholder row is written
 * so every media file retains exactly one row (one-row-per-file contract).
 */
export function mergeObservations(
  canonicalObsCsv: string,
  edits: MediaEdit[],
  opts: MergeObservationsOptions = {},
): string {
  if (edits.length === 0) return canonicalObsCsv;
  const genId = opts.observationId ?? defaultObservationId;
  const editByMedia = new Map(edits.map((e) => [e.mediaId, e]));
  const rows = parseCsvRows(canonicalObsCsv);
  const existingByMedia = new Map<string, string[][]>();
  for (const row of rows) {
    const list = existingByMedia.get(row[OBS_COL.mediaId]);
    if (list) list.push(row);
    else existingByMedia.set(row[OBS_COL.mediaId], [row]);
  }
  const built = new Map<string, string[][]>();
  for (const e of edits) {
    const used = new Set<string[]>();
    const existing = existingByMedia.get(e.mediaId) ?? [];
    // A blank time never replaces one the rows hold. SPARC'd web left some
    // media.csv times blank while their observation rows kept the camera's
    // time, and the Tagger's time for an image comes from media.csv.
    const held = e.timestamp ? '' : heldTime(existing);
    const timeFor = (template?: string[]) => e.timestamp || template?.[OBS_COL.timestamp] || held;
    const positive = e.observations
      .filter(positiveCount)
      .map((o, i) => {
        const prior = existing.find(
          (row) => !used.has(row) && isAnimalRow(row) && row[OBS_COL.scientificName] === o.scientificName,
        );
        if (prior) used.add(prior);
        return buildObservationRow(e, o, genId(e.mediaId, i), timeFor(prior ?? o.restorationRow), existing, prior);
      });
    built.set(
      e.mediaId,
      positive.length > 0 ? positive : [buildBlankObservationRow(e, genId(e.mediaId, 0), timeFor(), existing)],
    );
  }

  const out: string[][] = [];
  const placed = new Set<string>();
  for (const row of rows) {
    const mediaId = row[OBS_COL.mediaId];
    if (!editByMedia.has(mediaId)) {
      out.push(row);
      continue;
    }
    // First time we hit this edited media, splice in its replacement rows.
    if (!placed.has(mediaId)) {
      out.push(...(built.get(mediaId) ?? []));
      placed.add(mediaId);
    }
    // Subsequent canonical rows for this media are dropped (replaced).
  }
  // Edited media that had no canonical rows: append in edit order.
  for (const e of edits) {
    if (!placed.has(e.mediaId)) {
      out.push(...(built.get(e.mediaId) ?? []));
      placed.add(e.mediaId);
    }
  }
  return serializeCsvRows(out);
}

// --- Whole-upload location change -------------------------------------------

/**
 * Rewrite every row's deployment id in `media.csv` — a whole-upload location
 * correction. Unlike `mergeMedia`, which only touches media ids present in an
 * edit list, this touches every row unconditionally, since the wrong location
 * was recorded for the whole upload, not just specific images.
 */
export function rewriteMediaDeploymentId(canonicalMediaCsv: string, newDeploymentId: string): string {
  const rows = parseCsvRows(canonicalMediaCsv);
  for (const row of rows) row[MEDIA_COL.deploymentId] = newDeploymentId;
  return serializeCsvRows(rows);
}

/** Rewrite every row's deployment id in `observations.csv` — the observation
 *  half of a whole-upload location correction (see `rewriteMediaDeploymentId`). */
export function rewriteObservationsDeploymentId(canonicalObsCsv: string, newDeploymentId: string): string {
  const rows = parseCsvRows(canonicalObsCsv);
  for (const row of rows) row[OBS_COL.deploymentId] = newDeploymentId;
  return serializeCsvRows(rows);
}

// --- UploadMeta.json delta -------------------------------------------------

/** True when an image counts as "species present" (≥1 positive-count row).
 *  Placeholder rows (`count: undefined`) never count. Exported as the one
 *  definition of `imagesWithSpecies`, so producers can't drift from the sync
 *  delta. */
export function hasSpeciesPresent(observations: { count?: number }[]): boolean {
  return observations.some((o) => (o.count ?? 0) > 0);
}

export type SpeciesDelta = { detagged: number; retagged: number };

/**
 * Java's `imagesWithSpecies` delta, computed from the edited media only (not a
 * full recompute): detagged = was species-present, now empty; retagged = was
 * empty, now species-present. Ghost/Casper counts as species-present.
 */
export function computeSpeciesDelta(canonicalObsCsv: string, edits: MediaEdit[]): SpeciesDelta {
  const before = parseObservations(canonicalObsCsv);
  const byMedia = new Map<string, Observation[]>();
  for (const o of before) {
    const arr = byMedia.get(o.mediaId) ?? [];
    arr.push(o);
    byMedia.set(o.mediaId, arr);
  }
  let detagged = 0;
  let retagged = 0;
  for (const e of edits) {
    const wasPresent = hasSpeciesPresent(byMedia.get(e.mediaId) ?? []);
    const nowPresent = hasSpeciesPresent(e.observations);
    if (wasPresent && !nowPresent) detagged++;
    else if (!wasPresent && nowPresent) retagged++;
  }
  return { detagged, retagged };
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** Java's `uuuu.MM.dd.HH.mm.ss` edit-comment timestamp (local time). */
export function javaEditStamp(d: Date): string {
  return (
    `${d.getFullYear()}.${pad2(d.getMonth() + 1)}.${pad2(d.getDate())}.` +
    `${pad2(d.getHours())}.${pad2(d.getMinutes())}.${pad2(d.getSeconds())}`
  );
}

/**
 * Apply a tagger sync to `UploadMeta.json`: shift `imagesWithSpecies` by the
 * Java delta (`prior - detagged + retagged`) and append the mandatory
 * `Edited by <user> on <stamp>` comment. Existing keys keep their position, so
 * the serialized bytes stay aligned with the live shape.
 */
export function applyUploadMetaEdit(
  meta: UploadMetaJson,
  input: { delta: SpeciesDelta; user: string; editStamp: string },
): UploadMetaJson {
  // Older/foreign UploadMeta.json (Java, pre-editComments) may omit the field;
  // parseUploadMeta is a bare cast, so default it before spreading.
  const prior = Array.isArray(meta.editComments) ? meta.editComments : [];
  return {
    ...meta,
    imagesWithSpecies: meta.imagesWithSpecies - input.delta.detagged + input.delta.retagged,
    editComments: [...prior, `Edited by ${input.user} on ${input.editStamp}`],
  };
}

/** Parse `UploadMeta.json` text (shape is the live file; key order ignored on read). */
export function parseUploadMeta(text: string): UploadMetaJson {
  return JSON.parse(text) as UploadMetaJson;
}

// --- Time correction -------------------------------------------------------

/** Signed offset applied to every image in an upload (mirrors Java TimeShift). */
export type TimeOffset = {
  years: number;
  months: number;
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
};

export const ZERO_OFFSET: TimeOffset = {
  years: 0,
  months: 0,
  days: 0,
  hours: 0,
  minutes: 0,
  seconds: 0,
};

// Parse the leading `YYYY-MM-DDTHH:mm:ss` fields out of either a naive string
// (legacy data) or a full ISO 8601 timestamp. Offset-bearing values retain
// their numeric offset after the local wall-clock correction.
const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/;

/** Last valid day of `month0` (0-11) in `year` — for calendar-style day clamping. */
function daysInMonth(year: number, month0: number): number {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

/**
 * Shift a timestamp (naive or full ISO) by a signed offset. Numeric-offset
 * values remain numeric-offset values; legacy `Z` values are upgraded to the
 * canonical numeric `+00:00` spelling.
 *
 * Mirrors `LocalDateTime.plusYears(y).plusMonths(mo).plusDays(d).plusHours(h)...`
 * semantics carried over from the original desktop tooling: the year and month
 * steps **clamp** the day-of-month to the last valid day (Jan 31 + 1mo → Feb
 * 28/29) rather than overflowing into the next month, and the two clamps are
 * **sequential** (plusYears clamps before plusMonths). The day/hour/minute/second
 * steps are exact durations. See the `contracts.test.ts` "clamps month/year
 * overflow" case.
 */
export function shiftTimestamp(iso: string, off: TimeOffset, timeZone?: string): string {
  const m = TS_RE.exec(iso);
  if (!m) return iso;
  const fraction = iso.match(/\.(\d{1,6})/)?.[1] ?? '';
  const millisecond = Number(fraction.slice(0, 3).padEnd(3, '0') || 0);
  const offset = iso.match(/(Z|[+-]\d{2}:?\d{2})$/)?.[1];
  const written = {
    year: Number(m[1]), month: Number(m[2]), day: Number(m[3]),
    hour: Number(m[4]), minute: Number(m[5]), second: Number(m[6]), millisecond,
  };
  // A `Z` value's fields are UTC, not camera wall clock. With a zone, shift the
  // wall clock that instant shows there.
  const start = timeZone && offset === 'Z' ? partsAt(partsAsUtcMs(written), timeZone) : written;
  let year = start.year;
  let month0 = start.month - 1;
  let day = start.day;
  const { hour, minute, second } = start;

  // plusYears — clamp the day within the same month of the new year.
  year += off.years;
  day = Math.min(day, daysInMonth(year, month0));
  // plusMonths — carry into years, then clamp the day to the resulting month.
  const totalMonths = month0 + off.months;
  year += Math.floor(totalMonths / 12);
  month0 = ((totalMonths % 12) + 12) % 12;
  day = Math.min(day, daysInMonth(year, month0));

  // plusDays/Hours/Minutes/Seconds — exact durations from the clamped instant.
  const d = new Date(
    Date.UTC(year, month0, day, hour, minute, second) +
      off.days * 86_400_000 +
      off.hours * 3_600_000 +
      off.minutes * 60_000 +
      off.seconds * 1_000,
  );
  d.setUTCMilliseconds(millisecond);
  const shifted = {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    millisecond: d.getUTCMilliseconds(),
  };
  return timeZone
    ? formatCaptureTimestamp(shifted, timeZone, fraction.slice(3))
    : formatCaptureTimestampWithOffset(shifted, offset === 'Z' || !offset ? '+00:00' : offset, fraction.slice(3));
}

/** Resolve the corrected timestamp for one image: per-image override wins over the upload offset. */
export function correctedTimestamp(
  original: string,
  offset: TimeOffset | null,
  override: string | null,
  timeZone?: string,
): string {
  if (override) return override;
  if (offset) return shiftTimestamp(original, offset, timeZone);
  return original;
}

// --- Offset-bearing capture timestamps -------------------------------------

export type CaptureTimestampParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
};

const CAPTURE_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,6}))?(Z|[+-]\d{2}:?\d{2})?$/;

// Other tools may write microseconds. Milliseconds drive the arithmetic; the
// digits past them (`subMillisecond`) are carried through to the output as-is.
function parseCaptureTimestamp(
  value: string,
): { parts: CaptureTimestampParts; offset: string | null; subMillisecond: string } | null {
  const match = CAPTURE_TIMESTAMP_RE.exec(value.trim());
  if (!match) return null;
  const [, year, month, day, hour, minute, second = '0', fraction = '', offset = null] = match;
  const parts: CaptureTimestampParts = {
    year: Number(year),
    month: Number(month),
    day: Number(day),
    hour: Number(hour),
    minute: Number(minute),
    second: Number(second),
    millisecond: Number(fraction.slice(0, 3).padEnd(3, '0') || 0),
  };
  if (offset) {
    const normalized = offset === 'Z' ? '+00:00' : offset.replace(/^([+-]\d{2})(\d{2})$/, '$1:$2');
    const offsetMatch = /^([+-])(\d{2}):(\d{2})$/.exec(normalized);
    if (!offsetMatch || Number(offsetMatch[2]) > 23 || Number(offsetMatch[3]) > 59) return null;
  }
  const probe = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  if (
    parts.month < 1 || parts.month > 12 ||
    parts.day < 1 || parts.day > 31 ||
    parts.hour > 23 || parts.minute > 59 || parts.second > 59 ||
    probe.getUTCFullYear() !== parts.year ||
    probe.getUTCMonth() !== parts.month - 1 ||
    probe.getUTCDate() !== parts.day
  ) return null;
  return { parts, offset, subMillisecond: fraction.slice(3) };
}

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

function partsAt(instantMs: number, timeZone: string): CaptureTimestampParts {
  const map: Record<string, number> = {};
  let formatter = zoneFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    zoneFormatters.set(timeZone, formatter);
  }
  for (const part of formatter.formatToParts(new Date(instantMs))) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour,
    minute: map.minute,
    second: map.second,
    millisecond: new Date(instantMs).getUTCMilliseconds(),
  };
}

function partsAsUtcMs(parts: CaptureTimestampParts): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, parts.millisecond);
}

function offsetMinutesFor(parts: CaptureTimestampParts, timeZone: string): number {
  let guess = partsAsUtcMs(parts);
  for (let i = 0; i < 3; i += 1) {
    const shown = partsAt(guess, timeZone);
    guess -= partsAsUtcMs(shown) - partsAsUtcMs(parts);
  }
  return Math.round((partsAsUtcMs(parts) - guess) / 60_000);
}

function offsetText(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const absolute = Math.abs(minutes);
  return `${sign}${String(Math.floor(absolute / 60)).padStart(2, '0')}:${String(absolute % 60).padStart(2, '0')}`;
}

function sameParts(a: CaptureTimestampParts, b: CaptureTimestampParts): boolean {
  return a.year === b.year && a.month === b.month && a.day === b.day &&
    a.hour === b.hour && a.minute === b.minute && a.second === b.second;
}

function localPartsAndOffset(parts: CaptureTimestampParts, timeZone: string): { parts: CaptureTimestampParts; offset: number } {
  const offset = offsetMinutesFor(parts, timeZone);
  const instant = partsAsUtcMs(parts) - offset * 60_000;
  const shown = partsAt(instant, timeZone);
  // A spring-forward wall-clock value does not exist. Move it through the gap
  // to the first valid local time so the emitted timestamp names its instant.
  if (!sameParts(shown, parts)) {
    const delta = partsAsUtcMs(shown) - partsAsUtcMs(parts);
    if (delta > 0) {
      const corrected = partsAt(instant, timeZone);
      return { parts: corrected, offset: offsetMinutesFor(corrected, timeZone) };
    }
  }
  return { parts, offset };
}

function formatCaptureTimestamp(parts: CaptureTimestampParts, timeZone: string, subMillisecond = ''): string {
  const resolved = localPartsAndOffset(parts, timeZone);
  parts = resolved.parts;
  return (
    `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}T` +
    `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}:${String(parts.second).padStart(2, '0')}.` +
    `${String(parts.millisecond).padStart(3, '0')}${subMillisecond}${offsetText(resolved.offset)}`
  );
}

function formatCaptureTimestampWithOffset(parts: CaptureTimestampParts, offset: string, subMillisecond = ''): string {
  const normalized = offset === 'Z' ? '+00:00' : offset.includes(':') ? offset : `${offset.slice(0, 3)}:${offset.slice(3)}`;
  return (
    `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}T` +
    `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}:${String(parts.second).padStart(2, '0')}.` +
    `${String(parts.millisecond).padStart(3, '0')}${subMillisecond}${normalized}`
  );
}

/** Normalize a user or legacy timestamp to the canonical offset-bearing form. */
export function normalizeCaptureTimestamp(value: string): string {
  const parsed = parseCaptureTimestamp(value);
  if (!parsed) throw new Error(`Invalid capture timestamp: ${value}`);
  return formatCaptureTimestampWithOffset(parsed.parts, parsed.offset ?? '+00:00', parsed.subMillisecond);
}

/** Interpret a naive camera wall-clock timestamp in an IANA zone. */
export function captureTimestampInZone(naive: string, timeZone: string): string {
  const parsed = parseCaptureTimestamp(naive);
  if (!parsed) throw new Error(`Invalid capture timestamp: ${naive}`);
  return formatCaptureTimestamp(parsed.parts, timeZone, parsed.subMillisecond);
}

/** Reinterpret a capture timestamp's wall-clock value in another IANA zone. */
export function rebaseCaptureTimestamp(
  value: string,
  fromTimeZone: string | undefined,
  toTimeZone: string,
): string {
  const parsed = parseCaptureTimestamp(value);
  if (!parsed) throw new Error(`Invalid capture timestamp: ${value}`);
  let parts = parsed.parts;
  // Legacy files have two forms: naïve values already contain the camera's
  // local wall-clock fields, while older full-ISO values ended in `Z` and need
  // their original wall-clock components recovered through the old location.
  if (parsed.offset === 'Z') {
    if (fromTimeZone) {
      const instant = Date.parse(value.endsWith('Z') ? value : `${value}Z`);
      if (!Number.isNaN(instant)) parts = partsAt(instant, fromTimeZone);
    }
  }
  return formatCaptureTimestamp(parts, toTimeZone, parsed.subMillisecond);
}

/** Format an instant as a local `YYYY-MM-DD HH:mm:ss` string with a 24-hour clock. */
export function formatDateTime24(value: Date | string, timeZone?: string): string {
  const date = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return 'unknown date';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const byType = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${byType.year}-${byType.month}-${byType.day} ${byType.hour}:${byType.minute}:${byType.second}`;
}

// --- Validators ------------------------------------------------------------

/**
 * Coordinate sanity check. Latitude/longitude are easy to transpose, so a
 * latitude outside [-90, 90] that *would* be valid as a longitude is flagged
 * specifically. Returns a human reason, or null when both are in range.
 */
export function validateCoordinates(latitude: number, longitude: number): string | null {
  const latOk = latitude >= -90 && latitude <= 90;
  const lngOk = longitude >= -180 && longitude <= 180;
  if (latOk && lngOk) return null;
  if (!latOk && Math.abs(latitude) <= 180 && Math.abs(longitude) <= 90) {
    return 'latitude/longitude look transposed';
  }
  if (!latOk) return `latitude ${latitude} out of [-90, 90]`;
  return `longitude ${longitude} out of [-180, 180]`;
}

/** Assert a parsed CSV has the expected fixed column count on every row. */
export function validateColumnCount(rows: string[][], expected: number): string | null {
  const bad = rows.findIndex((r) => r.length !== expected);
  if (bad === -1) return null;
  return `row ${bad} has ${rows[bad].length} columns, expected ${expected}`;
}
