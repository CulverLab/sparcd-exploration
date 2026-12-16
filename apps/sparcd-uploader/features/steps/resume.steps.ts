import { Given, When, Then, expect } from './fixtures';
import type { App, FileSpec } from './app';
import { FOLDER, jpegAt, manyJpegs, publishableBatch, slowPublishableBatch } from './batches';
import { BUCKET_A, BUCKET_B, COLLECTION_A_NAME, COLLECTION_B_NAME, UUID_A } from './fixtures-data';
import {
  FAILING_FILE,
  produceCompleteRun,
  producePartialRun as basePartialRun,
  produceFatalRun as baseFatalRun,
  writtenCsvRows,
} from './helpers';

const UPLOADS_PREFIX = `Collections/${UUID_A}/Uploads/`;
const LOGIN_B = 'AKIATESTKEY0002';
const METADATA_NAMES = ['deployments.csv', 'media.csv', 'observations.csv', 'UploadMeta.json', 'UploadComplete.json'];

const metadataPuts = (app: App) =>
  app.s3.puts.filter((p) => METADATA_NAMES.some((n) => p.key.endsWith(n)));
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

/** The upload folders that exist in collection A's storage right now. */
function uploadFolders(app: App): string[] {
  const seen = new Set<string>();
  for (const key of app.s3.objects.keys()) {
    const prefix = `${BUCKET_A}/${UPLOADS_PREFIX}`;
    if (!key.startsWith(prefix)) continue;
    seen.add(key.slice(prefix.length).split('/')[0]);
  }
  return [...seen];
}

/** A partial run, remembering which upload folder it claimed. */
async function producePartialRun(app: App, specs: FileSpec[] = publishableBatch()): Promise<void> {
  await basePartialRun(app, specs);
  app.notes.uploadFolder = uploadFolders(app).find((f) => !f.startsWith('2026.01.02'))!;
}

/** A run that stopped on a fatal refusal, remembering the folder it claimed. */
async function produceFatalRun(app: App, specs: FileSpec[] = publishableBatch()): Promise<void> {
  await baseFatalRun(app, specs);
  app.notes.uploadFolder = uploadFolders(app).find((f) => !f.startsWith('2026.01.02'))!;
}

/** Click Resume in History; the folder dialog hands back the source folder. */
async function resumeFromHistory(app: App): Promise<void> {
  await app.gotoSection('History');
  await app.page.getByRole('button', { name: 'Resume' }).first().click();
}

// --- recording -------------------------------------------------------------

When('a real upload starts', async ({ app }) => {
  // See CORRECTIONS.md "The session ledger can clobber per-file state it
  // just recorded" — openSession's un-awaited bulk write can overwrite a
  // file's just-landed done/failed state with pending. Give storage a beat
  // so the ledger settles first, matching every other real-run helper.
  app.s3.putDelayMs = 150;
  await app.dropFolder(publishableBatch());
  await app.walkToUploadStep({ uploader: 'Ada Lovelace', description: 'July retrieval' });
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await app.waitForRunPhase('done');
});

Then(
  'the destination, deployment, uploader, description, timezone and the state of every file are recorded on this machine',
  async ({ app }) => {
    const [batch] = await app.readBatchRecords();
    expect(batch).toBeTruthy();
    expect(batch.targetBucket).toBe(BUCKET_A);
    expect(batch.uploadPrefix).toMatch(new RegExp(`^${UPLOADS_PREFIX}`));
    expect(batch.deploymentId).toBe(`${UUID_A}:BEAR1`);
    expect(batch.uploaderUser).toBe('Ada Lovelace');
    expect(batch.uploaderSlug).toBe('ada-lovelace');
    expect(batch.description).toBe('July retrieval');
    expect(batch.uploadTimeZone).toBe('America/Phoenix');
    expect(batch.totalFiles).toBe(4);
    expect(await app.readFileRecords()).toHaveLength(4);
  },
);

Then("each file's state is updated as it lands", async ({ app }) => {
  const files = await app.readFileRecords();
  expect(files.every((f) => f.state === 'done')).toBe(true);
  for (const f of files) {
    expect(f.remoteKey).toMatch(new RegExp(`^${UPLOADS_PREFIX}`));
    expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
  }
});

When('a dry run is started', async ({ app }) => {
  await app.dropFolder(publishableBatch());
  await app.walkToUploadStep({ uploader: 'Ada Lovelace' });
  await (await app.dryRunCheckbox()).check();
  await app.startRun();
  await app.waitForRunPhase('done');
});

Then('nothing about it appears in History', async ({ app }) => {
  expect(await app.readBatchRecords()).toHaveLength(0);
  expect(await app.readFileRecords()).toHaveLength(0);
  await app.gotoSection('History');
  await expect(app.page.getByText('No uploads yet')).toBeVisible();
});

// --- open vs complete ------------------------------------------------------

Given('an upload was interrupted before its metadata was published', async ({ app }) => {
  await producePartialRun(app);
});

