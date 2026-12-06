const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const source = readFileSync(`${__dirname}/../src/popup.js`, 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

async function popup({ deleteError = false, status = {state: 'done'} } = {}) {
  const elements = new Map();
  const requests = [];
  let finishDelete;
  const deletion = new Promise(resolve => { finishDelete = resolve; });
  function element() {
    return {
      children: [], value: '', textContent: '', disabled: false, hidden: false,
      addEventListener() {},
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; }
    };
  }
  vm.runInNewContext(source, {
    document: {
      getElementById: id => {
        if (!elements.has(id)) elements.set(id, element());
        return elements.get(id);
      },
      createElement: element
    },
    chrome: {
      tabs: { query: async () => [] },
      runtime: { sendMessage: async msg => {
        requests.push(msg);
        if (msg.type === 'STATUS') return status;
        if (msg.type === 'LIST_RECORDINGS') return { recordings: [{ name: 'hls-recording-2026-11-13T00-00-00-000Z.ts', bytes: 188 }] };
        if (msg.type === 'DELETE_RECORDING') {
          await deletion;
          if (deleteError) throw Error('Storage unavailable');
          return { ok: true };
        }
        return { ok: true };
      } }
    },
    confirm() { throw Error('Native modal dialogs must not be opened'); },
    setInterval() {}, setTimeout() {}
  });
  await tick();
  return { elements, requests, finishDelete };
}

test('delete confirms inline, supports cancel, and waits for storage without a native modal', async () => {
  const p = await popup();
  const row = p.elements.get('files').children[0];
  const [, exportButton, deleteButton] = row.children;
  await deleteButton.onclick();
  assert.equal(p.requests.some(r => r.type === 'DELETE_RECORDING'), false);
  const cancelButton = row.children.find(b => b.textContent === 'Cancel');
  assert.ok(cancelButton && !cancelButton.hidden);
  cancelButton.onclick();
  assert.equal(cancelButton.hidden, true);
  assert.equal(exportButton.hidden, false);
  assert.equal(p.requests.some(r => r.type === 'DELETE_RECORDING'), false);
  await deleteButton.onclick();
  const deleting = deleteButton.onclick();
  assert.equal(deleteButton.disabled, true);
  assert.equal(cancelButton.disabled, true);
  await deleteButton.onclick();
  assert.equal(p.requests.filter(r => r.type === 'DELETE_RECORDING').length, 1);
  p.finishDelete();
  await deleting;
  assert.equal(p.requests.at(-1).type, 'LIST_RECORDINGS');
});

test('delete rejection is shown and controls recover', async () => {
  const p = await popup({ deleteError: true });
  const row = p.elements.get('files').children[0];
  const deleteButton = row.children[2];
  await deleteButton.onclick();
  const deleting = deleteButton.onclick();
  p.finishDelete();
  await deleting;
  assert.match(p.elements.get('error').textContent, /Storage unavailable/);
  assert.equal(deleteButton.disabled, false);
});

test('elapsed time freezes after recording failure', async () => {
  const p = await popup({status:{state:'error',startedAt:1000,endedAt:6500,error:'Failed'}});
  assert.equal(p.elements.get('elapsed').textContent,'00:05');
  assert.equal(p.elements.get('stop').disabled,true);
});

test('saved TS conversion sends the selected file name without exporting it', async () => {
  const p = await popup();
  const row = p.elements.get('files').children[0];
  const convert = row.children.find(button => button.textContent === 'Convert to MP4');
  assert.ok(convert);
  p.elements.get('outputName').value = 'Saved workshop';
  await convert.onclick();
  const request = p.requests.find(msg => msg.type === 'CONVERT_SAVED_TS');
  assert.equal(request.name, 'hls-recording-2026-11-13T00-00-00-000Z.ts');
  assert.equal(request.outputName, 'Saved workshop');
  assert.equal(p.requests.some(msg => msg.type === 'EXPORT_RECORDING'), false);
});
