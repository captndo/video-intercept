import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

const root = fileURLToPath(new URL('../..', import.meta.url));
const serveOnly = process.argv[2] === '--serve';
const host = resolve((serveOnly ? undefined : process.argv[2]) || join(root, 'mp4walker/target/release/mp4walker-native'));
const brave = process.env.BRAVE || 'brave';
const extension = join(root, 'extension/src');
const work = await mkdtemp(join(tmpdir(), 'video-intercept-brave-'));
const profile = join(work, 'config', 'BraveSoftware', 'Brave-Browser');
const fixtures = join(work, 'fixtures');
const output = join(work, 'output');
const env = {...process.env, XDG_CONFIG_HOME:join(work, 'config'), XDG_DATA_HOME:join(work, 'data')};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(description, action, timeout = 20_000) {
  const end = Date.now() + timeout;
  let lastError;
  do {
    try {
      const result = await action();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await delay(120);
  } while (Date.now() < end);
  throw Error(`Timed out waiting for ${description}`, {cause:lastError});
}

async function setupFixtures() {
  await mkdir(fixtures);
  await mkdir(output);
  const video = ['-f','lavfi','-i','testsrc2=size=128x72:rate=12'];
  const audio = ['-f','lavfi','-i','sine=frequency=440:sample_rate=48000'];
  const vCodec = ['-c:v','libx264','-preset','ultrafast','-g','12','-threads','1'];
  const aCodec = ['-c:a','aac'];
  const generate = args => execFileSync('ffmpeg', ['-nostdin','-v','error',...args], {cwd:fixtures, stdio:'pipe'});
  generate([...video,...audio,'-t','3',...vCodec,...aCodec,'-f','hls','-hls_time','1','-hls_list_size','0',
    '-hls_segment_filename','ts-%d.ts','plain.m3u8']);
  for (const [prefix, args, name] of [
    ['video',[...video,'-t','3',...vCodec],'clip_72.m3u8'],
    ['audio',[...audio,'-t','3',...aCodec],'clip_AAC_64_t0.m3u8']
  ]) {
    generate([...args,'-f','hls','-hls_time','1','-hls_list_size','0','-hls_segment_type','fmp4',
      '-hls_fmp4_init_filename',`${prefix}-init.mp4`,'-hls_segment_filename',`${prefix}-%d.m4s`,name]);
  }
}

function assertPlayableMp4(path, minimumDuration = 2) {
  const info = JSON.parse(execFileSync('ffprobe', ['-v','error','-show_entries','stream=codec_type:format=duration','-of','json',path]));
  assert.deepEqual(info.streams.map(track => track.codec_type), ['video','audio']);
  assert.ok(Number(info.format.duration) > minimumDuration);
}

class CDP {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.next = 0;
    this.pending = new Map();
    this.socket.addEventListener('message', event => {
      const msg = JSON.parse(event.data);
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(Error(msg.error.message));
      else waiter.resolve(msg.result);
    });
  }

  send(method, params = {}, sessionId) {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject});
      this.socket.send(JSON.stringify({id, method, params, sessionId}));
    });
  }

  async attach(targetId) {
    const {sessionId} = await this.send('Target.attachToTarget', {targetId, flatten:true});
    return {
      send:(method, params) => this.send(method, params, sessionId),
      run:async expression => {
        const result = await this.send('Runtime.evaluate', {expression, awaitPromise:true, returnByValue:true, userGesture:true}, sessionId);
        if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        return result.result.value;
      }
    };
  }
}

