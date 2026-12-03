import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { ExplorerDb, NO_FILTERS, accountKey, applyFilters, buildModel, camtrapPackage, checkPhotoFiles, missingKeys, syncCollection, type Source } from '../src/data';
import { parseMedia, parseObservations, serializeMedia, serializeObservations, type Media } from '@sparcd/camtrap';
import { FakeS3, putUpload } from './support/fakeS3';
import { collectionRef, deployment, observation } from './support/fixtures';

let dbCount = 0;
const REF = collectionRef('Test', 'abc');
const ACCOUNT = accountKey({ endpoint: 'https://server.example.org', accessKey: 'reader' });
const folderOf = (stamp: string) => `Collections/${REF.uuid}/Uploads/${stamp}/`;
const row = (stamp: string, file: string): Media => {
  const path = `${folderOf(stamp)}${file}`;
  return { mediaId: path, deploymentId: 'test:ZZ01', mediaPath: path, fileName: file, timestamp: '', mimeType: 'image/jpeg', comments: '' };
};

/** Two uploads: u1 lists a.jpg (there) and b.jpg (never arrived); u2 lists c.jpg (there). */
async function setup() {
  const s3 = new FakeS3();
  const db = new ExplorerDb(`files-test-${++dbCount}`);
  const source: Source = { client: s3, db, account: ACCOUNT };
  for (const [stamp, files] of [['u1', ['a.jpg', 'b.jpg']], ['u2', ['c.jpg']]] as const) {
    putUpload(s3, REF.bucket, REF.uuid, stamp, { deployments: [deployment('ZZ01', 'Ridge', 12.5, -100.25)], media: files.map((f) => row(stamp, f)) });
  }
  s3.put(REF.bucket, `${folderOf('u1')}a.jpg`, 'jpeg').put(REF.bucket, `${folderOf('u2')}c.jpg`, 'jpeg');
  const loaded = [await syncCollection(source, REF)];
  s3.resetCounts();
  return { s3, db, source, loaded };
}

describe('photo files media.csv lists but storage lacks', () => {
  it('are the media rows whose key the listing lacks', () => {
    const listed = new Set(['x/a.jpg', 'x/c.jpg']);
    expect(missingKeys([{ mediaPath: 'x/a.jpg' }, { mediaPath: 'x/b.jpg' }, { mediaPath: 'x/extra/c.jpg' }], listed)).toEqual([
      'x/b.jpg',
      'x/extra/c.jpg',
    ]);
  });

  it('are found by listing every visible upload folder, every page', async () => {
    const { s3, source, loaded } = await setup();
    s3.pageSize = 2;
    expect(await checkPhotoFiles(source, loaded)).toEqual({
      missing: new Set([`${REF.bucket}/${folderOf('u1')}b.jpg`]),
      converted: new Map(),
      listed: expect.arrayContaining([`${REF.bucket}/${folderOf('u1')}`, `${REF.bucket}/${folderOf('u2')}`]),
      failed: 0,
    });
    expect(s3.lists.sort()).toEqual([`${REF.bucket}/${folderOf('u1')}**`, `${REF.bucket}/${folderOf('u2')}**`]);
    expect(s3.gets).toEqual([]);
  });

  it('are cached per folder by its media.csv ETag, so a reopen lists nothing', async () => {
    const { s3, source, loaded } = await setup();
    await checkPhotoFiles(source, loaded);
    s3.resetCounts();
    expect((await checkPhotoFiles(source, loaded)).missing.size).toBe(1);
    expect(s3.lists).toEqual([]);
  });

  it('are listed again for a folder whose media.csv changed, and for every folder on Refresh', async () => {
    const { s3, source, loaded } = await setup();
    await checkPhotoFiles(source, loaded);
    s3.put(REF.bucket, `${folderOf('u2')}media.csv`, serializeMedia([row('u2', 'c.jpg'), row('u2', 'd.jpg')]));
    const changed = [await syncCollection(source, REF)];
    s3.resetCounts();
    expect((await checkPhotoFiles(source, changed)).missing.size).toBe(2);
    expect(s3.lists).toEqual([`${REF.bucket}/${folderOf('u2')}**`]);

    s3.resetCounts();
    s3.put(REF.bucket, `${folderOf('u1')}b.jpg`, 'jpeg');
    expect((await checkPhotoFiles(source, changed, { force: true })).missing.size).toBe(1);
    expect(s3.lists.sort()).toEqual([`${REF.bucket}/${folderOf('u1')}**`, `${REF.bucket}/${folderOf('u2')}**`]);
  });

  it('keep each account apart', async () => {
    const { s3, db, source, loaded } = await setup();
    await checkPhotoFiles(source, loaded);
    s3.resetCounts();
    await checkPhotoFiles({ ...source, account: accountKey({ endpoint: 'https://server.example.org', accessKey: 'other' }) }, loaded);
    expect(s3.lists).toHaveLength(2);
    expect(await db.files.count()).toBe(4);
  });

  it('count a folder that fails to list as complete, and list it again next time', async () => {
    const { s3, source, loaded } = await setup();
    s3.failures.set(`${REF.bucket}/${folderOf('u1')}`, Object.assign(new Error('AccessDenied'), { $metadata: { httpStatusCode: 403 } }));
    expect(await checkPhotoFiles(source, loaded)).toEqual({ missing: new Set(), converted: new Map(), listed: [`${REF.bucket}/${folderOf('u2')}`], failed: 1 });
    s3.failures.clear();
    s3.resetCounts();
    expect((await checkPhotoFiles(source, loaded)).missing.size).toBe(1);
    expect(s3.lists).toEqual([`${REF.bucket}/${folderOf('u1')}**`]);
  });

  it("keep a folder's last answer when Refresh can't list it, and list it again next time", async () => {
    const { s3, source, loaded } = await setup();
    await checkPhotoFiles(source, loaded);
    const missing = new Set([`${REF.bucket}/${folderOf('u1')}b.jpg`]);
    for (const failure of [new TypeError('Failed to fetch'), Object.assign(new Error('AccessDenied'), { $metadata: { httpStatusCode: 403 } })]) {
      s3.failures.set(`${REF.bucket}/${folderOf('u1')}`, failure);
      expect(await checkPhotoFiles(source, loaded, { force: true })).toEqual({ missing, converted: new Map(), listed: [`${REF.bucket}/${folderOf('u2')}`], failed: 1 });
    }
    s3.failures.clear();
    s3.resetCounts();
    expect(await checkPhotoFiles(source, loaded)).toEqual({ missing, converted: new Map(), listed: [`${REF.bucket}/${folderOf('u1')}`], failed: 0 });
    expect(s3.lists).toEqual([`${REF.bucket}/${folderOf('u1')}**`]);
  });

  it('stop when cancelled, keeping only what finished', async () => {
    const { s3, db, source, loaded } = await setup();
    s3.latency = 20;
    s3.pageSize = 1;
    const controller = new AbortController();
    const check = checkPhotoFiles(source, loaded, { signal: controller.signal });
    setTimeout(() => controller.abort(new DOMException('Cancelled', 'AbortError')), 10);
    await expect(check).rejects.toThrow('Cancelled');
    expect(await db.files.count()).toBe(0);
  });
});

