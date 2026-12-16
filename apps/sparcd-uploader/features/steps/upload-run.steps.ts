import { Given, When, Then, expect } from './fixtures';
import type { App } from './app';
import { FOLDER, manyJpegs, publishableBatch, sameNameSubfolderBatch, slowPublishableBatch, standardBatch } from './batches';
import { FAILING_FILE, rescanFromUpload, writtenBody, writtenCsvRows } from './helpers';
import { BUCKET_A, COLLECTION_A_NAME, UUID_A } from './fixtures-data';

const UPLOADS_PREFIX = `Collections/${UUID_A}/Uploads/`;
const METADATA_NAMES = [
  'deployments.csv',
  'media.csv',
  'observations.csv',
  'UploadMeta.json',
  'UploadComplete.json',
];

const mediaPuts = (app: App) =>
  app.s3.puts.filter((p) => !METADATA_NAMES.some((n) => p.key.endsWith(n)));

function holdFirstMediaPut(app: App): void {
  let held = false;
  app.s3.holdPut = (_bucket, key) => {
    if (held || METADATA_NAMES.some((n) => key.endsWith(n))) return false;
    held = true;
    return true;
  };
}

Given(
  'a batch has a collection, a deployment, an uploader identity and capture times',
  async ({ app }) => {
    await app.connect();
    await app.dropFolder(publishableBatch());
    await expect(app.fileListToggle()).toBeVisible();
  },
);

Given('the New upload section is showing the Upload step', async ({ app }) => {
  await app.walkToUploadStep({ uploader: 'Ada Lovelace', description: 'July retrieval' });
});

// --- where the batch goes --------------------------------------------------

Then('it names the collection, the location with its id, and the chosen folder', async ({ app }) => {
  const rows = await app.page.locator('dl > div').evaluateAll((divs) =>
    divs.map((d) => [d.querySelector('dt')?.textContent, (d.querySelector('dd') as HTMLElement | null)?.innerText]),
  );
  expect(rows).toEqual([
    ['Collection', `${COLLECTION_A_NAME} (${UUID_A})`],
    // Names repeat across the registry, so the id rides along as in the picker.
    ['Location', 'Bear Canyon\nBEAR1'],
    ['Source folder', FOLDER],
    ['Timezone', 'America/Phoenix'],
    ['Mountain range', 'Santa Catalina Mountains'],
    ['Date collected', '2026-10-01'],
  ]);
});

Then('no storage path is shown', async ({ app }) => {
  await expect(app.page.getByText(/Collections\//)).toHaveCount(0);
});

// --- collapsed disclosures (#494) -------------------------------------------

const commentsControl = (app: App) => app.page.getByRole('button', { name: 'Comments', exact: true });
const advancedControl = (app: App) => app.page.getByRole('button', { name: 'Advanced', exact: true });
// Optional notes appear only inside the Comments disclosure on Upload.
const commentsPanel = (app: App) => commentsControl(app).locator('..');

Then('the Comments control is collapsed', async ({ app }) => {
  await expect(commentsControl(app)).toHaveAttribute('aria-expanded', 'false');
  await expect(commentsPanel(app)).not.toContainText('July retrieval');
  await expect(app.page.getByLabel('Generated upload comment', { exact: true })).not.toContainText('July retrieval');
  await expect(app.page.getByText('July retrieval', { exact: true })).toHaveCount(0);
});

When('"Comments" is chosen', async ({ app }) => {
  await commentsControl(app).click();
});

Then('the comments are shown', async ({ app }) => {
  await expect(commentsPanel(app)).toContainText('July retrieval');
});

Given('the upload has no comments', async ({ app }) => {
  await app.page.getByRole('button', { name: 'Back', exact: true }).click();
  await app.setDescription('');
  await app.continueToUpload();
});

Then('there is no Comments control', async ({ app }) => {
  await expect(commentsControl(app)).toHaveCount(0);
});

Then('the "Test the upload" option is tucked under a collapsed Advanced control', async ({ app }) => {
  await expect(app.page.getByLabel('Test the upload, nothing is written')).toHaveCount(0);
  await expect(advancedControl(app)).toHaveAttribute('aria-expanded', 'false');
});

When('"Advanced" is chosen', async ({ app }) => {
  await advancedControl(app).click();
});

Then('the "Test the upload" option becomes available', async ({ app }) => {
  await expect(app.page.getByLabel('Test the upload, nothing is written')).toBeVisible();
});

// --- dry run ---------------------------------------------------------------

Given('the upload has not been started', async ({ app }) => {
  await expect(app.page.getByRole('button', { name: /^Start (dry run|upload)$/ })).toBeVisible();
  expect(app.s3.puts).toHaveLength(0);
});

Then(
  'the ready status explains itself on hover and keyboard focus',
  async ({ app }) => {
    const pill = app.page.getByRole('status', { name: /^Upload status:/ });
    const tooltip = app.page.locator('[role="tooltip"]');
    await expect(pill).toContainText('ready');
    await expect(pill).toHaveAttribute('aria-describedby', await tooltip.getAttribute('id'));
    await pill.hover();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveText(
      'Ready to start an upload; no upload is currently in progress',
    );
    await app.page.mouse.move(0, 0);
    await pill.focus();
    await expect(tooltip).toBeVisible();
  },
);

Then(
  'the complete status explains itself on hover and keyboard focus',
  async ({ app }) => {
    const pill = app.page.getByRole('status', { name: /^Upload status:/ });
    const tooltip = app.page.locator('[role="tooltip"]');
    await expect(pill).toContainText('complete');
    await pill.hover();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveText('Upload complete');
    await app.page.mouse.move(0, 0);
    await pill.focus();
    await expect(tooltip).toBeVisible();
  },
);

Then('the completion dialog states the file count and collection ID', async ({ app }) => {
  const dialog = app.page.getByRole('dialog', { name: 'Upload complete' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(`Published 4 files to ${UUID_A}`);
});

Then('dismissing it closes the dialog', async ({ app }) => {
  await app.page.getByRole('button', { name: 'OK' }).click();
  await expect(app.page.getByRole('dialog', { name: 'Upload complete' })).toHaveCount(0);
});

async function expectDryRunPill(app: App): Promise<void> {
  const pill = app.page.getByRole('status', { name: /^Upload status:/ });
  const tooltip = app.page.locator('[role="tooltip"]');
  await expect(pill).toContainText('dry-run');
  await pill.hover();
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toHaveText('Dry run — nothing is written to S3');
  await app.page.mouse.move(0, 0);
  await pill.focus();
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toHaveText('Dry run — nothing is written to S3');
}

Then('dry run is switched off by default', async ({ app }) => {
  await expect((await app.dryRunCheckbox())).not.toBeChecked();
  await expect(app.page.getByRole('button', { name: 'Start upload' })).toBeVisible();
});

When('the browser reports offline before upload', async ({ app }) => {
  await app.page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    window.dispatchEvent(new Event('offline'));
  });
});

Then('the paused offline status message is shown and real upload is disabled', async ({ app }) => {
  const status = app.page.locator('#upload-connectivity-status');
  await expect(
    status.getByText('Offline — uploads are paused; dry runs remain available', { exact: true }),
  ).toBeVisible();
  const start = app.page.getByRole('button', { name: 'Start upload' });
  await expect(start).toBeDisabled();
  await expect(start).toHaveAttribute('aria-describedby', 'upload-connectivity-status');
  await expect(start).toHaveAttribute('title', "You're offline — reconnect or choose Try upload anyway");
  await expect(app.page.getByRole('button', { name: 'Try upload anyway', exact: true })).toBeVisible();
});

When('the operator allows a real upload while offline', async ({ app }) => {
  await app.page.getByRole('button', { name: 'Try upload anyway', exact: true }).click();
});

Then('real upload is enabled with the offline opt-in status message', async ({ app }) => {
  await expect(app.page.getByRole('button', { name: 'Start upload' })).toBeEnabled();
  await expect(
    app.page
      .locator('#upload-connectivity-status')
      .getByText('Offline — you can try an upload; the browser’s offline signal may be stale', { exact: true }),
  ).toBeVisible();
});

Then('dry run remains available while offline', async ({ app }) => {
  await expect((await app.dryRunCheckbox())).toBeEnabled();
  await (await app.dryRunCheckbox()).check();
  await expect(app.page.getByRole('button', { name: 'Start dry run' })).toBeEnabled();
  await (await app.dryRunCheckbox()).uncheck();
});

Then('the retry action is disabled while offline', async ({ app }) => {
  await expect(app.page.getByRole('button', { name: 'Retry failed files' })).toBeDisabled();
  await expect(app.page.getByRole('button', { name: 'Try upload anyway', exact: true })).toBeVisible();
});

Then('History Resume is disabled while offline', async ({ app }) => {
  await expect(app.page.getByRole('button', { name: 'Resume upload', exact: true })).toBeDisabled();
  await expect(app.page.getByRole('button', { name: 'Try resume anyway' })).toBeVisible();
});

Then('History Resume is enabled after reconnecting', async ({ app }) => {
  await expect(app.page.getByRole('button', { name: 'Resume upload', exact: true })).toBeEnabled();
});

When('the browser reports online again', async ({ app }) => {
  await app.page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    window.dispatchEvent(new Event('online'));
  });
});

