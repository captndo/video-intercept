// All recording happens through fetch(), never video.captureStream().
const state = {
  state: 'idle', url: '', segments: 0, bytes: 0, error: '', exportError: '',
  fileHandle: null, writer: null, fileName: '', keys: new Map(), maxMinutes: 0,
  running: false, stopping: false, run: null, startedAt: null, endedAt: null, mediaSeconds: 0,
  lastSequence: null, lastSegmentAt: null, retryCount: 0, lastMessage: '', gaps: 0, totalSegments: null, totalMediaSeconds: null, vod: false
};
const decoder = new TextDecoder();
const STORAGE_DIR = 'recordings';
const MAX_MINUTES = 720;

async function recordingDirectory() {
  return (await navigator.storage.getDirectory()).getDirectoryHandle(STORAGE_DIR, { create: true });
}

async function listRecordings() {
  const dir = await recordingDirectory();
  const result = [];
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind !== 'file' || ! /\.(ts|mp4)$/.test(name)) continue;
    const file = await handle.getFile();
    result.push({ name, bytes: file.size, modified: file.lastModified });
  }
  return result.sort((a,b) => b.modified-a.modified);
}

async function downloadRecording(name) {
  if (state.running && (name === state.fileName || name.endsWith('.mp4'))) throw Error('Stop recording before exporting this file');
  await downloadSavedFile(name);
}

// Finalization can download a committed file while the recorder is still busy.
// User-initiated exports must continue to reject the active recording above.
async function downloadSavedFile(name) {
  const dir = await recordingDirectory();
  const handle = await dir.getFileHandle(name);
  const file = await handle.getFile();
  if (!file.size) throw Error('Recording is empty');
  const blobUrl = URL.createObjectURL(file);
  const anchor = document.createElement('a');
  anchor.href = blobUrl;
  anchor.download = name;
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 120_000);
  }
}

async function deleteRecording(name) {
  if (state.running && (name === state.fileName || name.endsWith('.mp4'))) throw Error('Cannot delete an active recording');
  if (!/^hls-recording-[0-9TZ-]+(?:\.ts|-(?:video|audio)\.mp4)$/.test(name)) throw Error('Invalid recording name');
  await (await recordingDirectory()).removeEntry(name);
}

async function openRecording() {
  const dir = await recordingDirectory();
  state.fileName = `hls-recording-${new Date().toISOString().replace(/[:.]/g, '-')}.ts`;
  state.fileHandle = await dir.getFileHandle(state.fileName, { create: true });
  state.writer = await state.fileHandle.createWritable();
}

function status() {
  return {
    state: state.state, url: state.url, segments: state.segments,
    bytes: state.bytes, error: state.error, exportError: state.exportError, startedAt: state.startedAt, endedAt: state.endedAt,
    mediaSeconds: state.mediaSeconds, lastSequence: state.lastSequence,
    lastSegmentAt: state.lastSegmentAt, retryCount: state.retryCount,
    lastMessage: state.lastMessage, gaps: state.gaps, fileName: state.fileName, maxMinutes: state.maxMinutes, totalSegments: state.totalSegments, totalMediaSeconds: state.totalMediaSeconds, vod: state.vod
  };
}

function parseAttributes(input) {
  const result = {};
  // Handles quoted commas in HLS attribute lists.
  const re = /([A-Z0-9-]+)=("(?:[^"\\]|\\.)*"|[^,]*)/g;
  let match;
  while ((match = re.exec(input))) {
    let value = match[2];
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    result[match[1]] = value;
  }
  return result;
}