let browser, cdp, browserError = '', segmentDelay = 0, rejectFirstSegment = false;
const fixtureServer = createServer(async (req, res) => {
  const file = basename(new URL(req.url, 'http://localhost').pathname);
  if (!file) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.end(`<!doctype html><meta charset="utf-8"><title>Local HLS fixture</title>
      <h1>Local HLS fixture</h1>
      <button onclick="load(['plain.m3u8'])">Load MPEG-TS playlist</button>
      <button onclick="load(['clip_72.m3u8','clip_AAC_64_t0.m3u8'])">Load split CMAF playlists</button>
      <p id="status" role="status"></p>
      <script>
      async function load(paths) {
        for (const path of paths) await (await fetch(path)).text();
        document.getElementById('status').textContent = 'Open the HLS Recorder popup and start recording.';
      }
      </script>`);
  }
  if (rejectFirstSegment && file === 'ts-0.ts') return res.writeHead(403).end();
  try {
    if (segmentDelay && /\.(ts|m4s)$/.test(file)) await delay(segmentDelay);
    const info = await stat(join(fixtures, file));
    res.setHeader('Content-Length', info.size);
    if (file.endsWith('.m3u8')) res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    createReadStream(join(fixtures, file)).pipe(res);
  } catch {
    res.writeHead(404).end();
  }
});