Then('the online status message is shown and real upload is enabled', async ({ app }) => {
  await expect(
    app.page
      .locator('#upload-connectivity-status')
      .getByText('Online — uploads to the server can proceed', { exact: true }),
  ).toBeVisible();
  await expect(app.page.getByRole('button', { name: 'Start upload' })).toBeEnabled();
  await expect(app.page.getByRole('button', { name: 'Start upload' })).not.toHaveAttribute('aria-describedby', 'upload-connectivity-status');
});

When('the operator opts into a dry run', async ({ app }) => {
  await (await app.dryRunCheckbox()).check();
});

When('the dry run is started', async ({ app }) => {
  await app.startRun();
});

Then(
  'the title-bar pill and tooltip show dry-run while blobs are processing and after completion',
  async ({ app }) => {
    // The held inspection result keeps the streaming queue open, so
    // "uploading" deterministically means the dry run is in its blobs phase.
    await app.waitForRunPhase('uploading');
    await expectDryRunPill(app);
    await app.releaseHeldInspect();
    await app.waitForRunPhase('done');
    await expectDryRunPill(app);
  },
);

Then(
  'starting it lists every object that would be written, with its size and fingerprint',
  async ({ app }) => {
    await app.startRun();
    await app.waitForRunPhase('done');
    const log = await app.logText();
    for (const name of ['IMG_0001.JPG', 'IMG_0002.JPG', 'IMG_0003.JPG', 'BIG_CLIP.MP4']) {
      expect(log).toMatch(new RegExp(`PUT ${BUCKET_A}/${UPLOADS_PREFIX}[^\\s]*${name} \\(\\d+ B, sha256 [0-9a-f]{12}…\\)`));
    }
    for (const name of METADATA_NAMES) expect(log).toContain(`/${name} (`);
  },
);

Then('nothing is written to storage', async ({ app }) => {
  expect(app.s3.puts).toHaveLength(0);
  expect(app.s3.multipart.size).toBe(0);
});

Then('the run is not recorded in History', async ({ app }) => {
  expect(await app.readBatchRecords()).toHaveLength(0);
  await app.gotoSection('History');
  await expect(app.page.getByText('No uploads yet')).toBeVisible();
});

Then('the admin setup guidance note is not visible', async ({ app }) => {
  await expect(app.page.getByText(/Upload failed.*administrator/)).toHaveCount(0);
});

Then('the admin setup guidance note is shown with the collection ID', async ({ app }) => {
  const note = app.page.getByText(/Upload failed.*administrator/);
  await expect(note).toBeVisible();
  await expect(note).toContainText('CORS policy');
  await expect(note).toContainText('PUT, HEAD');
  await expect(note).toContainText(`Collection ID: ${UUID_A}`);
});

// --- a complete real upload ------------------------------------------------

When('a real upload is started and completes', async ({ app }) => {
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await app.waitForRunPhase('done');
});

When('a real upload completes without dismissing its confirmation', async ({ app }) => {
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await expect(app.runPhase()).toHaveText('done', { timeout: 60_000 });
});

Then(
  'every media file of the batch is stored under a single upload folder in the chosen collection',
  async ({ app }) => {
    const keys = mediaPuts(app).map((p) => p.key);
    expect(keys).toHaveLength(4);
    const folders = new Set(keys.map((k) => k.slice(0, k.indexOf('/', UPLOADS_PREFIX.length) + 1)));
    expect(folders.size).toBe(1);
    expect([...folders][0]).toMatch(new RegExp(`^${UPLOADS_PREFIX}`));
    for (const p of app.s3.puts) expect(p.bucket).toBe(BUCKET_A);
  },
);

Then("the folder is named for the moment of upload and the uploader's identity", async ({ app }) => {
  const key = mediaPuts(app)[0].key;
  const folder = key.slice(UPLOADS_PREFIX.length).split('/')[0];
  expect(folder).toMatch(/^\d{4}\.\d{2}\.\d{2}\.\d{2}\.\d{2}\.\d{2}_ada-lovelace$/);
});

Then("each stored object's path is the one recorded for it in the media table", async ({ app }) => {
  const rows = writtenCsvRows(app, 'media.csv');
  const recorded = rows.map((r) => r[5]).sort();
  const stored = mediaPuts(app).map((p) => p.key).sort();
  expect(recorded).toEqual(stored);
  for (const row of rows) expect(row[0]).toBe(row[5]); // media_id == file_path
});