function parsePlaylist(text, baseUrl) {
  if (!text.trimStart().startsWith('#EXTM3U')) throw Error('Response is not an HLS playlist');
  const lines = text.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  if (lines.some(x => x.startsWith('#EXT-X-STREAM-INF:'))) {
    // Choose first rendition for the PoC.
    const idx = lines.findIndex(x => x.startsWith('#EXT-X-STREAM-INF:'));
    const next = lines.slice(idx + 1).find(x => !x.startsWith('#'));
    if (!next) throw Error('Master playlist has no variant URL');
    return { variant: new URL(next, baseUrl).href };
  }
  if (lines.some(x => /^#EXT-X-(MAP|BYTERANGE):/.test(x))) throw Error('Fragmented or byte-range HLS requires the appropriate backend; MPEG-TS capture refused');
  const first = lines.find(x => x.startsWith('#EXT-X-MEDIA-SEQUENCE:'));
  let sequence = first ? Number(first.split(':')[1]) : 0;
  if (!Number.isSafeInteger(sequence)) throw Error('Invalid media sequence');
  let currentKey = null;
  let nextDuration = null;
  let discontinuity = false;
  let ended = false;
  const segments = [];
  for (const line of lines) {
    if (line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      if (a.METHOD === 'NONE') currentKey = null;
      else if (a.METHOD === 'AES-128' && (!a.KEYFORMAT || a.KEYFORMAT === 'identity')) {
        if (!a.URI) throw Error('AES-128 key is missing URI');
        currentKey = { url: new URL(a.URI, baseUrl).href, iv: a.IV || null };
      } else throw Error(`Unsupported encryption: ${a.METHOD}/${a.KEYFORMAT || 'identity'}`);
    } else if (line.startsWith('#EXTINF:')) {
      nextDuration = Number(line.slice(8).split(',')[0]);
    } else if (line === '#EXT-X-DISCONTINUITY') {
      discontinuity = true;
    } else if (line === '#EXT-X-ENDLIST') {
      ended = true;
    } else if (!line.startsWith('#')) {
      if (nextDuration === null) continue;
      segments.push({ sequence: sequence++, url: new URL(line, baseUrl).href,
        key: currentKey ? { ...currentKey } : null, duration: nextDuration,
        discontinuity });
      nextDuration = null;
      discontinuity = false;
    }
  }
  const target = lines.find(x => x.startsWith('#EXT-X-TARGETDURATION:'));
  return { segments, ended, targetDuration: Number(target?.split(':')[1]) || 4 };
}

function ivBytes(ivText, sequence) {
  if (ivText) {
    const hex = ivText.replace(/^0x/i, '').padStart(32, '0');
    if (!/^[a-f0-9]{32}$/i.test(hex)) throw Error('Invalid AES IV');
    return Uint8Array.from(hex.match(/../g), x => Number.parseInt(x, 16));
  }
  // RFC 8216: absent IV is media sequence as unsigned 128-bit big-endian.
  const out = new Uint8Array(16);
  let n = BigInt(sequence);
  for (let i = 15; i >= 0; i--) { out[i] = Number(n & 255n); n >>= 8n; }
  return out;
}

async function fetchBuffer(url) {
  const response = await fetch(url, { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw Error(`HTTP ${response.status} fetching ${new URL(url).pathname}`);
  return response.arrayBuffer();
}

async function fetchText(url) {
  return decoder.decode(await fetchBuffer(url));
}

async function decryptSegment(segment, ciphertext) {
  if (!segment.key) return ciphertext;
  const keyUrl = segment.key.url;
  let rawKey = state.keys.get(keyUrl);
  if (!rawKey) {
    rawKey = await fetchBuffer(keyUrl);
    if (rawKey.byteLength !== 16) throw Error(`AES key is ${rawKey.byteLength} bytes, expected 16`);
    state.keys.set(keyUrl, rawKey);
  }
  const key = await crypto.subtle.importKey('raw', rawKey, 'AES-CBC', false, ['decrypt']);
  return crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivBytes(segment.key.iv, segment.sequence) }, key, ciphertext);
}

function looksLikeTs(buffer) {
  const b = new Uint8Array(buffer);
  if (!b.length || b[0] !== 0x47) return false;
  // Sync byte at packet boundaries for conventional 188-byte MPEG-TS.
  return b.length < 376 || b[188] === 0x47;
}

async function appendSegment(segment) {
  const encrypted = await fetchBuffer(segment.url);
  const clear = await decryptSegment(segment, encrypted);
  if (!looksLikeTs(clear)) {
    throw Error(`Segment ${segment.sequence} is not standard 188-byte MPEG-TS after decryption`);
  }
  await state.writer.write(new Uint8Array(clear));
  state.bytes += clear.byteLength;
  state.segments++;
  state.mediaSeconds += Number.isFinite(segment.duration) ? segment.duration : 0;
  state.lastSequence = segment.sequence;
  state.lastSegmentAt = Date.now();

}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function finalizeRecording() {
  if (state.writer) {
    const writer = state.writer;
    state.writer = null;
    await writer.close();
  }
  state.fileHandle = null;
  if (state.bytes) {
    try {
      await downloadSavedFile(state.fileName);
      state.lastMessage = 'Download requested. A disk-backed copy remains in Saved recordings.';
    } catch (err) {
      state.exportError = String(err.message || err);
      state.lastMessage = 'Recording saved; download could not be started. Use Export in Saved recordings.';
    }
  } else {
    state.lastMessage = 'No segments collected; empty recording retained in storage.';
  }
}

async function record() {
  try {
    await openRecording();
    let mediaUrl = state.url;
    let consecutivePlaylistFailures = 0;
    while (!state.stopping) {
      let playlist;
      try {
        playlist = parsePlaylist(await fetchText(mediaUrl), mediaUrl);
        if (playlist.variant) {
          mediaUrl = playlist.variant;
          playlist = parsePlaylist(await fetchText(mediaUrl), mediaUrl);
        }
        consecutivePlaylistFailures = 0;
      } catch (err) {
        if (state.stopping) break;
        consecutivePlaylistFailures++;
        state.retryCount++;
        state.lastMessage = `Playlist refresh failed (${consecutivePlaylistFailures}/5): ${err.message}`;
        if (consecutivePlaylistFailures >= 5) throw err;
        await sleep(Math.min(1000 * 2 ** (consecutivePlaylistFailures - 1), 8000));
        continue;
      }
      state.vod = playlist.ended;
      if (state.vod) {
        let seconds = 0;
        const planned = playlist.segments.filter(seg => {
          if (state.maxMinutes && seconds >= state.maxMinutes * 60) return false;
          seconds += seg.duration;
          return true;
        });
        state.totalSegments = planned.length;
        state.totalMediaSeconds = seconds;
      }
      for (const segment of playlist.segments) {
        if (state.stopping) break;
        if (state.lastSequence !== null && segment.sequence <= state.lastSequence) continue;
        // A live playlist can slide beyond a stalled recorder. Do not silently hide gaps.
        if (state.lastSequence !== null && segment.sequence > state.lastSequence + 1) {
          state.gaps += segment.sequence - state.lastSequence - 1;
          state.lastMessage = `Missing ${state.gaps} segment(s) total; continuing capture`; 
        }
        let lastError;
        for (let attempt = 0; attempt < 3 && !state.stopping; attempt++) {
          try { await appendSegment(segment); lastError = null; break; }
          catch (err) {
            lastError = err;
            state.retryCount++;
            state.lastMessage = `Retrying segment ${segment.sequence}: ${err.message}`;
            if (attempt < 2) await sleep(350 * (attempt + 1));
          }
        }
        if (lastError && !state.stopping) throw lastError;
        if (!lastError && !state.gaps) state.lastMessage = 'Receiving media segments';
        if (state.maxMinutes && ((state.vod ? state.mediaSeconds * 1000 : Date.now() - state.startedAt) >= state.maxMinutes * 60000)) {
          state.stopping = true;
          state.lastMessage = 'Recording duration reached';
          break;
        }
      }
      if (playlist.ended) break;
      if (state.maxMinutes && (state.vod ? state.mediaSeconds * 1000 : Date.now() - state.startedAt) >= state.maxMinutes * 60000) break;
      if (!state.stopping) await sleep(Math.max(750, Math.min(3000, (playlist.targetDuration || 4) * 500)));
    }
  } catch (err) {
    state.error = String(err.message || err);
  } finally {
    state.endedAt = Date.now();
    state.state = 'exporting';
    try { await finalizeRecording(); }
    catch (err) { state.error = [state.error, `Saving recording failed: ${err.message}`].filter(Boolean).join('; '); }
    state.writer = null;
    state.keys.clear();
    state.running = false;
    state.stopping = false;
    state.state = state.error ? 'error' : 'done';
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target !== 'recorder') return;
  if (msg.type === 'STATUS') { sendResponse(status()); return; }
  if (['LIST_RECORDINGS', 'EXPORT_RECORDING', 'DELETE_RECORDING'].includes(msg.type)) {
    (async () => {
      if (msg.type === 'LIST_RECORDINGS') return { recordings: await listRecordings() };
      if (msg.type === 'EXPORT_RECORDING') {
        await downloadRecording(msg.name);
        if (msg.name === state.fileName && state.exportError) {
          state.exportError = '';
          state.lastMessage = 'Download requested. A disk-backed copy remains in Saved recordings.';
        }
        return { ok: true };
      }
      await deleteRecording(msg.name); return { ok: true };
    })().then(sendResponse, error => sendResponse({ error: String(error.message || error) }));
    return true;
  }
  if (msg.type === 'STOP') {
    if (state.running) { state.stopping = true; state.state = 'stopping'; }
    sendResponse(status());
    return;
  }
  if (msg.type === 'START') {
    if (state.running) { sendResponse({ error: 'Already recording' }); return; }
    let url;
    try {
      url = new URL(msg.url);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw Error('Invalid scheme');
    } catch { sendResponse({ error: 'Supply an absolute HTTP(S) playlist URL' }); return; }
    const requestedMinutes = Number(msg.maxMinutes || 0);
    if (!Number.isFinite(requestedMinutes) || requestedMinutes < 0 || requestedMinutes > MAX_MINUTES) {
      sendResponse({ error: 'Recording limit must be between 0 and 720 minutes' }); return;
    }
    Object.assign(state, {
      state: 'recording', url: url.href, segments: 0, bytes: 0,
      error: '', exportError: '', fileHandle: null, writer: null, fileName: '', keys: new Map(), maxMinutes: requestedMinutes,
      running: true, stopping: false, startedAt: Date.now(), endedAt: null, mediaSeconds: 0,
      lastSequence: null, lastSegmentAt: null, retryCount: 0, gaps: 0, totalSegments: null, totalMediaSeconds: null, vod: false, lastMessage: 'Connecting to playlist'
    });
    state.run = msg.mode === 'cmaf' ? recordCmaf(url.href, msg.audioUrl || '') : record();
    sendResponse(status());
  }
});