async function smokeTest(mediaOrigin) {
  if (process.platform !== 'linux') throw Error('This isolated Brave smoke runner uses Linux XDG profile directories.');
  browser = spawn(brave, [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-sync', '--disable-component-update', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, `--load-extension=${extension}`, 'about:blank'
  ], {env, stdio:['ignore', 'ignore', 'pipe']});
  browser.stderr.on('data', data => { browserError = (browserError + data).slice(-6000); });
  await until('Brave debug port', async () => {
    const [port, path] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split('\n');
    cdp = new CDP(`ws://127.0.0.1:${port}${path}`);
    await once(cdp.socket, 'open');
    return true;
  });
  const worker = await until('extension service worker', async () => {
    const {targetInfos} = await cdp.send('Target.getTargets');
    return targetInfos.find(target => target.type === 'service_worker' && /^chrome-extension:\/\//.test(target.url)
      && target.url.endsWith('/background.js'));
  });
  const extensionOrigin = worker.url.slice(0, worker.url.lastIndexOf('/'));
  const extensionId = extensionOrigin.split('/').at(-1);
  execFileSync(host, ['install', extensionId], {env, stdio:'pipe'});

  async function tab(url) {
    const {targetId} = await cdp.send('Target.createTarget', {url});
    return {targetId, ...await cdp.attach(targetId)};
  }
  const settings = await tab(`${extensionOrigin}/options.html`);
  await until('settings page', () => settings.run("!!document.querySelector('#settings')"));
  await settings.run(`document.querySelector('#nativeEnabled').checked = true;
    document.querySelector('#outputDirectory').value = ${JSON.stringify(output)};
    document.querySelector('#settings').requestSubmit()`);
  await until('saved settings', () => settings.run("document.querySelector('#feedback').textContent === 'Settings saved.'"));
  await settings.run("document.querySelector('#check').click()");
  await until('installed native host', async () => {
    const status = await settings.run("document.querySelector('#feedback').textContent");
    if (status.includes('connected') && status.includes('FFmpeg available')) return status;
    if (status.includes('could not') || status.includes('unavailable')) throw Error(status);
  });
  console.log('Brave negotiated native protocol v1 and found FFmpeg.');

  const media = await tab(mediaOrigin);
  await until('local fixture page', () => media.run("document.title === 'Local HLS fixture'"));
  let popup = await tab(`${extensionOrigin}/popup.html`);
  const nativeStatus = () => popup.run("chrome.runtime.sendMessage({target:'background',type:'STATUS'})");
  for (const [format, paths] of [['ts', ['plain.m3u8']], ['cmaf', ['clip_72.m3u8','clip_AAC_64_t0.m3u8']]]) {
    segmentDelay = format === 'cmaf' ? 350 : 0;
    await cdp.send('Target.activateTarget', {targetId:media.targetId});
    await media.run(`(async () => { for (const path of ${JSON.stringify(paths)}) await (await fetch(path)).text(); })()`);
    await until(`${format} detection`, () => popup.run(`(async () => {
      await detect(); return !document.querySelector('#start').disabled &&
        document.querySelector('#detected').textContent.includes(${JSON.stringify(format === 'ts' ? 'HLS playlist detected' : 'CMAF video')});
    })()`));
    await popup.run(`document.querySelector('#outputName').value = 'Workshop.mp4';
      document.querySelector('#start').click()`);
    await until(`${format} job start`, async () => {
      const status = await nativeStatus();
      const popupError = await popup.run("document.querySelector('#error').textContent");
      if (status?.error || popupError) throw Error(JSON.stringify({status, popupError}));
      return status?.format === format && status?.backend === 'native' && status;
    });
    if (format === 'cmaf') {
      await cdp.send('Target.closeTarget', {targetId:popup.targetId});
      popup = await tab(`${extensionOrigin}/popup.html`);
    }
    const result = await until(`${format} published output`, async () => {
      const status = await nativeStatus();
      if (status?.error) throw Error(JSON.stringify(status));
      return status?.state === 'done' && status?.format === format && status?.outputPath && status;
    });
    assertPlayableMp4(result.outputPath);
    assert.equal(basename(result.outputPath), format === 'ts' ? 'Workshop.mp4' : 'Workshop (2).mp4');
    console.log(`Brave recorded ${format} and published a playable MP4.`);
  }
  assert.equal((await readdir(output)).length, 2);

  segmentDelay = 0;
  rejectFirstSegment = true;
  await cdp.send('Target.activateTarget', {targetId:media.targetId});
  await media.run("fetch('plain.m3u8').then(r => r.text())");
  await until('MPEG-TS failure fixture detection', () => popup.run(`(async () => {
    await detect(); return !document.querySelector('#start').disabled &&
      document.querySelector('#detected').textContent.includes('HLS playlist detected');
  })()`));
  await popup.run("document.querySelector('#start').click()");
  const failed = await until('failed native recording', async () => {
    const status = await nativeStatus();
    return status?.state === 'error' && !status.captureBusy && status;
  });
  assert.equal(failed.bytes, 0);
  assert.equal(failed.errorCode, 'SOURCE_HTTP_403');
  assert.equal(failed.error, 'The source returned HTTP 403 for segment 0.');
  await until('popup displays the source failure', () => popup.run(
    "document.querySelector('#error').textContent === 'The source returned HTTP 403 for segment 0.'"
  ));
  assert.equal((await readdir(output)).length, 2);
  rejectFirstSegment = false;
  console.log('Brave displayed the source HTTP 403 after the native host aborted capture.');

  async function startSlowRecording() {
    segmentDelay = 750;
    await cdp.send('Target.activateTarget', {targetId:media.targetId});
    await media.run("fetch('plain.m3u8').then(r => r.text())");
    await until('slow fixture detection', () => popup.run(`(async () => {
      await update(); await detect(); return !document.querySelector('#start').disabled &&
        document.querySelector('#detected').textContent.includes('HLS playlist detected');
    })()`));
    await popup.run("document.querySelector('#start').click()");
    return until('first committed segment', async () => {
      const status = await nativeStatus();
      const error = await popup.run("document.querySelector('#error').textContent");
      if (error || status?.error) throw Error(JSON.stringify({status, error}));
      return status?.state === 'recording' && status?.bytes > 0 && status;
    });
  }

  const stoppedJob = await startSlowRecording();
  await until('Stop & save control', () => popup.run("!document.querySelector('#stop').disabled"));
  await popup.run("document.querySelector('#stop').click()");
  const stopped = await until('MP4 published after Stop & save', async () => {
    const status = await nativeStatus();
    if (status?.error) throw Error(JSON.stringify(status));
    return status?.jobId === stoppedJob.jobId && status.state === 'done' && status.outputPath && status;
  });
  assertPlayableMp4(stopped.outputPath, 0.5);
  assert.equal((await readdir(output)).length, 3);
  console.log('Brave published a playable MP4 after Stop & save on a receiving MPEG-TS job.');

  const cancelledJob = await startSlowRecording();
  await until('cancel control', () => popup.run("!document.querySelector('#cancel').disabled"));
  await popup.run("document.querySelector('#cancel').click()");
  await until('cancelled job', async () => {
    const status = await nativeStatus();
    return status?.jobId === cancelledJob.jobId && status.state === 'cancelled';
  });
  assert.equal((await readdir(output)).length, 3);
  console.log('Brave cancelled a receiving job without publishing a file.');

  const interruptedJob = await startSlowRecording();
  await popup.send('ServiceWorker.enable');
  await popup.send('ServiceWorker.stopAllWorkers');
  const interrupted = await until('interrupted job reconciled after worker restart', async () => {
    const status = await nativeStatus();
    return status?.jobId === interruptedJob.jobId && status.state === 'error' && !status.reconcile && status;
  });
  assert.equal(interrupted.errorCode, 'INTERRUPTED');
  assert.ok(interrupted.endedAt > interrupted.startedAt);
  assert.equal((await readdir(output)).length, 3);
  segmentDelay = 0;
  console.log('Brave recovered an interrupted job after a forced service worker restart.');
  execFileSync(host, ['uninstall'], {env, stdio:'pipe'});
  await settings.run("document.querySelector('#check').click()");
  await until('Brave reports the missing host registration', () => settings.run(
    "/native messaging host not found/i.test(document.querySelector('#feedback').textContent)"
  ));
  await cdp.send('Target.activateTarget', {targetId:media.targetId});
  await media.run("fetch('plain.m3u8').then(r => r.text())");
  await until('fallback detection', () => popup.run("!document.querySelector('#start').disabled"));
  await popup.run("document.querySelector('#start').click()");
  const fallback = await until('OPFS fallback recording', async () => {
    const status = await nativeStatus();
    return status?.state === 'done' && status?.backend === 'opfs' && status;
  });
  assert.match(fallback.fallback, /native recording host/i);
  const listSaved = () => popup.run("chrome.runtime.sendMessage({target:'background',type:'LIST_RECORDINGS'})");
  const saved = (await listSaved()).recordings.find(file => file.name.endsWith('.ts') && file.bytes > 0);
  assert.ok(saved);
  console.log('Removing the native registration restored OPFS fallback and exportable storage.');

  execFileSync(host, ['install', extensionId], {env, stdio:'pipe'});
  await settings.run(`document.querySelector('#nativeEnabled').checked = false;
    document.querySelector('#settings').requestSubmit()`);
  await until('automatic native recording disabled', () => settings.run(
    "chrome.storage.local.get('nativeEnabled').then(settings => settings.nativeEnabled === false)"
  ));
  await popup.run('refreshFiles()');
  await until('saved TS conversion button', () => popup.run(
    "!!document.querySelector('.convert-ts:enabled')"
  ));
  await popup.run(`document.querySelector('#outputName').value = 'Saved workshop';
    document.querySelector('.convert-ts:enabled').click()`);
  const converted = await until('playable MP4 from OPFS', async () => {
    const status = await nativeStatus();
    const error = await popup.run("document.querySelector('#error').textContent");
    if (error || status?.error) throw Error(JSON.stringify({status, error}));
    return status?.source === 'saved-ts' && status.state === 'done' && status.outputPath && status;
  });
  assertPlayableMp4(converted.outputPath);
  assert.equal(basename(converted.outputPath), 'Saved workshop.mp4');
  assert.equal((await readdir(output)).length, 4);
  assert.deepEqual((await listSaved()).recordings.find(file => file.name === saved.name), saved);
  console.log('Brave converted a saved OPFS MPEG-TS recording into MP4 and kept the original.');
}

try {
  await setupFixtures();
  fixtureServer.listen(0, '127.0.0.1');
  await once(fixtureServer, 'listening');
  const mediaOrigin = `http://127.0.0.1:${fixtureServer.address().port}`;
  if (serveOnly) {
    console.log(`Open ${mediaOrigin} in Brave. Press Ctrl-C to stop the fixture server.`);
    await Promise.race([once(process, 'SIGINT'), once(process, 'SIGTERM')]);
  } else {
    await smokeTest(mediaOrigin);
  }
} catch (error) {
  console.error(error, '\n', browserError);
  process.exitCode = 1;
} finally {
  cdp?.socket.close();
  if (browser && browser.exitCode === null && browser.signalCode === null) {
    browser.kill('SIGTERM');
    await Promise.race([once(browser, 'exit'), delay(5000)]);
    if (browser.exitCode === null && browser.signalCode === null) browser.kill('SIGKILL');
  }
  fixtureServer.closeAllConnections();
  fixtureServer.close();
  await rm(work, {recursive:true, force:true});
}