// --- verification ----------------------------------------------------------

When('a file has been uploaded', async ({ app }) => {
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await app.waitForRunPhase('done');
});

Then(
  'the tool lists the upload folder and confirms every object is stored at its recorded size',
  async ({ app }) => {
    const puts = mediaPuts(app);
    // `Collections/<uuid>/Uploads/<stamp>_<user>/` — the whole batch in one pass,
    // not the per-file subfolders underneath it.
    const folder = puts[0].key.split('/').slice(0, 4).join('/');
    expect(app.s3.lists).toContain(`${puts[0].bucket}/${folder}/`);
    await expect
      .poll(() => app.logText())
      .toContain(`final review: all ${puts.length} objects confirmed`);
  },
);

Then(
  'a few of the stored objects are re-read to confirm storage kept their recorded fingerprint',
  async ({ app }) => {
    const puts = mediaPuts(app);
    // The listing carries the size but not the fingerprint, so a sample is
    // re-read for it — a sample, not every object.
    const reread = puts.filter((p) => app.s3.heads.includes(`${p.bucket}/${p.key}`));
    expect(reread.length).toBeGreaterThan(0);
    expect(reread.length).toBeLessThan(puts.length);
  },
);

// A fresh scenario's batch (Background's publishableBatch) already carries
// IMG_0002.JPG — no need to go back and rescan it. #477 closed that path
// anyway: Back is unavailable once a real run has started, so these two can
// no longer chain a second attempt onto the first run the way they used to.

When(
  'a real upload runs against storage that quietly truncates one object after it lands',
  async ({ app }) => {
    // The listing then reports a size the metadata does not claim.
    app.s3.afterPut = (_bucket, key, obj) => {
      if (key.endsWith('IMG_0002.JPG')) obj.body = obj.body.subarray(0, 1);
    };
    app.notes.metadataBefore = app.s3.puts.filter((p) => METADATA_NAMES.some((n) => p.key.endsWith(n))).length;
    await (await app.dryRunCheckbox()).uncheck();
    await app.startRun();
    await expect(app.page.getByText(/final review: size mismatch/).first()).toBeVisible({ timeout: 60_000 });
  },
);

When(
  'a real upload runs against storage that drops the sha256 digest for every object',
  async ({ app }) => {
    // Simulates a path that accepts the upload but loses or never returns the
    // digest header.
    app.s3.afterPut = (_bucket, key, obj) => {
      if (!METADATA_NAMES.some((n) => key.endsWith(n))) delete obj.meta['sha256'];
    };
    app.notes.metadataBefore = app.s3.puts.filter((p) => METADATA_NAMES.some((n) => p.key.endsWith(n))).length;
    await (await app.dryRunCheckbox()).uncheck();
    await app.startRun();
    await expect(app.page.getByText(/final review: digest contract broken/).first()).toBeVisible({ timeout: 60_000 });
  },
);

Then('that object is treated as a failure of that file, not as a success', async ({ app }) => {
  const rows = await app.page.locator('div[data-index]').allTextContents();
  const mismatched = rows.find((r) => r.includes('IMG_0002.JPG'))!;
  expect(mismatched).not.toContain('done');
});

Then('the run is reported as partial', async ({ app }) => {
  await expect(app.runPhase()).toHaveText('partial');
});

Then('no metadata is published for the batch', async ({ app }) => {
  expect(
    app.s3.puts.filter((p) => METADATA_NAMES.some((n) => p.key.endsWith(n))).length,
  ).toBe(app.notes.metadataBefore as number);
});

// --- streaming past Inspect ------------------------------------------------

Given('some files are still being examined', async ({ app }) => {
  await app.holdInspect('BIG_CLIP.MP4');
  await app.rescanFromUploadStep();
  await expect(app.page.getByText(/still being inspected/)).toBeVisible();
});

When('the upload is started', async ({ app }) => {
  await (await app.dryRunCheckbox()).uncheck();
  app.notes.putsAtStart = app.s3.puts.length;
  await app.startRun();
});

Then('files that have already been examined start uploading immediately', async ({ app }) => {
  await expect.poll(() => mediaPuts(app).length, { timeout: 30_000 }).toBeGreaterThanOrEqual(3);
  expect(app.s3.puts.every((p) => !p.key.endsWith('BIG_CLIP.MP4'))).toBe(true);
  await app.releaseHeldInspect();
});

Then("each remaining file starts as soon as its own examination finishes", async ({ app }) => {
  await expect.poll(() => mediaPuts(app).length, { timeout: 60_000 }).toBe(4);
  expect(mediaPuts(app).some((p) => p.key.endsWith('BIG_CLIP.MP4'))).toBe(true);
});

Then('the tool reports how many files are still being examined', async ({ app }) => {
  await app.waitForRunPhase('done');
  // The note is gone once every file has been examined.
  await expect(app.page.getByText(/still being inspected/)).toHaveCount(0);
});

// --- streaming survives navigation -----------------------------------------

Given('a streaming run has started with one file still being examined', async ({ app }) => {
  await app.holdInspect('BIG_CLIP.MP4');
  await app.rescanFromUploadStep();
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
});

When('the user navigates to the History section', async ({ app }) => {
  await app.gotoSection('History');
});

When('the held file finishes being examined', async ({ app }) => {
  await app.releaseHeldInspect();
  // Stay on History until the held result has crossed the module-level bridge
  // and uploaded. Returning sooner could remount Upload before onFilesReady
  // fires, allowing the old component-scoped bridge to pass this scenario.
  await expect(
    app.page.locator('nav[aria-label="Sections"]').getByRole('button', { name: 'History' }),
  ).toHaveAttribute('aria-current', 'page');
  await expect.poll(() => app.s3.puts.some((p) => p.key.endsWith('BIG_CLIP.MP4'))).toBe(true);
});

When('the user returns to the New upload section', async ({ app }) => {
  await app.gotoSection('New upload');
});

Then('the run completes successfully', async ({ app }) => {
  await app.waitForRunPhase('done');
});

// --- publish ordering ------------------------------------------------------

Given('a real upload is running', async ({ app }) => {
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
});

Then(
  'the metadata files are written only after every file in the batch has been stored and verified',
  async ({ app }) => {
    await app.waitForRunPhase('done');
    const keys = app.s3.puts.map((p) => p.key);
    const firstMetadata = keys.findIndex((k) => METADATA_NAMES.some((n) => k.endsWith(n)));
    expect(firstMetadata).toBe(4); // the four media objects come first
    // …and the listing that confirms them runs before any metadata is written.
    await expect.poll(() => app.logText()).toContain('final review: all 4 objects confirmed');
  },
);

