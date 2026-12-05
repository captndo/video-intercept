const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const source = readFileSync(`${__dirname}/../src/recorder.js`, 'utf8');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function recorder({ ended = true, holdWrite = false, downloadError = false, closeError = false, count = 1 } = {}) {
  let listener;
  let committed = false;
  let removed = false;
  let downloads = 0;
  const requested = [];
  const writing = deferred();
  const releaseWrite = deferred();
  const file = { size: 188, lastModified: 1 };
  const handle = {
    kind: 'file',
    getFile: async () => ({ ...file, size: committed ? file.size : 0 }),
    createWritable: async () => ({
      write: async () => {
        writing.resolve();
        if (holdWrite) await releaseWrite.promise;
      },
      close: async () => {
        if (closeError) throw Error('Disk write failed');
        committed = true;
      }
    })
  };
  const dir = {
    getFileHandle: async () => handle,
    removeEntry: async () => { removed = true; },
    async *entries() { yield ['hls-recording-2026-11-13T00-00-00-000Z.ts', handle]; }
  };
  class BlobURL extends URL {
    static createObjectURL() { return 'blob:recording'; }
    static revokeObjectURL() {}
  }
  let now = Date.now();
  class TestDate extends Date {
    static now() { return now++; }
  }
  const context = vm.createContext({
    TextDecoder, URL: BlobURL, AbortSignal, Date: TestDate,
    navigator: { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) } },
    chrome: { runtime: { onMessage: { addListener: fn => { listener = fn; } } } },
    document: {
      body: { appendChild() {} },
      createElement: () => ({
        click() {
          if (downloadError) throw Error('Download blocked');
          assert.equal(committed, true, 'download must wait for the disk commit');
          downloads++;
        },
        remove() {}
      })
    },
    setTimeout() {},
    fetch: async url => (requested.push(url), {
      ok: true,
      arrayBuffer: async () => url.endsWith('.ts')
        ? Uint8Array.from({ length: 188 }, (_, i) => i === 0 ? 0x47 : 0).buffer
        : new TextEncoder().encode(`#EXTM3U\n${Array.from({length:count},(_,i)=>`#EXTINF:4,\nsegment${i}.ts\n`).join('')}${ended ? '#EXT-X-ENDLIST' : ''}`).buffer
    })
  });
  vm.runInContext(source, context);
  return {
    send: (type, fields = {}) => new Promise(resolve => listener({ target: 'recorder', type, ...fields }, {}, resolve)),
    finished: () => vm.runInContext('state.run', context),
    writing: writing.promise,
    requested,
    releaseWrite: releaseWrite.resolve,
    allowDownload: () => { downloadError = false; },
    get downloads() { return downloads; },
    get removed() { return removed; }
  };
}

for (const finish of ['end of playlist', 'time limit', 'manual stop']) {
  test(`${finish}: commit, export once, and report success`, async () => {
    const r = recorder({ ended: finish === 'end of playlist', holdWrite: finish === 'manual stop' });
    await r.send('START', { url: 'https://example.test/live.m3u8', maxMinutes: finish === 'time limit' ? 1e-9 : 0 });
    if (finish === 'manual stop') {
      await r.writing;
      await r.send('STOP');
      r.releaseWrite();
    }
    await r.finished();
    const status = await r.send('STATUS');
    assert.equal(status.state, 'done');
    assert.equal(status.error, '');
    assert.equal(status.bytes, 188);
    assert.equal(r.downloads, 1);
    assert.equal((await r.send('EXPORT_RECORDING', { name: status.fileName })).ok, true);
    assert.equal(r.downloads, 2, 'saved recording remains exportable');
    assert.equal((await r.send('DELETE_RECORDING', { name: status.fileName })).ok, true);
    assert.equal(r.removed, true);
  });
}

test('active file cannot be exported or deleted', async () => {
  const r = recorder({ holdWrite: true });
  await r.send('START', { url: 'https://example.test/live.m3u8' });
  await r.writing;
  const { fileName } = await r.send('STATUS');
  assert.match((await r.send('EXPORT_RECORDING', { name: fileName })).error, /Stop recording/);
  assert.match((await r.send('DELETE_RECORDING', { name: fileName })).error, /active recording/);
  assert.equal(r.removed, false);
  await r.send('STOP');
  r.releaseWrite();
  await r.finished();
});

test('download failure does not misreport a committed recording as failed', async () => {
  const r = recorder({ downloadError: true });
  await r.send('START', { url: 'https://example.test/live.m3u8' });
  await r.finished();
  const status = await r.send('STATUS');
  assert.equal(status.state, 'done');
  assert.equal(status.error, '');
  assert.match(status.lastMessage, /saved.*download/i);
  assert.match(status.exportError, /Download blocked/);
  assert.equal((await r.send('LIST_RECORDINGS')).recordings[0].bytes, 188);
  r.allowDownload();
  assert.equal((await r.send('EXPORT_RECORDING', { name: status.fileName })).ok, true);
  assert.equal((await r.send('STATUS')).exportError, '');
});

test('disk commit failure remains a recording error and never downloads', async () => {
  const r = recorder({ closeError: true });
  await r.send('START', { url: 'https://example.test/live.m3u8' });
  await r.finished();
  assert.equal((await r.send('STATUS')).state, 'error');
  assert.match((await r.send('STATUS')).error, /Disk write failed/);
  assert.equal(r.downloads, 0);
});


test('finite VOD consumes every segment in order without waiting for playback', async () => {
  const r = recorder({ count: 4 });
  await r.send('START', { url: 'https://example.test/vod.m3u8' });
  await r.finished();
  const s = await r.send('STATUS');
  assert.equal(s.state, 'done');
  assert.equal(s.vod, true);
  assert.equal(s.segments, 4);
  assert.equal(s.totalSegments, 4);
  assert.equal(s.mediaSeconds, 16);
  assert.equal(s.totalMediaSeconds, 16);
  assert.deepEqual(r.requested.filter(u=>u.endsWith('.ts')).map(u=>new URL(u).pathname), ['/segment0.ts','/segment1.ts','/segment2.ts','/segment3.ts']);
});

test('VOD limit counts media duration rather than wall-clock time', async () => {
  const r = recorder({ count: 4 });
  await r.send('START', { url: 'https://example.test/vod.m3u8', maxMinutes: 0.1 });
  await r.finished();
  const s = await r.send('STATUS');
  assert.equal(s.state, 'done');
  assert.equal(s.segments, 2);
  assert.equal(s.totalSegments, 2);
  assert.equal(s.mediaSeconds, 8);
  assert.equal(r.requested.filter(u=>u.endsWith('.ts')).length, 2);
});