Given('a completed upload started late in the day is recorded', async ({ app }) => {
  await produceCompleteRun(app);
  const [batch] = await app.readBatchRecords();
  expect(batch).toBeTruthy();
  await app.page.evaluate(async (id) => {
    const open = indexedDB.open('sparcd-uploader');
    const db: IDBDatabase = await new Promise((resolve, reject) => {
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const tx = db.transaction('batches', 'readwrite');
    const store = tx.objectStore('batches');
    const request = store.get(id);
    await new Promise<void>((resolve, reject) => {
      request.onsuccess = () => {
        store.put({ ...(request.result as Record<string, unknown>), startedAt: '2026-09-11T22:15:10-04:00' });
        resolve();
      };
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }, batch.id);
});

When('History is opened', async ({ app }) => {
  await app.gotoSection('History');
});

Then('that upload is listed as open', async ({ app }) => {
  await expect(app.page.getByText('open', { exact: true })).toBeVisible();
  await expect(app.page.getByText('complete', { exact: true })).toHaveCount(0);
});

Then('History shows the batch start as {string}', async ({ app }, expected: string) => {
  await expect(app.page.getByText(new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))).toBeVisible();
});

Then("History shows the collection's name and ID, not the bucket", async ({ app }) => {
  const batch = (await app.readBatchRecords()).find((b) => b.targetBucket === BUCKET_A)!;
  const row = historyRow(app, batch.uploadPrefix as string);
  await expect(row.getByText(`${COLLECTION_A_NAME} · ${UUID_A}`, { exact: true })).toBeVisible();
  await expect(row.getByText(BUCKET_A, { exact: false })).toHaveCount(0);
});

Then('it shows how many of its files are done and how many failed', async ({ app }) => {
  await expect(app.page.getByText(/4 files · .* · 3 done · 1 failed/)).toBeVisible();
});

Then('only uploads whose metadata was published are marked complete', async ({ app }) => {
  // A second, unobstructed run of the same folder does publish, and it is the
  // one that shows as complete. Upload paths are stamped to the second, so
  // give this run a fresh stamp: started inside the same second as the
  // partial run, both would target one folder and the second run's
  // immutable writes would be refused as "Object already exists".
  app.s3.putHooks.length = 0;
  app.s3.putDelayMs = 0;
  await app.page.waitForTimeout(1_100);
  await app.gotoSection('New upload');
  await app.page.getByRole('button', { name: 'Back' }).click();
  await app.page.getByRole('button', { name: 'Back' }).click();
  await app.rescan(app.notes.sourceSpecs as FileSpec[]);
  await app.continueToAssign();
  await app.continueToUpload();
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await app.waitForRunPhase('done');
  await app.gotoSection('History');
  await expect(app.page.getByText('complete', { exact: true })).toHaveCount(1);
  await expect(app.page.getByText('open', { exact: true })).toHaveCount(1);
});
// --- found in the morning --------------------------------------------------

Given('one upload finished while nobody was watching', async ({ app }) => {
  await produceCompleteRun(app);
});

Given('a second upload was cut off part-way while nobody was watching', async ({ app }) => {
  // Upload folders are stamped to the second; start the next run in a new one.
  await app.page.waitForTimeout(1_100);
  await app.page.getByRole('button', { name: 'Next batch' }).click();
  await app.dropFolder(manyJpegs(4, 'NIGHT'));
  await app.waitForInspected();
  await app.continueToAssign();
  await app.waitForCollections();
  // Next batch starts with nothing assigned (#338), so pick it all again.
  await app.chooseCollection(COLLECTION_A_NAME);
  await app.chooseDeployment('Bear Canyon');
  await app.continueToUpload();
  // Two files land; the rest are still in flight when the tab goes away.
  let media = 0;
  app.s3.holdPut = (_bucket, key) =>
    !METADATA_NAMES.some((n) => key.endsWith(n)) && ++media > 2;
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await expect
    .poll(async () => (await app.readFileRecords())
      .filter((f) => String(f.remoteKey).includes('NIGHT') && f.state === 'done').length)
    .toBe(2);
  await app.reopen();
  app.s3.releaseHeldPuts();
  app.s3.holdPut = undefined;
});

Then('the finished upload is shown as complete with nothing left to do', async ({ app }) => {
  const row = app.page.locator('li').filter({ has: app.page.getByText('complete', { exact: true }) });
  await expect(row).toHaveCount(1);
  await expect(row.getByRole('button', { name: 'Resume upload' })).toHaveCount(0);
  await expect(row).not.toContainText('Interrupted');
});

Then(
  'the cut-off upload says how many files are still to send and names "Resume upload" as the next step',
  async ({ app }) => {
    const row = app.page.locator('li').filter({ has: app.page.getByText('open', { exact: true }) });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('Interrupted with 2 of 4 files still to send. Resume upload to finish it.');
    await expect(row.getByRole('button', { name: 'Resume upload' })).toBeEnabled();
  },
);

// --- resuming --------------------------------------------------------------

Given('an open upload is listed in History', async ({ app }) => {
  await producePartialRun(app);
  await app.gotoSection('History');
  await expect(app.page.getByRole('button', { name: 'Resume' })).toBeVisible();
});

When('the connected login changes to Login B', async ({ app }) => {
  await app.disconnectFromHeader();
  await expect(app.connectForm()).toBeVisible();
  await app.fillConnection({ accessKey: LOGIN_B });
  await app.page.getByLabel('Remember endpoint & access key on this device').check();
  await app.page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(app.page.getByRole('button', { name: 'Logout' })).toBeVisible();
  await app.gotoSection('Settings');
  await expect(app.page.getByPlaceholder('e.g. John Doe')).toHaveValue(LOGIN_B);
});

Given('an interrupted upload has a matching UploadMeta publication already stored', async ({ app }) => {
  await producePartialRun(app);
  app.s3.putHooks.length = 0;
  let collided = false;
  app.s3.putHooks.push((bucket, key, body) => {
    if (collided || !key.endsWith('UploadMeta.json')) return undefined;
    collided = true;
    // Simulate another writer winning the immutable PUT race with the exact
    // bytes this resumed run is trying to publish.
    app.s3.put(bucket, key, body, { contentType: 'application/json' });
    return { status: 412, code: 'PreconditionFailed', message: 'already present' };
  });
  app.notes.publicationCollision = true;
});

Given('the user resumes it and the upload lands as partial', async ({ app }) => {
  app.notes.putsBeforeResume = app.s3.puts.length;
  await resumeFromHistory(app);
  await app.waitForRunPhase('partial', 120_000);
});

When('the user navigates away from the Upload step', async ({ app }) => {
  await app.gotoSection('Settings');
});

When('the tab regains visibility or the browser comes back online', async ({ app }) => {
  app.s3.putHooks.length = 0;
  app.notes.putsBeforeAutomaticRetry = app.s3.puts.length;
  await app.page.evaluate(() => window.dispatchEvent(new Event('online')));
});

Then('the partial run retries automatically without any user interaction', async ({ app }) => {
  await expect.poll(
    () => app.s3.puts.slice(app.notes.putsBeforeAutomaticRetry as number)
      .some((put) => put.key.endsWith('UploadComplete.json')),
    { timeout: 120_000 },
  ).toBe(true);
  await app.gotoSection('History');
  await expect(app.page.getByText('complete', { exact: true })).toBeVisible();
});

When('it is resumed', async ({ app }) => {
  if (!app.notes.publicationCollision) app.s3.putHooks.length = 0;
  app.notes.putsBeforeResume = app.s3.puts.length;
  await resumeFromHistory(app);
});

Then('the resumed publication completes without replacing that metadata', async ({ app }) => {
  await expect(app.page.getByText(/Published \d+ files under/)).toBeVisible({ timeout: 120_000 });
  const folder = app.notes.uploadFolder as string;
  const key = `${UPLOADS_PREFIX}${folder}/UploadMeta.json`;
  expect(app.s3.has(BUCKET_A, key)).toBe(true);
  expect(app.s3.puts.filter((p) => p.key === key)).toHaveLength(0);
  await expect.poll(() => app.logText(), { timeout: 10_000 }).toContain('matching content, skip');
});

Then('its completion record is written', async ({ app }) => {
  const folder = app.notes.uploadFolder as string;
  expect(app.s3.has(BUCKET_A, `${UPLOADS_PREFIX}${folder}/UploadComplete.json`)).toBe(true);
});

Then(
  'the source folder is re-attached, by permission for a remembered folder or by selecting it again',
  async ({ app }) => {
    // No durable handle was ever granted, so the reselect path is the one taken.
    const [batch] = await app.readBatchRecords();
    expect(batch.fileAccessMode).toBe('reselect-required');
    // History reattaches, then hands the prepared session to the wizard's
    // Upload step, which is where the run itself becomes visible.
    await app.expectStep('Upload');
    await expect.poll(() => app.logText(), { timeout: 60_000 }).toContain('resuming ');
  },
);

Then('the upload continues from where it stopped', async ({ app }) => {
  await expect(app.page.getByText(/Published \d+ files under/)).toBeVisible({ timeout: 120_000 });
  const after = app.s3.puts.slice(app.notes.putsBeforeResume as number);
  expect(after.filter((p) => p.key.endsWith(FAILING_FILE))).toHaveLength(1);
  expect(after.filter((p) => METADATA_NAMES.some((n) => p.key.endsWith(n)))).toHaveLength(5);
});

Given('a resumed upload has files recorded as already stored', async ({ app }) => {
  await producePartialRun(app);
  app.s3.putHooks.length = 0;
  // One of the already-stored objects has vanished from storage.
  const missing = [...app.s3.objects.keys()].find((k) => k.endsWith('IMG_0003.JPG'))!;
  app.notes.missingKey = missing;
  app.s3.objects.delete(missing);
  app.notes.headsBefore = app.s3.heads.length;
  await resumeFromHistory(app);
  await expect(app.page.getByText(/Published \d+ files under/)).toBeVisible({ timeout: 120_000 });
});

Then('each of those objects is re-checked for its size and recorded fingerprint', async ({ app }) => {
  const heads = app.s3.heads.slice(app.notes.headsBefore as number);
  expect(heads.some((h) => h.endsWith('IMG_0001.JPG'))).toBe(true);
  expect(heads.some((h) => h.endsWith('IMG_0003.JPG'))).toBe(true);
});

Then('matching objects are skipped rather than uploaded again', async ({ app }) => {
  const log = await app.logText();
  expect(log).toMatch(/verified, skip: [^\s]*IMG_0001\.JPG/);
});

Then('an object that is missing or does not match is uploaded again', async ({ app }) => {
  const log = await app.logText();
  expect(log).toMatch(/remote missing, re-uploading: [^\s]*IMG_0003\.JPG/);
  const [bucket, ...rest] = (app.notes.missingKey as string).split('/');
  expect(app.s3.has(bucket, rest.join('/'))).toBe(true);
});

When('an interrupted upload is resumed', async ({ app }) => {
  await producePartialRun(app);
  app.s3.putHooks.length = 0;
  await resumeFromHistory(app);
  await expect(app.page.getByText(/Published \d+ files under/)).toBeVisible({ timeout: 120_000 });
});

Then(
  'it writes to the same collection, the same upload folder and the same object paths as the original attempt',
  async ({ app }) => {
    expect(uploadFolders(app).filter((f) => !f.startsWith('2026.01.02'))).toEqual([
      app.notes.uploadFolder,
    ]);
    for (const put of app.s3.puts) {
      expect(put.bucket).toBe(BUCKET_A);
      if (put.key.startsWith(UPLOADS_PREFIX)) {
        expect(put.key.startsWith(`${UPLOADS_PREFIX}${app.notes.uploadFolder}/`) || put.key.includes('2026.01.02')).toBe(true);
      }
    }
  },
);

Then(
  'the deployment, uploader identity and description are taken from the recorded session, not re-entered',
  async ({ app }) => {
    const meta = JSON.parse(metadataPuts(app).find((p) => p.key.endsWith('UploadMeta.json'))!.body);
    expect(meta.uploadUser).toBe('ada-lovelace');
    expect(meta.description).toMatch(/^Santa Catalina Mountains - Bear Canyon - BEAR1 - \d+ images - uploaded \d{4}-\d{2}-\d{2} - collected 2026-10-01 - July retrieval$/);
    const deployments = metadataPuts(app).find((p) => p.key.endsWith('deployments.csv'))!;
    expect(deployments.body).toContain(`${UUID_A}:BEAR1`);
    // Nothing on the History screen asked for any of it.
    await expect(app.page.getByRole('heading', { name: 'Collection' })).toHaveCount(0);
  },
);

Then(
  "the resumed upload's observations.csv matches what a fresh upload would have written",
  async ({ app }) => {
    const rows = writtenCsvRows(app, 'observations.csv');
    expect(rows.length).toBeGreaterThan(0);
    // Every row is a blank placeholder (no species identified).
    for (const row of rows) {
      expect(row[5]).toBe('blank');   // observationType
      expect(row[9]).toBe('0');       // count — the Java app can't read a blank one
      expect(row[10]).toBe('0');      // count_new — same
      expect(row[18]).toBe('1.0');    // classification_confidence — same
    }
  },
);

Given('another batch is set up for a different collection and location', async ({ app }) => {
  await app.reopen();
  await app.dropFolder([{ ...jpegAt('IMG_9001.JPG', '2026:07:01 12:00:00'), path: 'OTHERCARD/IMG_9001.JPG' }]);
  await expect(app.fileListToggle()).toBeVisible({ timeout: 30_000 });
  await app.continueToAssign();
  await app.waitForCollections();
  await app.openCollectionList();
  await app.page.locator('ul[role="listbox"] li[role="option"]').filter({ hasText: COLLECTION_B_NAME }).click();
  await app.chooseDeployment('Coyote Wash');
  await app.page.locator('#mountainRange').fill('UNRELATED mountain range');
  await app.page.locator('#dateCollected').fill('2025-02-03');
  await app.page.locator('#uploadTimeZone').selectOption('Europe/Paris');
  await app.setDescription('UNRELATED notes');
  await app.continueToUpload();
  await expect(app.page.locator('dl').filter({ hasText: 'Collection' })).toContainText(COLLECTION_B_NAME);
  // The Resume folder dialog hands back the interrupted upload's source folder.
  await app.seedPickedFolder(app.notes.sourceSpecs as FileSpec[]);
});

Then("the Upload step names the resumed upload's collection, location and folder", async ({ app }) => {
  await app.expectStep('Upload');
  const summary = app.page.locator('dl').filter({ hasText: 'Collection' });
  await expect(summary).toContainText(COLLECTION_A_NAME, { timeout: 60_000 });
  await expect(summary).toContainText('Bear Canyon');
  await expect(summary).toContainText('BEAR1');
  await expect(summary).toContainText(FOLDER);
  await expect(summary).not.toContainText(COLLECTION_B_NAME);
  await expect(summary).not.toContainText('Coyote Wash');
  await expect(summary).not.toContainText('OTHERCARD');
  await expect(app.page.getByText(/Published \d+ files under/)).toBeVisible({ timeout: 120_000 });
});

// --- retrying from the Upload step -----------------------------------------

Given('a real upload finished as partial with some files failed', async ({ app }) => {
  await producePartialRun(app);
  app.notes.storedBeforeRetry = app.s3.writtenKeys();
});

When('"Retry failed files" is chosen', async ({ app }) => {
  app.s3.putHooks.length = 0;
  await app.page.getByRole('button', { name: 'Retry failed files' }).click();
});

Then('only the failed and not-yet-sent files are uploaded', async ({ app }) => {
  await app.waitForRunPhase('done', 120_000);
  const before = app.notes.storedBeforeRetry as string[];
  const retried = mediaPuts(app)
    .map((p) => `${p.bucket}/${p.key}`)
    .filter((k) => !before.includes(k));
  expect(retried).toHaveLength(1);
  expect(retried[0]).toContain(FAILING_FILE);
});

Then('the successfully stored files are left alone', async ({ app }) => {
  const log = await app.logText();
  for (const name of ['IMG_0001.JPG', 'IMG_0003.JPG']) {
    expect(log).toMatch(new RegExp(`verified, skip: [^\\s]*${name}`));
  }
});

Then('when they all land, the metadata for that same upload folder is published', async ({ app }) => {
  const written = metadataPuts(app);
  expect(written.map((p) => p.key.split('/').pop())).toEqual(METADATA_NAMES);
  for (const put of written) {
    expect(put.key).toBe(`${UPLOADS_PREFIX}${app.notes.uploadFolder}/${put.key.split('/').pop()}`);
  }
});

Then('exactly one upload exists in the destination', async ({ app }) => {
  expect(uploadFolders(app).filter((f) => !f.startsWith('2026.01.02'))).toHaveLength(1);
});

Given('a real upload failed outright', async ({ app }) => {
  await produceFatalRun(app);
});

Then('"Resume upload" is offered', async ({ app }) => {
  await expect(app.page.getByRole('button', { name: 'Resume upload' })).toBeVisible();
});

Then(
  'History says storage refused the file and to ask an administrator before resuming',
  async ({ app }) => {
    await app.gotoSection('History');
    const row = app.page.locator('li').filter({ has: app.page.getByText('open', { exact: true }) });
    await expect(row).toContainText(
      'Storage refused 1 file (Access Denied); ask your administrator to fix that, then Resume upload.',
    );
    await expect(row).not.toContainText('Interrupted');
    await app.gotoSection('New upload');
  },
);

When('the refusal is cleared and "Resume upload" is chosen', async ({ app }) => {
  app.s3.putHooks.length = 0;
  await app.page.getByRole('button', { name: 'Resume upload' }).click();
});

Then('the upload completes', async ({ app }) => {
  await app.waitForRunPhase('done', 120_000);
});

When('a failed upload is retried or resumed', async ({ app }) => {
  await producePartialRun(app);
  app.s3.putHooks.length = 0;
  await app.page.getByRole('button', { name: 'Retry failed files' }).click();
  await app.waitForRunPhase('done', 120_000);
});

Then(
  'the collection, deployment, uploader identity and timezone are not asked for again',
  async ({ app }) => {
    await expect(app.page.getByRole('heading', { name: 'Collection' })).toHaveCount(0);
    await expect(app.page.getByRole('heading', { name: 'Site ID' })).toHaveCount(0);
    const [batch] = await app.readBatchRecords();
    expect(batch.uploadTimeZone).toBe('America/Phoenix');
    const meta = JSON.parse(metadataPuts(app).find((p) => p.key.endsWith('UploadMeta.json'))!.body);
    expect(meta.uploadUser).toBe('ada-lovelace');
  },
);

// --- reconciling the source ------------------------------------------------

When('an upload is resumed', async ({ app }) => {
  await producePartialRun(app);
  app.s3.putHooks.length = 0;
  // Same path and size, but one already-stored file's bytes have changed.
  await app.editPickedFolder(
    `${FOLDER}/IMG_0003.JPG`,
    // Same length as the original salt, so only the bytes differ, not the size.
    jpegAt('IMG_0003.JPG', '2026:07:01 12:10:00', 'ZZZZZZZZZZZZ').bytes!,
  );
  app.notes.headsBefore = app.s3.heads.length;
  await resumeFromHistory(app);
});

Then(
  'each recorded file is matched against the selected folder by its relative path, its size and its content fingerprint',
  async ({ app }) => {
    await expect(app.page.getByText(/could not be reconciled/)).toBeVisible({ timeout: 60_000 });
    const records = await app.readFileRecords();
    expect(records.map((r) => r.localPath).sort()).toEqual(
      (app.notes.sourceSpecs as FileSpec[]).map((s) => s.path).sort(),
    );
  },
);

Then('a file whose content has changed since the original attempt is not uploaded', async ({ app }) => {
  await expect(app.page.getByText(/Published \d+ files under/)).toBeVisible({ timeout: 120_000 });
  const log = await app.logText();
  // It was already stored, so it is verified and skipped, never re-sent.
  expect(log).toMatch(/verified, skip: [^\s]*IMG_0003\.JPG/);
});

Then('such files are listed with the reason they could not be matched', async ({ app }) => {
  await expect(app.page.getByText('IMG_0003.JPG — content hash differs from the original')).toBeVisible();
});

Given(
  'some files that are not yet stored cannot be matched in the selected folder',
  async ({ app }) => {
    await producePartialRun(app);
    app.s3.putHooks.length = 0;
    await app.editPickedFolder(`${FOLDER}/${FAILING_FILE}`, null);
    await resumeFromHistory(app);
  },
);

Then('the resume does not start', async ({ app }) => {
  await expect(app.page.getByText(/could not be reattached/)).toBeVisible({ timeout: 60_000 });
  await expect(app.page.getByText(/^Resuming \d/)).toHaveCount(0);
});

Then(
  'the tool states how many files could not be re-attached and asks for the original folder',
  async ({ app }) => {
    await expect(
      app.page.getByText(
        /1 pending or failed source file could not be reattached\. Reselect the original folder before resuming\./,
      ),
    ).toBeVisible();
    await expect(app.page.getByText(`${FOLDER}/${FAILING_FILE} — not in the selected folder`)).toHaveCount(0);
    await expect(app.page.getByText(/not in the selected folder/)).toBeVisible();
  },
);

// --- interrupted before examination finished -------------------------------

Given('an upload was interrupted before every file had been examined', async ({ app }) => {
  app.notes.sourceSpecs = slowPublishableBatch();
  await app.dropFolder(app.notes.sourceSpecs as FileSpec[]);
  await app.walkToUploadStep({ uploader: 'Ada Lovelace', description: 'July retrieval' });
  holdFirstMediaPut(app);
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await expect.poll(() => app.s3.puts.length, { timeout: 30_000 }).toBeGreaterThan(0);
  await app.page.getByRole('button', { name: 'Cancel' }).click();
  await expect(app.page.getByText('cancelled').first()).toBeVisible();
});

Then('no publishable metadata exists for it', async ({ app }) => {
  expect(await app.readBundleRecords()).toHaveLength(0);
  expect(app.s3.puts.some((p) => METADATA_NAMES.some((n) => p.key.endsWith(n)))).toBe(false);
});

Then('the remaining files are examined again and the upload completes', async ({ app }) => {
  // No publish-ready bundle existed yet (Then('no publishable metadata
  // exists for it')), so resuming re-examines whatever never finished
  // Inspect and builds the bundle this session never got, then publishes to
  // the same destination the original run was headed for.
  await expect(app.page.getByText(/Published \d+ files under/)).toBeVisible({ timeout: 120_000 });
});

Then('no data is lost', async ({ app }) => {
  // Everything that landed before the interruption is still in the collection.
  expect(app.s3.puts.length).toBeGreaterThan(0);
  for (const put of app.s3.puts) expect(app.s3.has(put.bucket, put.key)).toBe(true);
  expect(await app.readBatchRecords()).toHaveLength(1);
});

// --- discarding ------------------------------------------------------------

async function watchHistoryRemoval(app: App): Promise<void> {
  app.notes.storedKeys = app.s3.writtenKeys();
  app.notes.historyDeletionRequests = [] as string[];
  app.page.on('request', (request) => {
    if (request.method() === 'DELETE' || new URL(request.url()).searchParams.has('delete')) {
      (app.notes.historyDeletionRequests as string[]).push(request.url());
    }
  });
}

Given('an unfinished upload is awaiting History removal', async ({ app }) => {
  await producePartialRun(app);
  await watchHistoryRemoval(app);
  app.notes.savedRecovery = {
    batches: await app.readBatchRecords(),
    files: await app.readFileRecords(),
    bundles: await app.readBundleRecords(),
  };
  await app.gotoSection('History');
  await app.page.getByRole('button', { name: 'Remove from history', exact: true }).click();
  const dialog = app.page.getByRole('dialog', { name: 'Remove saved upload progress?' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('You won’t be able to resume this upload from History.');
  await expect(dialog).toContainText('Files already uploaded will remain on the server.');
  await expect(dialog.getByRole('button', { name: 'Keep upload progress' })).toBeFocused();
});

Then('History explains that removal leaves original and server files unchanged', async ({ app }) => {
  await expect(app.page.locator('#history-removal-guidance')).toHaveText(
    'Removes the saved upload record from this browser. Files on the server and your computer are unchanged.',
  );
});

When('removal is cancelled with the keyboard', async ({ app }) => {
  await app.page.keyboard.press('Enter');
  await expect(app.page.getByRole('dialog')).not.toBeVisible();
  await expect(app.page.getByRole('button', { name: 'Remove from history', exact: true })).toBeFocused();
  await app.page.keyboard.press('Enter');
  await expect(app.page.getByRole('dialog')).toBeVisible();
  await app.page.keyboard.press('Escape');
  await expect(app.page.getByRole('dialog')).not.toBeVisible();
});

When('History removal is confirmed with the keyboard', async ({ app }) => {
  const dialog = app.page.getByRole('dialog');
  await app.page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Remove from history', exact: true })).toBeFocused();
  await app.page.keyboard.press('Enter');
});

Then('the empty History message has focus', async ({ app }) => {
  await expect(app.page.getByText('No uploads yet', { exact: true })).toBeFocused();
});

When('the confirmation is invoked as {string} starts', async ({ app }, activity: string) => {
  const confirm = app.page.getByRole('dialog').getByRole('button', { name: 'Remove from history', exact: true });
  await confirm.evaluate(async (button, activity) => {
    const path = '/sparcd-exploration/uploader/src/store.ts';
    const { useStore } = await import(/* @vite-ignore */ path);
    const snapshot = useStore.getState().activeSnap;
    // Invoke before React renders the disabled control, exercising the handler's
    // current-state guard rather than just the button's disabled attribute.
    if (activity === 'resume preparation') {
      useStore.getState().beginHistoryResumePreparation(snapshot.sessionId);
    } else {
      useStore.setState({ activeSnap: { ...snapshot, phase: 'blobs' } });
    }
    (button as HTMLButtonElement).click();
  }, activity);
  await expect(app.page.getByRole('dialog')).not.toBeVisible();
});

Then('the live upload recovery records are unchanged', async ({ app }) => {
  await expect(app.page.getByRole('button', { name: 'Remove from history', exact: true })).toBeDisabled();
  expect({ batches: await app.readBatchRecords(), files: await app.readFileRecords(), bundles: await app.readBundleRecords() })
    .toEqual(app.notes.savedRecovery);
  expect(app.notes.historyDeletionRequests).toEqual([]);
});

Then('the saved upload progress is unchanged and can still be resumed', async ({ app }) => {
  expect({ batches: await app.readBatchRecords(), files: await app.readFileRecords(), bundles: await app.readBundleRecords() })
    .toEqual(app.notes.savedRecovery);
  app.s3.putHooks.length = 0;
  await resumeFromHistory(app);
  await app.waitForRunPhase('done');
});

Given('a completed upload and an unrelated saved session are in History', async ({ app }) => {
  await produceCompleteRun(app);
  await watchHistoryRemoval(app);
  const [batch] = await app.readBatchRecords();
  const files = await app.readFileRecords();
  const [bundle] = await app.readBundleRecords();
  expect(bundle).toBeTruthy();
  await app.page.evaluate(async ({ batch, files, bundle }) => {
    const open = indexedDB.open('sparcd-uploader');
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      const tx = db.transaction(['batches', 'files', 'bundles'], 'readwrite');
      tx.objectStore('batches').put({ ...batch, id: 'unrelated-session', completedAt: undefined });
      for (const file of files) tx.objectStore('files').put({ ...file, id: `unrelated-${file.id}`, sessionId: 'unrelated-session' });
      tx.objectStore('bundles').put({ ...bundle, sessionId: 'unrelated-session' });
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }, { batch, files, bundle });
  app.notes.unrelatedRecovery = {
    batches: (await app.readBatchRecords()).filter((row) => row.id === 'unrelated-session'),
    files: (await app.readFileRecords()).filter((row) => row.sessionId === 'unrelated-session'),
    bundles: (await app.readBundleRecords()).filter((row) => row.sessionId === 'unrelated-session'),
  };
  await app.gotoSection('History');
});

When('the completed upload is removed from History', async ({ app }) => {
  const row = app.page.getByRole('listitem').filter({ has: app.page.getByText('complete', { exact: true }) });
  await row.getByRole('button', { name: 'Remove from history', exact: true }).click();
  await expect(app.page.getByRole('dialog')).not.toBeVisible();
  await expect.poll(async () => (await app.readBatchRecords()).length).toBe(1);
});

Then('only the unrelated session and its recovery records remain', async ({ app }) => {
  expect({ batches: await app.readBatchRecords(), files: await app.readFileRecords(), bundles: await app.readBundleRecords() })
    .toEqual(app.notes.unrelatedRecovery);
  await expect(app.page.locator('#history-removal-guidance')).toBeFocused();
});

Then('the removal confirmation fits a narrow screen', async ({ app }) => {
  await app.page.setViewportSize({ width: 320, height: 568 });
  const dialog = app.page.getByRole('dialog');
  for (const locator of [dialog, dialog.getByRole('button', { name: 'Keep upload progress' }), dialog.getByRole('button', { name: 'Remove from history', exact: true })]) {
    const box = await locator.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(320);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(568);
  }
});

When('an upload is discarded from History', async ({ app }) => {
  await producePartialRun(app);
  app.notes.storedKeys = app.s3.writtenKeys();
  await app.gotoSection('History');
  await watchHistoryRemoval(app);
  await app.page.getByRole('button', { name: 'Remove from history', exact: true }).first().click();
  const dialog = app.page.getByRole('dialog', { name: 'Remove saved upload progress?' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Files already uploaded will remain on the server.');
  await dialog.getByRole('button', { name: 'Remove from history', exact: true }).click();
});

Then('its local record and file states are removed from this machine', async ({ app }) => {
  await expect(app.page.getByText('No uploads yet')).toBeVisible();
  expect(await app.readBatchRecords()).toHaveLength(0);
  expect(await app.readFileRecords()).toHaveLength(0);
  expect(await app.readBundleRecords()).toHaveLength(0);
});

Then('nothing stored in the collection is touched', async ({ app }) => {
  expect(app.notes.historyDeletionRequests ?? []).toEqual([]);
  for (const key of app.notes.storedKeys as string[]) {
    const [bucket, ...rest] = key.split('/');
    expect(app.s3.has(bucket, rest.join('/'))).toBe(true);
  }
});

// --- watching a resume -----------------------------------------------------

Given('a resume is running', async ({ app }) => {
  await producePartialRun(app);
  app.s3.putHooks.length = 0;
  holdFirstMediaPut(app);
  await resumeFromHistory(app);
  // History prepares the resume and hands it to the wizard's Upload step, which
  // owns the run UI — so that is where a resume in flight is watched.
  await app.expectStep('Upload');
  await expect(app.runPhase()).toHaveText('uploading', { timeout: 60_000 });
});

Then(
  'the same per-file progress and byte totals are shown, and the same run log is kept, as for a fresh upload',
  async ({ app }) => {
    await expect(app.page.getByText(/[\d.]+ (B|KB|MB|GB) \/ [\d.]+ (B|KB|MB|GB)/)).toBeVisible();
    await expect(app.page.locator('div[data-index]').first()).toBeVisible();
    await expect.poll(() => app.logText(), { timeout: 60_000 }).toContain('resuming ');
  },
);

Then('the resume can be cancelled', async ({ app }) => {
  // The Upload step's own Cancel, the same control a fresh run offers.
  const cancel = app.page.getByRole('button', { name: 'Cancel' });
  await expect(cancel).toBeVisible();
  await cancel.click();
  await expect(app.page.getByText('cancelled').first()).toBeVisible();
});

Then('no other upload can be resumed while one is running', async ({ app }) => {
  // The store's `activeRunSessionId` is what disables every Resume and the
  // running session's Discard while a run is in flight, so History is where it
  // shows. Checking it must leave the run alone — the user is looking, not
  // abandoning.
  await app.gotoSection('History');
  await expect(app.page.getByRole('button', { name: 'Resume' }).first()).toBeDisabled();
  await app.gotoSection('New upload');
  await expect(app.runPhase()).toHaveText('uploading');
});

When('the user leaves History and returns while the resume is running', async ({ app }) => {
  await app.gotoSection('Settings');
  await expect(app.page.getByRole('heading', { name: 'Connection', exact: true })).toBeVisible();
  await app.gotoSection('History');
});

Then('the resumed session cannot be resumed or discarded', async ({ app }) => {
  await expect(app.page.getByRole('button', { name: 'Resume' }).first()).toBeDisabled();
  await expect(app.page.getByRole('button', { name: 'Remove from history', exact: true }).first()).toBeDisabled();
  expect(await app.readBatchRecords()).toHaveLength(1);
});

Then('the resume remains visible and cancellable on the Upload step', async ({ app }) => {
  await app.gotoSection('New upload');
  await expect(app.runPhase()).toHaveText('uploading');
  await expect(app.page.getByRole('button', { name: 'Cancel' })).toBeVisible();
  await app.page.getByRole('button', { name: 'Cancel' }).click();
  await expect(app.page.getByText('cancelled').first()).toBeVisible();
});

Given('a fresh upload is running in the background', async ({ app }) => {
  await app.dropFolder(publishableBatch());
  await app.walkToUploadStep({ uploader: 'Ada Lovelace', description: 'July retrieval' });
  holdFirstMediaPut(app);
  await (await app.dryRunCheckbox()).uncheck();
  await app.startRun();
  await expect.poll(() => app.s3.puts.length, { timeout: 30_000 }).toBeGreaterThan(0);
});

When('History is opened during the fresh upload', async ({ app }) => {
  await app.gotoSection('History');
  await expect(app.page.getByRole('button', { name: 'Resume' })).toBeVisible();
});

Then('its live local session cannot be resumed or discarded', async ({ app }) => {
  await expect(app.page.getByRole('button', { name: 'Resume' })).toBeDisabled();
  await expect(app.page.getByRole('button', { name: 'Remove from history', exact: true }).first()).toBeDisabled();
  expect(await app.readBatchRecords()).toHaveLength(1);
  await app.gotoSection('New upload');
  await app.page.getByRole('button', { name: 'Cancel' }).click();
  await expect(app.page.getByText('cancelled').first()).toBeVisible();
});

// --- a retry with no readable record ---------------------------------------

Given('the local record for a partial run cannot be read', async ({ app }) => {
  await producePartialRun(app);
  await app.page.evaluate(async () => {
    const open = indexedDB.open('sparcd-uploader');
    const db: IDBDatabase = await new Promise((resolve) => {
      open.onsuccess = () => resolve(open.result);
    });
    await new Promise((resolve) => {
      const req = db.transaction('batches', 'readwrite').objectStore('batches').clear();
      req.onsuccess = () => resolve(null);
    });
  });
});

Then('the tool reports that the saved record could not be loaded', async ({ app }) => {
  // The underlying missing-record reason remains visible alongside the
  // specific guidance; read/rebuild failures have a separate recovery path.
  await expect(
    app.page.getByText(/Couldn't resume this upload \(no saved record for this session\)/),
  ).toBeVisible({ timeout: 60_000 });
});

Then('it explains missing-record recovery without suggesting a duplicate upload', async ({ app }) => {
  await expect(
    app.page.getByText(/The saved upload record is missing\. Automatic recovery is unavailable\./),
  ).toBeVisible();
  await expect(app.page.getByText(/Do not start a new upload of these files/)).toBeVisible();
  await expect(app.page.getByRole('button', { name: 'Back', exact: true })).toBeDisabled();
});

Then('repeated clicks never start two runs at once', async ({ app }) => {
  const retry = app.page.getByRole('button', { name: 'Retry failed files' });
  await retry.click();
  await retry.click();
  await retry.click();
  await expect(app.runPhase()).toHaveText('partial');
  await expect(app.page.getByText(/Couldn't resume this upload/)).toHaveCount(1);
});

// --- picker cancel fallback (issue #68) ------------------------------------

When('the folder picker is opened and dismissed without selecting a folder', async ({ app }) => {
  await app.gotoSection('History');
  await app.dismissFallbackPickerWithoutCancel();
  // Click Resume — takes the <input webkitdirectory> fallback path because
  // showDirectoryPicker was removed by the preceding step. The test shim
  // restores focus from inside input.click(), before the click handler returns,
  // matching the production ordering that previously lost this event.
  await app.page.getByRole('button', { name: 'Resume' }).first().click();
});

Then('the Resume button becomes available again', async ({ app }) => {
  await expect(app.page.getByRole('button', { name: 'Resume' }).first()).toBeEnabled();
});

// Resolve assertions against the upload stamp so another card or a collection
// picker elsewhere on History cannot accidentally satisfy them.
const historyRow = (app: App, prefix: string) => app.page.locator('li').filter({
  has: app.page.locator('p[title]').filter({ hasText: prefix.split('/').filter(Boolean).pop()! }),
});

When('collection discovery becomes {string} for History', async ({ app }, state: string) => {
  const [batch] = await app.readBatchRecords();
  app.notes.historyPrefix = batch.uploadPrefix;
  await app.page.evaluate(() => localStorage.removeItem('sparcd-uploader-discovery'));
  if (state === 'disconnected') {
    await app.reopenInNewTab();
    await app.page.getByRole('button', { name: 'Login later', exact: true }).click();
  } else {
    if (state === 'removed') app.s3.delete(BUCKET_A, `Collections/${UUID_A}/collection.json`);
    else {
      expect(state).toBe('failed');
      app.notes.discoveryFailures = 0;
      await app.page.route('**/*', async (route) => {
        const request = route.request();
        if (request.headers().authorization && new URL(request.url()).pathname === '/' && request.method() === 'GET') {
          app.notes.discoveryFailures = Number(app.notes.discoveryFailures) + 1;
          await route.fulfill({ status: 403, contentType: 'application/xml', body: '<Error><Code>AccessDenied</Code><Message>Discovery denied</Message></Error>' });
        } else await route.fallback();
      });
    }
    await app.reopen();
  }
  await app.gotoSection('History');
  if (state === 'failed') await expect.poll(() => Number(app.notes.discoveryFailures)).toBeGreaterThanOrEqual(2);
});
Then('the History row retains its saved collection ID with an unavailable-name label', async ({ app }) => {
  const row = historyRow(app, app.notes.historyPrefix as string);
  await expect(row.getByText(`Collection name unavailable · ${UUID_A}`, { exact: false })).toBeVisible();
  await expect(row.getByText(`Storage bucket: ${BUCKET_A}`, { exact: true })).toBeVisible();
  await expect(row.getByText(COLLECTION_A_NAME, { exact: false })).toHaveCount(0);
});

When('a second History record has the same collection ID in a different bucket', async ({ app }) => {
  const [batch] = await app.readBatchRecords();
  app.notes.historyPrefix = batch.uploadPrefix;
  const prefix = `Collections/${UUID_A}/Uploads/unknown_collection_upload`;
  app.notes.unmatchedPrefix = prefix;
  await app.page.evaluate(async ({ batch, bucket, prefix }) => {
    const open = indexedDB.open('sparcd-uploader');
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const tx = db.transaction('batches', 'readwrite');
    tx.objectStore('batches').put({ ...batch, id: 'unmatched-history-record', targetBucket: bucket, uploadPrefix: prefix });
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  }, { batch, bucket: BUCKET_B, prefix });
  await app.gotoSection('New upload');
  await app.gotoSection('History');
});
Then('each History row identifies only its own collection', async ({ app }) => {
  const known = historyRow(app, app.notes.historyPrefix as string);
  const unknown = historyRow(app, app.notes.unmatchedPrefix as string);
  await expect(known.getByText(`${COLLECTION_A_NAME} · ${UUID_A}`, { exact: true })).toBeVisible();
  await expect(unknown.getByText(`Collection name unavailable · ${UUID_A}`, { exact: false })).toBeVisible();
  await expect(unknown.getByText(`Storage bucket: ${BUCKET_B}`, { exact: true })).toBeVisible();
  await expect(unknown.getByText(/Alpha Collection|Beta Collection/)).toHaveCount(0);
});

When('History has a long collection name on a phone-sized viewport', async ({ app }) => {
  const [batch] = await app.readBatchRecords();
  app.notes.historyPrefix = batch.uploadPrefix;
  const name = 'LongCollectionNameWithoutSpaces'.repeat(6);
  app.notes.longCollectionName = name;
  const key = `Collections/${UUID_A}/collection.json`;
  const doc = JSON.parse(app.s3.text(BUCKET_A, key)!);
  app.s3.put(BUCKET_A, key, JSON.stringify({ ...doc, nameProperty: name }), { contentType: 'application/json' });
  await app.page.evaluate(() => localStorage.removeItem('sparcd-uploader-discovery'));
  await app.page.setViewportSize({ width: 375, height: 812 });
  await app.reopen();
  await app.page.getByLabel('Section', { exact: true }).selectOption('history');
});
Then('the full collection name and ID wrap within the History row', async ({ app }) => {
  const row = historyRow(app, app.notes.historyPrefix as string);
  const label = row.getByText(`${app.notes.longCollectionName} · ${UUID_A}`, { exact: true });
  await expect(label).toBeVisible();
  const measurements = await label.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element);
    const rects = [...range.getClientRects()];
    const style = getComputedStyle(element);
    return {
      clipped: element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight,
      inside: rects.every((r) => r.left >= bounds.left - 1 && r.right <= bounds.right + 1),
      lines: new Set(rects.map((r) => Math.round(r.top))).size,
      whiteSpace: style.whiteSpace,
      textOverflow: style.textOverflow,
    };
  });
  expect(measurements.clipped).toBe(false);
  expect(measurements.inside).toBe(true);
  expect(measurements.lines).toBeGreaterThan(1);
  expect(measurements.whiteSpace).not.toBe('nowrap');
  expect(measurements.textOverflow).not.toBe('ellipsis');
  expect(await app.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
Given('a partial upload record has a temporary read failure', async ({ app }) => {
  await producePartialRun(app);
  await app.page.evaluate(() => {
    const original = IDBObjectStore.prototype.get;
    (window as unknown as { restoreBatchRead: () => void }).restoreBatchRead = () => { IDBObjectStore.prototype.get = original; };
    IDBObjectStore.prototype.get = function (key) {
      if (this.name === 'batches') throw new DOMException('Simulated record read failure', 'UnknownError');
      return original.call(this, key);
    };
  });
});
Then('History recovery is offered for the saved upload without unlocking Back', async ({ app }) => {
  await expect(app.page.getByText(/Retry again, or open History and resume this saved upload/)).toBeVisible();
  await expect(app.page.getByText(/Automatic recovery is unavailable/)).toHaveCount(0);
  await expect(app.page.getByRole('button', { name: 'Back', exact: true })).toBeDisabled();
  await app.page.evaluate(() => (window as unknown as { restoreBatchRead: () => void }).restoreBatchRead());
  await app.page.getByRole('button', { name: 'Open History', exact: true }).click();
  const records = await app.readBatchRecords();
  expect(records).toHaveLength(1);
  app.s3.putHooks.length = 0;
  const resume = app.page.getByRole('button', { name: 'Resume upload', exact: true });
  await expect(resume).toBeEnabled();
  await resume.click();
  await app.waitForRunPhase('done');
  const after = await app.readBatchRecords();
  expect(after).toHaveLength(1);
  expect(after[0].id).toBe(records[0].id);
  expect(after[0].uploadPrefix).toBe(records[0].uploadPrefix);

});

Given('the saved summary has {word} fields', async ({ app }, metadata: string) => {
  app.notes.summaryMetadata = metadata;
  const [batch] = await app.readBatchRecords();
  app.notes.savedSummary = batch;
  if (metadata !== 'legacy') return;
  await app.page.evaluate(async id => {
    const request = indexedDB.open('sparcd-uploader');
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    const transaction = db.transaction('batches', 'readwrite');
    const store = transaction.objectStore('batches');
    const read = store.get(id);
    read.onsuccess = () => {
      const batch = read.result;
      delete batch.requiredComments;
      batch.description = '';
      store.put(batch);
    };
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve(); transaction.onerror = () => reject(transaction.error);
    });
    db.close();
  }, batch.id);
});

Then('the resumed summary uses saved metadata without current wizard values', async ({ app }) => {
  const summary = app.page.locator('dl').filter({ hasText: 'Collection' });
  await expect(summary).toContainText('America/Phoenix');
  await expect(summary).not.toContainText('UNRELATED');
  await expect(summary).not.toContainText('Europe/Paris');
  await expect(summary).not.toContainText('2025-02-03');
  const comments = app.page.getByRole('button', { name: 'Comments', exact: true });
  if (app.notes.summaryMetadata === 'legacy') {
    await expect(summary).not.toContainText('Mountain range');
    await expect(summary).not.toContainText('Date collected');
    await expect(comments).toHaveCount(0);
  } else {
    await expect(summary).toContainText('Santa Catalina Mountains');
    await expect(summary).toContainText('2026-10-01');
    await expect(comments).toHaveAttribute('aria-expanded', 'false');
    await comments.focus();
    await app.page.keyboard.press('Enter');
    await expect(comments.locator('..')).toContainText('July retrieval');
    await expect(comments.locator('..')).not.toContainText('UNRELATED notes');
    await app.page.keyboard.press('Space');
    await expect(comments).toHaveAttribute('aria-expanded', 'false');
  }
});