Then(
  'they are written in a fixed order, with the upload metadata file last but one and the completion record last',
  async ({ app }) => {
    const tail = app.s3.puts.slice(4).map((p) => p.key.split('/').pop());
    expect(tail).toEqual(METADATA_NAMES);
  },
);

// --- partial runs ----------------------------------------------------------

Given('a real upload in which some files failed after their retries', async ({ app }) => {
  app.s3.putHooks.push((_b, key) =>
    key.endsWith('IMG_0002.JPG') ? { status: 400, code: 'InvalidRequest', message: 'refused' } : undefined,
  );
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await app.waitForRunPhase('partial', 120_000);
});

Then('no metadata files are written', async ({ app }) => {
  expect(app.s3.puts.some((p) => METADATA_NAMES.some((n) => p.key.endsWith(n)))).toBe(false);
});

Then('the run is reported as partial, stating how many files failed', async ({ app }) => {
  await expect(app.runPhase()).toHaveText('partial');
  await expect(app.page.getByText(/1 of 4 files failed to upload/)).toBeVisible();
});

Then(
  'the tool states that the upload is not yet visible and can be completed by retrying the failed files',
  async ({ app }) => {
    await expect(
      app.page.getByText(/Metadata was not published, so this upload is not yet visible; retry the failed files to complete it\./),
    ).toBeVisible();
    await expect(app.page.getByRole('button', { name: 'Retry failed files' })).toBeVisible();
  },
);

// --- abandoned runs --------------------------------------------------------

Given('a real upload that was cancelled or ended in failure', async ({ app }) => {
  holdFirstMediaPut(app);
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await expect.poll(() => app.s3.puts.length, { timeout: 30_000 }).toBeGreaterThan(0);
  await app.page.getByRole('button', { name: 'Cancel' }).click();
  await expect(app.page.getByText('cancelled').first()).toBeVisible();
});

Then('no upload metadata file was written for it', async ({ app }) => {
  expect(app.s3.puts.some((p) => p.key.endsWith('UploadMeta.json'))).toBe(false);
});

Then('nothing reading the collection sees a new upload there', async ({ app }) => {
  await app.gotoSection('History');
  await app.publishedCollectionSelect().selectOption({ label: COLLECTION_A_NAME });
  const cards = app.page.locator('ul li').filter({ hasText: 'Edit description' });
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText('priorperson');
});

// --- untagged batches ------------------------------------------------------

When('a batch is published', async ({ app }) => {
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await app.waitForRunPhase('done');
});

Then('a placeholder observations table is written alongside the media table', async ({ app }) => {
  const obsRows = writtenCsvRows(app, 'observations.csv');
  expect(obsRows).toHaveLength(4);
  for (const row of obsRows) expect(row[5]).toBe('blank'); // observationType col
  expect(writtenCsvRows(app, 'media.csv')).toHaveLength(4);
});

Then('the upload metadata records that none of its images carry a species', async ({ app }) => {
  const meta = JSON.parse(app.s3.puts.find((p) => p.key.endsWith('UploadMeta.json'))!.body);
  expect(meta.imagesWithSpecies).toBe(0);
  expect(meta.imageCount).toBe(4);
});

Then(
  "each blank row's observation ID is the path-relative filename followed by \":0\"",
  async ({ app }) => {
    const obsRows = writtenCsvRows(app, 'observations.csv');
    for (const row of obsRows) expect(row[0]).toMatch(/.+:0$/);
  },
);

// Java parses these columns as numbers and throws on a blank one.
Then('the Java app can read every row of the observations table', async ({ app }) => {
  for (const row of writtenCsvRows(app, 'observations.csv')) {
    expect([row[9], row[10], row[18]]).toEqual(['0', '0', '1.0']);
  }
});

Given(
  'a batch contains two files with the same filename under different subfolders',
  async ({ app }) => {
    await rescanFromUpload(app, sameNameSubfolderBatch());
  },
);

Then(
  "each file's blank row carries a distinct path-scoped observation ID",
  async ({ app }) => {
    const obsRows = writtenCsvRows(app, 'observations.csv');
    expect(obsRows).toHaveLength(2);
    const ids = obsRows.map((r) => r[0]);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/:0$/);
    expect(ids).toContain(`${FOLDER}/cam1/IMG_0001.JPG:0`);
    expect(ids).toContain(`${FOLDER}/cam2/IMG_0001.JPG:0`);
  },
);

// --- progress reporting ----------------------------------------------------

Given('a run is in progress', async ({ app }) => {
  app.s3.putDelayMs = 1000;
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await expect(app.runPhase()).toHaveText('uploading');
});

Then('each file shows its own state and percentage', async ({ app }) => {
  const states = await app.page.locator('div[data-index] span.text-right').allTextContents();
  expect(states.length).toBeGreaterThan(0);
  expect(states.some((s) => /^\d+%$/.test(s) || ['pending', 'done', 'inspecting'].includes(s))).toBe(true);
});

Then(
  'the batch shows bytes uploaded against the total, and counts of complete, newly uploaded, verified existing and failed files',
  async ({ app }) => {
    await expect(app.page.getByText(/[\d.]+ (B|KB|MB|GB) \/ [\d.]+ (B|KB|MB|GB)/)).toBeVisible();
    await expect(app.page.getByText(/\d+ complete/)).toBeVisible();
  },
);

Then(
  'the run log records each retry, each warning and each metadata write',
  async ({ app }) => {
    await app.waitForRunPhase('done', 120_000);
    const log = await app.logText();
    for (const name of METADATA_NAMES) expect(log).toContain(`/${name}`);
    expect(log).toContain('wrote ');
    // A successful blob write is deliberately not logged in a wet run.
    expect(log).not.toContain('IMG_0001.JPG');
  },
);

// --- concurrency -----------------------------------------------------------

Then('the number of parallel uploads is chosen automatically by default', async ({ app }) => {
  await app.gotoSection('Settings');
  await app.page.getByText('Advanced', { exact: true }).click();
  await expect(app.concurrencyModeRadio('Adaptive (default)')).toBeChecked();
  await expect(app.laneSlider()).toHaveCount(0);
  await app.gotoSection('New upload');
});

Then('it can be pinned to a number between 4 and 32', async ({ app }) => {
  // #494 removed the Upload step's own copy of this control — check it in
  // Settings, the only place it lives now, instead of relying on
  // pinConcurrency's own navigate-back-to-Upload side effect.
  await app.gotoSection('Settings');
  await app.page.getByText('Advanced', { exact: true }).click();
  await app.concurrencyModeRadio('Manual').check();
  const slider = app.laneSlider();
  await expect(slider).toHaveAttribute('min', '4');
  await expect(slider).toHaveAttribute('max', '32');
  await slider.fill('12');
  await expect(slider).toHaveValue('12');
  await app.gotoSection('New upload');
});

