const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const source = readFileSync(`${__dirname}/../src/native-http.js`, 'utf8');
const connection = {
  endpoint:'http://127.0.0.1:11700', secret:'ab'.repeat(32), tracks:['input'], maxChunk:8, targetChunk:4
};

test('a lost acknowledgement queries the committed offset and replays identical bytes', async () => {
  const writes = [], commands = [];
  const context = vm.createContext({
    URL, AbortController, AbortSignal, Uint8Array, setTimeout:done => done(),
    chrome:{runtime:{sendMessage:async msg => {
      commands.push(msg.type);
      return {phase:'receiving', committed:{input:4}};
    }}},
    fetch:async (url, request) => {
      const offset = Number(new URL(url).searchParams.get('offset'));
      assert.equal(request.headers.Authorization, 'Bearer ' + connection.secret);
      assert.equal(request.credentials, 'omit');
      assert.equal(request.redirect, 'error');
      writes.push([offset, ...request.body]);
      if (writes.length === 1) throw new TypeError('Connection lost after write');
      return {ok:true, json:async () => ({next_offset:offset + request.body.length})};
    }
  });
  const storage = vm.runInContext(source + '\nnew NativeHttpStorageBackend()', context);
  const job = await storage.createJob({jobId:'test', connection});
  await storage.append(job, 'input', Uint8Array.of(1,2,3,4,5));
  assert.deepEqual(writes, [[0,1,2,3,4], [0,1,2,3,4], [4,5]]);
  assert.deepEqual(commands, ['NATIVE_OFFSET']);
  assert.equal(job.offsets.input, 5);
});

test('native upload settings accept only an HTTP IPv4 loopback endpoint', async () => {
  const storage = vm.runInNewContext(source + '\nnew NativeHttpStorageBackend()', {URL, AbortController});
  for (const endpoint of ['http://0.0.0.0:1234', 'http://127.0.0.1:1234/redirect', 'https://127.0.0.1:1234']) {
    await assert.rejects(storage.createJob({jobId:'test', connection:{...connection, endpoint}}), /invalid upload settings/i);
  }
});
