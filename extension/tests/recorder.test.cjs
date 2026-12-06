const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const source = ['native-http.js', 'storage.js', 'recorder.js']
  .map(file => readFileSync(`${__dirname}/../src/${file}`, 'utf8')).join('\n');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function recorder({ ended = true, holdWrite = false, downloadError = false, closeError = false, count = 1, uploadError = false, segmentStatus, savedBytes } = {}) {
  let listener;
  let committed = false;
  let removed = false;
  let downloads = 0;
  const requested = [];
  const commands = [];
  const uploaded = [];
  const slices = [];
  const writing = deferred();
  const releaseWrite = deferred();
  const file = { size: 188, lastModified: 1 };
  const handle = {
    kind: 'file',
    getFile: async () => savedBytes ? {
      ...file, size:savedBytes.length,
      slice(start, end) {
        slices.push([start, end]);
        return new Blob([savedBytes.subarray(start, end)]);
      }
    } : ({ ...file, size: committed ? file.size : 0 }),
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
    TextDecoder, URL: BlobURL, AbortSignal, AbortController, Date: TestDate,
    navigator: { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) } },
    chrome: { runtime: { id:'test', getURL:path=>'chrome-extension://test/'+path,
      sendMessage:async msg => (commands.push(msg), {ok:true}), onMessage: { addListener: fn => { listener = fn; } } } },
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
    setTimeout:queueMicrotask,
    fetch: async (url, opts) => {
      if (opts.method === 'PUT') {
        uploaded.push(...opts.body);
        writing.resolve();
        if (holdWrite) await releaseWrite.promise;
        if (uploadError) return {ok:false, status:507};
        return {ok:true, json:async () => ({next_offset:Number(new URL(url).searchParams.get('offset')) + opts.body.byteLength})};
      }
      requested.push(url);
      if (segmentStatus && url.endsWith('.ts')) return {ok:false, status:segmentStatus};
      return {
      ok: true,
      arrayBuffer: async () => url.endsWith('.ts')
        ? Uint8Array.from({ length: 188 }, (_, i) => i === 0 ? 0x47 : 0).buffer
        : new TextEncoder().encode(`#EXTM3U\n${Array.from({length:count},(_,i)=>`#EXTINF:4,\nsegment${i}.ts\n`).join('')}${ended ? '#EXT-X-ENDLIST' : ''}`).buffer
      };
    }
  });
  vm.runInContext(source, context);
  return {
    send: (type, fields = {}) => new Promise(resolve => listener({ target: 'recorder', type, ...fields }, {id:'test',url:'chrome-extension://test/background.js'}, resolve)),
    finished: () => vm.runInContext('state.run', context),
    writing: writing.promise,
    requested, commands, uploaded, slices,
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

const native = {
  backend:'native', jobId:'0c21d593-3cf0-4b43-9a9d-c492f42d7839',
  url:'https://example.test/recording.m3u8',
  connection:{endpoint:'http://127.0.0.1:12345', secret:'ab'.repeat(32), tracks:['input'], maxChunk:1024, targetChunk:512}
};

test('native Stop and save waits for the pending append, then finalizes exactly once', async () => {
  const run = recorder({holdWrite:true, ended:false});
  await run.send('START', native);
  await run.writing;
  await run.send('STOP');
  assert.equal(run.commands.length, 0);
  run.releaseWrite();
  await run.finished();
  assert.equal(run.commands.length, 1);
  assert.equal(run.commands[0].type, 'NATIVE_FINALIZE');
  assert.equal(run.commands[0].trackSizes.input, 188);
  assert.equal(run.downloads, 0);
});

test('native Cancel stops the recorder and leaves host cancellation to the service worker', async () => {
  const run = recorder({holdWrite:true, ended:false});
  await run.send('START', native);
  await run.writing;
  await run.send('CANCEL');
  run.releaseWrite();
  await run.finished();
  assert.deepEqual(run.commands, []);
  assert.equal((await run.send('STATUS')).state, 'cancelled');
});

test('native disk failure bypasses media retries, OPFS, and conversion', async () => {
  const run = recorder({uploadError:true});
  await run.send('START', native);
  await run.finished();
  const status = await run.send('STATUS');
  assert.equal(status.errorCode, 'DISK_FULL');
  assert.equal(status.state, 'error');
  assert.equal(status.bytes, 0);
  assert.equal(run.requested.filter(url => url.endsWith('.ts')).length, 1);
  assert.deepEqual(run.commands.map(cmd => cmd.type), ['NATIVE_ABORT']);
  assert.equal(run.commands[0].failure.code, 'DISK_FULL');
  assert.equal(run.commands[0].failure.message, status.error);
  assert.equal(run.downloads, 0);
});

test('a rejected first segment keeps its source HTTP error when native recording aborts', async () => {
  const run = recorder({segmentStatus:403});
  await run.send('START', {...native, url:'https://example.test/private-path/recording.m3u8?token=redacted'});
  await run.finished();
  const status = await run.send('STATUS');
  assert.equal(status.errorCode, 'SOURCE_HTTP_403');
  assert.equal(status.error, 'The source returned HTTP 403 for segment 0.');
  assert.equal(status.segments, 0);
  assert.equal(status.retryCount, 3);
  assert.deepEqual(run.commands.map(cmd => cmd.type), ['NATIVE_ABORT']);
  assert.equal(run.commands[0].failure.code, status.errorCode);
  assert.equal(run.commands[0].failure.message, status.error);
});

test('a saved TS is read in bounded slices and finalized with the exact source bytes', async () => {
  const savedBytes = Uint8Array.from({length:188}, (_, index) => index);
  const run = recorder({savedBytes, holdWrite:true});
  const name = 'hls-recording-2026-11-13T00-00-00-000Z.ts';
  const started = await run.send('START_SAVED_TS', {...native, name,
    connection:{...native.connection, targetChunk:64}});
  assert.equal(started.source, 'saved-ts');
  await run.writing;
  assert.deepEqual(run.slices, [[0, 64]]);
  assert.match((await run.send('DELETE_RECORDING', {name})).error, /active recording/);
  assert.equal((await run.send('STOP')).state, 'recording');
  run.releaseWrite();
  await run.finished();
  assert.deepEqual(run.slices, [[0, 64], [64, 128], [128, 192]]);
  assert.deepEqual(run.uploaded, [...savedBytes]);
  assert.equal(run.commands.length, 1);
  assert.equal(run.commands[0].type, 'NATIVE_FINALIZE');
  assert.equal(run.commands[0].trackSizes.input, savedBytes.length);
  assert.deepEqual(run.requested, []);
  assert.equal(run.removed, false);
  assert.equal(run.downloads, 0);
});