Then('a pinned number defaults to 8', async ({ app }) => {
  // A fresh tab starts from the shipped defaults, so this reads the default
  // lane count rather than the 12 the previous step pinned in this session.
  await app.reopenInNewTab();
  await expect(app.connectForm()).toBeVisible();
  await app.fillConnection();
  await app.page.getByRole('button', { name: 'Connect', exact: true }).click();
  // Connecting now awaits a credential probe (#589) before the workspace
  // appears — dropFolder's DOM evaluate has no actionability auto-wait of
  // its own, unlike a Locator click, so it needs this explicit beat.
  await expect(app.page.getByRole('button', { name: 'Logout' })).toBeVisible();
  await app.dropFolder(standardBatch());
  await app.waitForInspected();
  await app.walkToUploadStep();
  await app.gotoSection('Settings');
  await app.page.getByText('Advanced', { exact: true }).click();
  await app.concurrencyModeRadio('Manual').check();
  await expect(app.laneSlider()).toHaveValue('8');
  await app.gotoSection('New upload');
});

Then('a pinned number can be changed while a run is in progress', async ({ app }) => {
  app.s3.putDelayMs = 1000;
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await expect(app.runPhase()).toHaveText('uploading');
  await expect((await app.dryRunCheckbox())).toBeDisabled();
  // The lane pool re-reads the setting on every pull, and the run survives
  // section navigation, so Settings' slider stays live and adjustable from
  // anywhere while a run is going — unlike the run options, which are locked
  // once bytes are moving.
  await app.gotoSection('Settings');
  await app.page.getByText('Advanced', { exact: true }).click();
  await expect(app.laneSlider()).toBeEnabled();
  await app.laneSlider().fill('6');
  await expect(app.laneSlider()).toHaveValue('6');
  await app.gotoSection('New upload');
  await app.waitForRunPhase('done', 120_000);
});

// --- retries and hard failures ---------------------------------------------

Given(
  "a file's upload fails with a network error, a server error or a clock-skew rejection",
  async ({ app }) => {
    app.s3.putHooks.push((_b, key) =>
      key.endsWith('IMG_0002.JPG')
        ? { status: 503, code: 'ServiceUnavailable', message: 'try later' }
        : undefined,
    );
    await (await app.dryRunCheckbox()).uncheck();
    await app.startRun();
    await app.waitForRunPhase('partial', 120_000);
  },
);

Then('it is retried up to five attempts with an increasing, randomized delay', async ({ app }) => {
  const log = await app.logText();
  for (const attempt of [2, 3, 4, 5]) {
    expect(log).toMatch(new RegExp(`retry [^\\s]*IMG_0002\\.JPG \\(attempt ${attempt}\\) after \\d+ms`));
  }
  expect(log).not.toContain('(attempt 6)');
  const delays = [...log.matchAll(/after (\d+)ms/g)].map((m) => Number(m[1]));
  expect(delays).toHaveLength(4);
  expect(Math.max(...delays)).toBeGreaterThan(Math.min(...delays));
});

Then('the retry is recorded in the run log', async ({ app }) => {
  expect(await app.logText()).toContain('retry');
  expect(await app.logText()).toMatch(/failed [^\s]*IMG_0002\.JPG/);
});

Given(
  'a resumed run is verifying files already stored in a previous session',
  async ({ app }) => {
    app.s3.putDelayMs = 150;
    app.s3.putHooks.push((_bucket, key) =>
      key.endsWith(FAILING_FILE)
        ? { status: 400, code: 'InvalidRequest', message: 'refused' }
        : undefined,
    );
    await (await app.dryRunCheckbox()).uncheck();
    await app.startRun();
    await app.waitForRunPhase('partial', 120_000);
    app.s3.putHooks.length = 0;
    await app.gotoSection('History');
  },
);

When(
  'the storage service returns a transient error for a verify HEAD request',
  async ({ app }) => {
    const attempts = new Map<string, number>();
    app.notes.verifyHeadAttempts = attempts;
    app.s3.headHooks.push((_bucket, key) => {
      if (METADATA_NAMES.some((name) => key.endsWith(name))) return undefined;
      const count = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, count);
      // The AWS SDK consumes its own three-attempt retry budget before the
      // application-level verify retry sees the transient failure.
      return count <= 3
        ? { status: 503, code: 'ServiceUnavailable', message: 'try later' }
        : undefined;
    });
    await app.page.getByRole('button', { name: 'Resume' }).first().click();
    await app.waitForRunPhase('done', 120_000);
  },
);

Then('the verify is retried with the same backoff as a failed upload', async ({ app }) => {
  const attempts = app.notes.verifyHeadAttempts as Map<string, number>;
  expect([...attempts.values()].some((count) => count >= 4)).toBe(true);
  expect(await app.logText()).toMatch(/verify retry .* \(attempt 2\) after \d+ms/);
});

Then('the error is not counted toward the per-run file failure limit', async ({ app }) => {
  await expect(app.runPhase()).toHaveText('done');
  expect(await app.logText()).not.toContain('problem looks systemic');
});

Given('a run pauses because the network is reported offline', async ({ app }) => {
  await rescanFromUpload(app, manyJpegs(1));
  await app.page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  });
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await expect.poll(() => app.logText(), { timeout: 30_000 }).toContain('waiting for network');
});

Then('the run log records the offline wait exactly once', async ({ app }) => {
  const log = await app.logText();
  expect(log.match(/waiting for network/g) ?? []).toHaveLength(1);
});

When('the network returns', async ({ app }) => {
  await app.page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    window.dispatchEvent(new Event('online'));
  });
  await app.waitForRunPhase('done', 120_000);
});

Then('the run log records the recovery exactly once', async ({ app }) => {
  const log = await app.logText();
  expect(log.match(/network back/g) ?? []).toHaveLength(1);
});

Then('no further offline entries appear for that outage', async ({ app }) => {
  const before = await app.logText();
  await app.page.waitForTimeout(250);
  const after = await app.logText();
  expect(after.match(/waiting for network/g) ?? []).toHaveLength(1);
  expect(after).toBe(before);
});

Given("the browser's navigator.onLine flag is stuck reporting offline", async ({ app }) => {
  await app.page.evaluate(() => {
    const state = window as unknown as { offlineClockOffset: number; actualDateNow: () => number };
    state.offlineClockOffset = 0;
    state.actualDateNow = Date.now.bind(Date);
    Date.now = () => state.actualDateNow() + state.offlineClockOffset;
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
  });
});

Given('ordinary focus events do not correct the stuck flag', async ({ app }) => {
  expect(await app.page.evaluate(() => navigator.onLine)).toBe(false);
});