describe("videos SPARC'd web converted to mp4", () => {
  /** One upload whose media.csv still names `rows`, with `stored` in storage. */
  async function setupVideos(rows: string[], stored: string[]) {
    const s3 = new FakeS3();
    const db = new ExplorerDb(`files-test-${++dbCount}`);
    const source: Source = { client: s3, db, account: ACCOUNT };
    putUpload(s3, REF.bucket, REF.uuid, 'u1', { deployments: [deployment('ZZ01', 'Ridge', 12.5, -100.25)], media: rows.map((f) => row('u1', f)) });
    for (const f of stored) s3.put(REF.bucket, `${folderOf('u1')}${f}`, 'bytes');
    return { s3, db, source, loaded: [await syncCollection(source, REF)] };
  }
  const key = (file: string) => `${REF.bucket}/${folderOf('u1')}${file}`;

  it('are found under their mp4 name, and only a video with no file is missing', async () => {
    const { source, loaded } = await setupVideos(['A.MOV', 'sub/b.avi', 'C.AVI', 'd.mp4', 'e.jpg'], ['A.mp4', 'sub/b.mp4', 'd.mp4', 'e.jpg']);
    const check = await checkPhotoFiles(source, loaded);
    expect(check.missing).toEqual(new Set([key('C.AVI')]));
    expect(check.converted).toEqual(
      new Map([
        [key('A.MOV'), `${folderOf('u1')}A.mp4`],
        [key('sub/b.avi'), `${folderOf('u1')}sub/b.mp4`],
      ]),
    );
  });

  it('never claim an mp4 media.csv lists itself, nor one two rows could have become', async () => {
    const listed = await setupVideos(['a.mov', 'a.mp4'], ['a.mp4']);
    expect(await checkPhotoFiles(listed.source, listed.loaded)).toMatchObject({ missing: new Set([key('a.mov')]), converted: new Map() });
    const both = await setupVideos(['a.mov', 'a.avi'], ['a.mp4']);
    expect(await checkPhotoFiles(both.source, both.loaded)).toMatchObject({
      missing: new Set([key('a.mov'), key('a.avi')]),
      converted: new Map(),
    });
  });

  it('keep a mov or avi stored as it is, and a photo never becomes a video', async () => {
    const { source, loaded } = await setupVideos(['a.mov', 'b.jpg'], ['a.mov', 'a.mp4', 'b.mp4']);
    expect(await checkPhotoFiles(source, loaded)).toMatchObject({ missing: new Set([key('b.jpg')]), converted: new Map() });
  });

  it('are cached with the folder, and one a listing from before this knew as missing is listed again', async () => {
    const { s3, db, source, loaded } = await setupVideos(['a.mov'], ['a.mp4']);
    const first = await checkPhotoFiles(source, loaded);
    s3.resetCounts();
    expect((await checkPhotoFiles(source, loaded)).converted).toEqual(first.converted);
    expect(s3.lists).toEqual([]);
    const [{ converted: _, ...before }] = await db.files.toArray();
    await db.files.put({ ...before, missing: [`${folderOf('u1')}a.mov`] });
    expect(await checkPhotoFiles(source, loaded)).toMatchObject({ missing: new Set(), converted: first.converted });
    expect(s3.lists).toEqual([`${REF.bucket}/${folderOf('u1')}**`]);
  });

  it('count in the model and are read from where they are', async () => {
    const { source, loaded } = await setupVideos(['a.mov', 'b.avi'], ['a.mp4']);
    const { missing, converted } = await checkPhotoFiles(source, loaded);
    const model = buildModel(loaded, { missing, converted });
    expect(model.photos.map((p) => [p.fileName, p.video, p.missing, p.file])).toEqual([
      ['a.mov', true, false, `${folderOf('u1')}a.mp4`],
      ['b.avi', true, true, `${folderOf('u1')}b.avi`],
    ]);
    expect(applyFilters(model, NO_FILTERS).photos).toEqual([0]);
    // The converted file itself found gone later counts as missing.
    expect(buildModel(loaded, { missing: new Set([key('a.mp4')]), converted }).photos[0].missing).toBe(true);
  });

  it("count once when media.csv has since taken the mp4's name, though the folder can't be listed again", async () => {
    const { s3, source, loaded } = await setupVideos(['a.mov'], ['a.mp4']);
    await checkPhotoFiles(source, loaded);
    s3.put(REF.bucket, `${folderOf('u1')}media.csv`, serializeMedia([row('u1', 'a.mov'), row('u1', 'a.mp4')]));
    const changed = [await syncCollection(source, REF)];
    s3.failures.set(`${REF.bucket}/${folderOf('u1')}`, new TypeError('Failed to fetch'));
    const { missing, converted } = await checkPhotoFiles(source, changed);
    const model = buildModel(changed, { missing, converted });
    expect(model.photos.map((p) => [p.fileName, p.missing, p.file])).toEqual([
      ['a.mov', true, `${folderOf('u1')}a.mov`],
      ['a.mp4', false, `${folderOf('u1')}a.mp4`],
    ]);
  });

  it("keep the tags SPARC'd web saved under the mp4, here and in the Camtrap DP package, which names the stored file", async () => {
    const { s3, source } = await setupVideos(['a.mov'], ['a.mp4']);
    const tag = { ...observation('u1', 'a.mp4', 'ZZ01', '', { common: 'Bobcat', scientific: 'Lynx rufus' }), mediaId: `${folderOf('u1')}a.mp4` };
    const blank = { ...observation('u1', 'a.mov', 'ZZ01'), mediaId: `${folderOf('u1')}a.mov` };
    s3.put(REF.bucket, `${folderOf('u1')}observations.csv`, serializeObservations([blank, tag]));
    const loaded = [await syncCollection(source, REF)];
    const { missing, converted } = await checkPhotoFiles(source, loaded);
    const model = buildModel(loaded, { missing, converted });
    expect([model.photos.map((p) => p.tagged), model.detections.length]).toEqual([[true], 1]);
    const display = { coords: 'latlon', precision: { digits: 2 }, elevation: 'm' } as Parameters<typeof camtrapPackage>[3];
    const facts = { name: 'n', title: 't', created: '2026-12-03T00:00:00Z', contributor: 'c', filters: 'f' };
    const files = camtrapPackage(model, loaded, applyFilters(model, NO_FILTERS), display, facts);
    const stored = `${folderOf('u1')}a.mp4`;
    expect(parseMedia(files['media.csv']).map((m) => [m.mediaPath, m.fileName, m.mimeType])).toEqual([[stored, 'a.mp4', 'video/mp4']]);
    expect(parseObservations(files['observations.csv']).map((o) => [o.mediaId, o.scientificName])).toEqual([
      [stored, ''],
      [stored, 'Lynx rufus'],
    ]);
  });
});