When(
  'the run has waited through several poll intervals with no change to the flag',
  async ({ app }) => {
    await (await app.dryRunCheckbox()).uncheck();
    await app.startRun();
    await expect.poll(() => app.logText()).toContain('waiting for network');
    for (let elapsed = 30_000; elapsed <= 90_000; elapsed += 30_000) {
      await app.page.evaluate(() => {
        const state = window as unknown as { offlineClockOffset: number };
        state.offlineClockOffset += 30_000;
        window.dispatchEvent(new Event('focus'));
      });
    }
  },
);

Then('it lets one upload attempt proceed anyway', async ({ app }) => {
  await expect.poll(() => mediaPuts(app).length, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(await app.logText()).toContain('navigator.onLine stuck false');
});

Then('if that attempt succeeds the run completes normally', async ({ app }) => {
  await app.waitForRunPhase('done', 120_000);
  expect(await app.page.evaluate(() => navigator.onLine)).toBe(false);
});

Given("a file's upload is refused for lack of permission", async ({ app }) => {
  await rescanFromUpload(app, manyJpegs(24));
  // Pin the lanes so the abort has files left to skip — adaptive would be free
  // to open enough of them to finish the batch before the 403 lands.
  await app.pinConcurrency(4);
  app.s3.putDelayMs = 40;
  app.s3.putHooks.push((_b, key) =>
    key.endsWith('IMG_0000.JPG') ? { status: 403, code: 'AccessDenied', message: 'Access Denied' } : undefined,
  );
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await app.waitForRunPhase('error', 120_000);
});

Then('the run stops immediately without working through the remaining files', async ({ app }) => {
  expect(mediaPuts(app).length).toBeLessThan(24);
  expect(app.s3.puts.some((p) => METADATA_NAMES.some((n) => p.key.endsWith(n)))).toBe(false);
});

Then('the failure is reported', async ({ app }) => {
  await expect(app.runPhase()).toHaveText('error');
  await expect(app.page.getByText(/Access Denied|AccessDenied|Forbidden|403/).first()).toBeVisible();
});

Given('ten files have failed independently in one run', async ({ app }) => {
  await rescanFromUpload(app, manyJpegs(14));
  app.s3.putHooks.push((_b, key) =>
    key.endsWith('.JPG') ? { status: 400, code: 'InvalidRequest', message: 'nope' } : undefined,
  );
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await app.waitForRunPhase('error', 120_000);
});

Then(
  'the run stops and reports that the problem looks systemic rather than per-file',
  async ({ app }) => {
    await expect(
      app.page.getByText(/aborted after 10 file failures — the problem looks systemic, not per-file/).first(),
    ).toBeVisible();
  },
);

Given(
  'a run aborts systemically while some lanes are waiting for the network',
  async ({ app }) => {
    await rescanFromUpload(app, manyJpegs(4));
    await app.pinConcurrency(4);
    await app.page.evaluate(() => {
      Math.random = () => 1;
    });

    let markOffline!: () => void;
    const offline = new Promise<void>((resolve) => { markOffline = resolve; });
    app.s3.putHooks.push(async (_bucket, key) => {
      if (key.endsWith('IMG_0000.JPG')) {
        await app.page.evaluate(() => {
          Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
        });
        markOffline();
        return { status: 503, code: 'ServiceUnavailable', message: 'try later' };
      }
      if (key.endsWith('IMG_0001.JPG')) {
        await offline;
        // Let the sibling enter retry backoff before this fatal response makes
        // the supervisor abort every lane.
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { status: 403, code: 'AccessDenied', message: 'Access Denied' };
      }
      return undefined;
    });

    app.notes.systemicAbortStartedAt = Date.now();
    await (await app.dryRunCheckbox()).uncheck();
    await app.startRun();
  },
);

Then('the error screen is shown immediately', async ({ app }) => {
  await app.waitForRunPhase('error', 10_000);
  await expect(app.page.getByText(/Access Denied|AccessDenied|Forbidden|403/).first()).toBeVisible();
});

Then(
  'the run does not wait for the network to return before reporting the failure',
  async ({ app }) => {
    expect(Date.now() - (app.notes.systemicAbortStartedAt as number)).toBeLessThan(10_000);
    expect(await app.page.evaluate(() => navigator.onLine)).toBe(false);
  },
);

// --- never overwrite -------------------------------------------------------

Given('an object already exists at a path the run intends to write', async ({ app }) => {
  // Storage already holds something at the key the run is about to claim.
  app.s3.putHooks.push((bucket, key) => {
    if (key.endsWith('IMG_0002.JPG') && !app.s3.has(bucket, key)) {
      app.s3.put(bucket, key, 'someone else was here first');
    }
    return undefined;
  });
});

When('a fresh upload attempts that write', async ({ app }) => {
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await app.waitForRunPhase('error', 120_000);
});

Then('the write is refused rather than replacing the existing object', async ({ app }) => {
  const clash = [...app.s3.objects.entries()].find(([k]) => k.endsWith('IMG_0002.JPG'))!;
  expect(clash[1].body.toString('utf8')).toBe('someone else was here first');
  expect(app.s3.puts.some((p) => p.key.endsWith('IMG_0002.JPG'))).toBe(false);
});

Then('the run reports the failure', async ({ app }) => {
  await expect(app.runPhase()).toHaveText('error');
  await expect(app.page.getByText(/Object already exists at/).first()).toBeVisible();
});

// --- cancelling ------------------------------------------------------------

When('a run is cancelled', async ({ app }) => {
  holdFirstMediaPut(app);
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await expect.poll(() => app.s3.puts.length, { timeout: 30_000 }).toBeGreaterThan(0);
  app.notes.storedAtCancel = app.s3.writtenKeys();
  await app.page.getByRole('button', { name: 'Cancel' }).click();
});

Then('in-flight transfers are abandoned', async ({ app }) => {
  await expect(app.page.getByText('cancelled').first()).toBeVisible();
  const after = app.s3.puts.length;
  await app.page.waitForTimeout(1500);
  expect(app.s3.puts.length).toBe(after);
  expect(app.s3.puts.some((p) => p.key.endsWith('UploadMeta.json'))).toBe(false);
});

Then('the run is reported as cancelled', async ({ app }) => {
  await expect(app.page.getByText('cancelled').first()).toBeVisible();
  await expect(app.runPhase()).toHaveText('error');
});

Then('files already stored remain stored', async ({ app }) => {
  for (const key of app.notes.storedAtCancel as string[]) {
    const [bucket, ...rest] = key.split('/');
    expect(app.s3.has(bucket, rest.join('/'))).toBe(true);
  }
});

// --- guards and the next batch ---------------------------------------------

Then('the Back button is disabled', async ({ app }) => {
  await expect(app.page.getByRole('button', { name: 'Back' })).toBeDisabled();
});

Given('a real upload has completed', async ({ app }) => {
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await app.waitForRunPhase('done');
});

When('"Next batch" is chosen', async ({ app }) => {
  await app.page.getByRole('button', { name: 'Next batch' }).click();
});

Then('the wizard returns to the Choose step with an empty batch', async ({ app }) => {
  await app.expectStep('Choose');
  await expect(app.page.getByText('Drop a folder to upload')).toBeVisible();
  await expect(app.fileListToggle()).toHaveCount(0);
});

Then(
  'the next batch has no collection, deployment, description or timezone selected',
  async ({ app }) => {
    await app.dropFolder(standardBatch());
    await app.waitForInspected();
    await app.continueToAssign();
    await app.waitForCollections();
    await expect(app.collectionTrigger()).toContainText('Select a target collection');
    await expect(app.page.getByText('Select a target collection first.')).toBeVisible();
    await app.collectionTrigger().click();
    await app.page.getByRole('option').filter({ hasText: COLLECTION_A_NAME }).first().click();
    await expect(app.deploymentTrigger()).toContainText('Select a deployment location');
    await expect(app.page.getByPlaceholder('e.g. John Doe')).toHaveValue('Ada Lovelace');
    await expect(
      app.page.getByPlaceholder('Additional notes about this batch.'),
    ).toHaveValue('');
    await expect(app.timeZoneSelect()).toHaveValue('');
    await app.chooseDeployment('Bear Canyon');
    await app.timeZoneSelect().selectOption({ label: 'Select a timezone…' });
    await expect(app.timeZoneSelect()).toHaveValue('');
  },
);

Then('the uploader identity is still filled in', async ({ app }) => {
  await expect(app.page.getByPlaceholder('e.g. John Doe')).toHaveValue('Ada Lovelace');
});

Then('continuing without a timezone is disabled', async ({ app }) => {
  await expect(app.continueButton()).toBeDisabled();
  await expect(app.page.getByRole('status').filter({ hasText: 'Select a timezone first' })).toBeVisible();
  await expect(app.page.locator('#upload-timezone-help')).toContainText(
    'Select a timezone before continuing.',
  );
});

// --- wake lock and preparing phase -------------------------------------------

Given('the browser wake lock API is available in this session', async ({ app }) => {
  await app.page.evaluate(() => {
    (window as unknown as Record<string, unknown>).__wakeLockCount = 0;
    Object.defineProperty(navigator, 'wakeLock', {
      value: {
        request: async (_type: string) => {
          (window as unknown as Record<string, unknown>).__wakeLockCount =
            ((window as unknown as Record<string, unknown>).__wakeLockCount as number) + 1;
          return { type: 'screen', released: false, release: async () => {} };
        },
      },
      configurable: true,
    });
  });
});

Given('the first media blob is held at the mock', async ({ app }) => {
  holdFirstMediaPut(app);
});

When('a real upload is started', async ({ app }) => {
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await expect.poll(() => app.s3.puts.length, { timeout: 30_000 }).toBeGreaterThan(0);
});

When('the dry run is started and completes', async ({ app }) => {
  await app.startRun();
  await app.waitForRunPhase('done');
});

Then('the run log has the preparing-upload entry', async ({ app }) => {
  expect(await app.logText()).toContain('preparing upload…');
});

Then('the browser wake lock was requested', async ({ app }) => {
  const count = await app.page.evaluate(
    () => (window as unknown as Record<string, unknown>).__wakeLockCount as number,
  );
  expect(count).toBeGreaterThan(0);
});

Then('releasing the held blob lets the upload complete', async ({ app }) => {
  app.s3.releaseHeldPuts();
  await app.waitForRunPhase('done');
});

// --- connection drops (AL1) ------------------------------------------------

const DROP_BATCH_SIZE = 24;
const dropBatchNames = () => manyJpegs(DROP_BATCH_SIZE).map((s) => s.path.split('/').pop()!).sort();
const published = (app: App) => app.s3.puts.some((p) => p.key.endsWith('UploadComplete.json'));

/** Upload folders this scenario created, leaving out the seeded prior upload. */
function batchFolders(app: App): string[] {
  const prefix = `${BUCKET_A}/${UPLOADS_PREFIX}`;
  const folders = new Set<string>();
  for (const key of app.s3.objects.keys()) {
    if (key.startsWith(prefix) && !key.includes('2026.01.02')) folders.add(key.slice(prefix.length).split('/')[0]);
  }
  return [...folders];
}

function storedImageNames(app: App, folder: string): string[] {
  return [...app.s3.objects.keys()]
    .filter((k) => k.startsWith(`${BUCKET_A}/${UPLOADS_PREFIX}${folder}/`) && k.endsWith('.JPG'))
    .map((k) => k.split('/').pop()!)
    .sort();
}

// The writes the connection drops cut off, one per drop.
const CUT_OFF = ['IMG_0004.JPG', 'IMG_0010.JPG', 'IMG_0016.JPG'];

const gatedKey = (app: App, name: string) => app.s3.gated.find((k) => k.endsWith(`/${name}`));
const logCount = async (app: App, text: string) => (await app.logText()).split(text).length - 1;

/**
 * Wait until the write for `name` is held at the mock, take the browser
 * offline, then let that write go so it fails as a dropped connection would.
 * Returns once the run has parked that file to wait for the network.
 */
async function cutOff(app: App, name: string): Promise<void> {
  await expect.poll(() => gatedKey(app, name), { timeout: 60_000 }).toBeTruthy();
  const key = gatedKey(app, name)!;
  const waitsBefore = await logCount(app, `waiting for network to retry ${key}`);
  app.s3.offline = true;
  await app.page.context().setOffline(true);
  app.s3.releaseGatedPut(key);
  await expect.poll(() => app.s3.refusedOffline).toContain(`${BUCKET_A}/${key}`);
  expect(app.s3.has(BUCKET_A, key)).toBe(false);
  await expect
    .poll(() => logCount(app, `waiting for network to retry ${key}`), { timeout: 30_000 })
    .toBeGreaterThan(waitsBefore);
  await expect(app.runPhase()).toHaveText('uploading');
  app.notes.cutOffKey = key;
}

async function restoreConnection(app: App): Promise<void> {
  const key = app.notes.cutOffKey as string;
  const backBefore = await logCount(app, `network back, retrying ${key}`);
  app.s3.offline = false;
  await app.page.context().setOffline(false);
  await expect.poll(() => logCount(app, `network back, retrying ${key}`)).toBeGreaterThan(backBefore);
}

/** Stop holding writes, letting any still at the gate through. */
function openGate(app: App): void {
  app.s3.gatePut = undefined;
  for (const key of app.s3.gated) app.s3.releaseGatedPut(key);
}

Given('a real upload of many images is under way', async ({ app }) => {
  await rescanFromUpload(app, manyJpegs(DROP_BATCH_SIZE));
  await app.pinConcurrency(4);
  const held = new Set<string>();
  app.s3.gatePut = (_bucket, key) => {
    const name = key.split('/').pop()!;
    if (!CUT_OFF.includes(name) || held.has(name)) return false;
    held.add(name);
    return true;
  };
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  // Count every click from here on, so a Then can show nobody restarted it.
  await app.page.evaluate(() => {
    const w = window as unknown as { __clicksAfterStart: number };
    w.__clicksAfterStart = 0;
    document.addEventListener('click', () => { w.__clicksAfterStart++; }, true);
  });
});

Given('the connection drops while the upload is in progress', async ({ app }) => {
  await cutOff(app, CUT_OFF[0]);
});

When('the connection returns', async ({ app }) => {
  await restoreConnection(app);
  openGate(app);
});

When('storage stops answering while the browser still reports being online', async ({ app }) => {
  await expect.poll(() => gatedKey(app, CUT_OFF[0]), { timeout: 60_000 }).toBeTruthy();
  const key = gatedKey(app, CUT_OFF[0])!;
  // Keep the browser online and fail only the cut-off object with a transient
  // response. The other 23 files can finish, so the scenario reaches the
  // partial state quickly without spending the whole retry budget on every
  // file while the mock is offline.
  app.s3.putHooks.push((_bucket, candidate) =>
    candidate === key ? { status: 503, code: 'ServiceUnavailable', message: 'temporarily unavailable' } : undefined,
  );
  app.s3.offline = true;
  app.s3.releaseGatedPut(key);
  await expect.poll(() => app.s3.refusedOffline).toContain(`${BUCKET_A}/${key}`);
  app.s3.offline = false;
  openGate(app);
  expect(await app.page.evaluate(() => navigator.onLine)).toBe(true);
});

When('storage stops answering just as the upload is being published', async ({ app }) => {
  // Every image lands; only the first UploadMeta.json write is held, then cut off.
  app.s3.gatePut = (_bucket, key) => key.endsWith('/UploadMeta.json') && !gatedKey(app, 'UploadMeta.json');
  for (const key of app.s3.gated) app.s3.releaseGatedPut(key);
  await expect.poll(() => gatedKey(app, 'UploadMeta.json'), { timeout: 60_000 }).toBeTruthy();
  const key = gatedKey(app, 'UploadMeta.json')!;
  app.s3.offline = true;
  app.s3.releaseGatedPut(key);
  await expect.poll(() => app.s3.refusedOffline).toContain(`${BUCKET_A}/${key}`);
  expect(published(app)).toBe(false);
  expect(await app.page.evaluate(() => navigator.onLine)).toBe(true);
});

Then('the run stops as partial and says it picks up again on its own', async ({ app }) => {
  await app.waitForRunPhase('partial', 120_000);
  expect(await app.logText()).toContain('the upload picks up again on its own');
});

When('storage answers again', async ({ app }) => {
  app.s3.offline = false;
  app.s3.putHooks.length = 0;
  openGate(app);
});

Then('the upload continues and is published with every image', async ({ app }) => {
  await expect.poll(() => published(app), { timeout: 120_000 }).toBe(true);
  const [folder] = batchFolders(app);
  expect(storedImageNames(app, folder)).toEqual(dropBatchNames());
});

Then('nothing had to be clicked to restart it', async ({ app }) => {
  const clicks = await app.page.evaluate(
    () => (window as unknown as { __clicksAfterStart: number }).__clicksAfterStart,
  );
  expect(clicks).toBe(0);
  await app.waitForRunPhase('done', 120_000);
});

When('the connection drops and returns three times during the upload', async ({ app }) => {
  for (const name of CUT_OFF) {
    await cutOff(app, name);
    expect(published(app)).toBe(false);
    await restoreConnection(app);
  }
});

When('the upload finally completes', async ({ app }) => {
  await app.waitForRunPhase('done', 120_000);
});

Then('the collection holds the batch in exactly one upload folder', async ({ app }) => {
  const folders = batchFolders(app);
  expect(folders).toHaveLength(1);
  expect(storedImageNames(app, folders[0])).toEqual(dropBatchNames());
});

Then('History lists that upload once, as complete', async ({ app }) => {
  expect(await app.readBatchRecords()).toHaveLength(1);
  await app.gotoSection('History');
  await expect(app.page.getByText('complete', { exact: true })).toHaveCount(1);
  await expect(app.page.getByText('open', { exact: true })).toHaveCount(0);
});

Then('every image appears exactly once in the stored media.csv', async ({ app }) => {
  expect(app.s3.puts.filter((p) => p.key.endsWith('media.csv'))).toHaveLength(1);
  const [folder] = batchFolders(app);
  expect(app.s3.text(BUCKET_A, `${UPLOADS_PREFIX}${folder}/media.csv`)).toBe(writtenBody(app, 'media.csv'));
  const names = writtenCsvRows(app, 'media.csv').map((r) => r[6]).filter((n) => n.endsWith('.JPG'));
  expect(names.sort()).toEqual(dropBatchNames());
});

Then('the Back explanation is keyboard discoverable', async ({ app }) => {
  const ok = app.page.getByRole('button', { name: 'OK', exact: true });
  if (await ok.isVisible()) await ok.click();
  const group = app.page.getByRole('group', { name: 'Back navigation', exact: true });
  await group.focus();
  await group.press('Shift+Tab');
  await app.page.keyboard.press('Tab');
  await expect(group).toBeFocused();
  await expect(group).toHaveAccessibleDescription(/Back is unavailable once a real upload starts, to prevent duplicate uploads/);
  await expect(app.page.locator('#upload-back-help')).toBeVisible();
});
Then('Back returns to Describe after the dry run', async ({ app }) => {
  await expect(app.page.getByRole('button', { name: 'Back', exact: true })).toBeEnabled();
  await app.page.getByRole('button', { name: 'Back', exact: true }).click();
  await app.expectStep('Describe');
  expect(app.s3.puts).toHaveLength(0);
});
When('a fresh batch reaches Upload', async ({ app }) => {
  await app.dropFolder(standardBatch());
  await app.waitForInspected();
  await app.continueToAssign();
  await app.waitForCollections();
  await app.chooseCollection(COLLECTION_A_NAME);
  await app.chooseDeployment('Bear Canyon');
  await app.setUploader('Ada Lovelace');
  await app.setDescription('Next batch');
  await app.continueToUpload();
});
Then('Back returns to Describe before another real run starts', async ({ app }) => {
  await expect(app.page.getByRole('button', { name: 'Back', exact: true })).toBeEnabled();
  await app.page.getByRole('button', { name: 'Back', exact: true }).click();
  await app.expectStep('Describe');
});
