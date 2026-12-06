// All recording happens through fetch(), never video.captureStream().
const state = {
  state: 'idle', url: '', segments: 0, bytes: 0, error: '', exportError: '',
  job: null, fileName: '', keys: new Map(), maxMinutes: 0,
  running: false, stopping: false, run: null, startedAt: null, endedAt: null, mediaSeconds: 0,
  lastSequence: null, retryCount: 0, lastMessage: '', gaps: 0, totalSegments: null, totalMediaSeconds: null, vod: false
};
const decoder = new TextDecoder();
const MAX_MINUTES = 720;
const opfs = new OpfsStorageBackend();
const nativeStorage = new NativeHttpStorageBackend();

class SourceMediaError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function openRecording(metadata) {
  state.job = await state.storage.createJob(metadata);
  state.fileName = state.job.names?.input || state.fileName;
}

function isActiveSavedFile(name) {
  return state.running && (name === state.fileName || name.endsWith('.mp4'));
}

async function appendTrack(track, bytes, media = true) {
  state.cancelSignal.signal.throwIfAborted();
  try {
    await state.storage.append(state.job, track, bytes);
  } catch (error) {
    if (state.backend === 'native' && !(error instanceof NativeUploadError)) {
      throw new NativeUploadError('UPLOAD_FAILED', 'Could not write to the native recording host.');
    }
    throw error;
  }
  state.bytes += bytes.byteLength;
  if (media) state.mediaTracks.add(track);
}

function status() {
  return {
    state: state.state, segments: state.segments,
    jobId:state.jobId, backend:state.backend, format:state.format, source:state.source, errorCode:state.errorCode,
    fallback:state.fallback,
    bytes: state.bytes, error: state.error, exportError: state.exportError, startedAt: state.startedAt, endedAt: state.endedAt,
    mediaSeconds: state.mediaSeconds, lastSequence: state.lastSequence, retryCount: state.retryCount,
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
  if (lines.some(x => /^#EXT-X-(MAP|BYTERANGE):/.test(x))) {
    throw new SourceMediaError('UNSUPPORTED_HLS_FORMAT', 'The playlist uses fragmented or byte-range HLS and cannot be recorded as MPEG-TS.');
  }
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

function recordingSignal() {
  const timeout = AbortSignal.timeout(15_000);
  return state.cancelSignal ? AbortSignal.any([timeout, state.cancelSignal.signal]) : timeout;
}

async function fetchBuffer(url, resource = 'the HLS playlist') {
  try {
    const response = await fetch(url, { credentials: 'include', cache: 'no-store', signal: recordingSignal() });
    if (!response.ok) {
      throw new SourceMediaError(`SOURCE_HTTP_${response.status}`, `The source returned HTTP ${response.status} for ${resource}.`);
    }
    return await response.arrayBuffer();
  } catch (error) {
    if (error instanceof SourceMediaError || state.cancelSignal?.signal.aborted) throw error;
    if (error.name === 'TimeoutError') {
      throw new SourceMediaError('SOURCE_TIMEOUT', `Timed out fetching ${resource}.`);
    }
    throw new SourceMediaError('SOURCE_NETWORK_ERROR', `Could not fetch ${resource} from the source.`);
  }
}

async function fetchText(url) {
  return decoder.decode(await fetchBuffer(url));
}

async function decryptSegment(segment, ciphertext) {
  if (!segment.key) return ciphertext;
  const keyUrl = segment.key.url;
  let rawKey = state.keys.get(keyUrl);
  if (!rawKey) {
    rawKey = await fetchBuffer(keyUrl, 'the encryption key');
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
  const encrypted = await fetchBuffer(segment.url, `segment ${segment.sequence}`);
  const clear = await decryptSegment(segment, encrypted);
  if (!looksLikeTs(clear)) {
    throw new SourceMediaError('INVALID_TS_SEGMENT', `Segment ${segment.sequence} is not standard 188-byte MPEG-TS after decryption.`);
  }
  await appendTrack('input', new Uint8Array(clear));
  state.segments++;
  state.mediaSeconds += Number.isFinite(segment.duration) ? segment.duration : 0;
  state.lastSequence = segment.sequence;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function finishRecording() {
  state.endedAt = Date.now();
  state.state = 'exporting';
  try {
    if (state.backend === 'native' && !state.cancelReason && !state.error &&
        (state.format === 'cmaf' ? ['video', 'audio'] : ['input']).some(track => !state.mediaTracks.has(track))) {
      state.error = 'Every required track must contain a complete media segment.';
      state.errorCode = 'TRACK_INCOMPLETE';
    }
    if (state.cancelReason || (state.backend === 'native' && state.error)) {
      if (state.job || state.backend === 'native') {
        await state.storage.abort(state.job || {jobId:state.jobId, abort:new AbortController()},
          state.cancelReason || 'failed', {message:state.error, code:state.errorCode});
      }
    } else if (state.job) {
      await state.storage.finalize(state.job);
      if (state.backend === 'opfs' && state.format === 'ts') {
        if (state.bytes) {
          try {
            await opfs.download(state.fileName);
            state.lastMessage = 'Download requested. A disk-backed copy remains in Saved recordings.';
          } catch (error) {
            state.exportError = String(error.message || error);
            state.lastMessage = 'Recording saved. Use Export in Saved recordings to start the download.';
          }
        } else {
          state.lastMessage = 'No segments collected. The empty recording is in storage.';
        }
      } else {
        state.lastMessage = state.backend === 'native'
          ? 'Native host is processing the recording.'
          : 'Tracks saved separately. Export them from Saved recordings.';
      }
    }
  } catch (error) {
    if (!state.error && !state.cancelReason) {
      state.error = `Saving recording failed: ${error.message}`;
      state.errorCode = error.code || 'FINALIZE_FAILED';
      if (state.backend === 'native' && state.job) {
        await state.storage.abort(state.job, 'failed', {message:state.error, code:state.errorCode}).catch(() => {});
      }
    }
  } finally {
    state.job = null;
    state.keys.clear();
    state.running = false;
    state.stopping = false;
    state.state = state.cancelReason === 'cancelled' ? 'cancelled' : state.error ? 'error' : 'done';
  }
}

async function record() {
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
          if (err instanceof NativeUploadError) throw err;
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
}

async function uploadSavedTs(name) {
  const file = await opfs.savedFile(name);
  if (!file.size) throw Error('The saved MPEG-TS recording is empty');
  for (let offset = 0; offset < file.size; offset += state.job.chunkSize) {
    state.cancelSignal.signal.throwIfAborted();
    const chunk = await file.slice(offset, offset + state.job.chunkSize).arrayBuffer();
    await appendTrack('input', new Uint8Array(chunk));
  }
}

async function runRecording(metadata, url, audioUrl, savedName) {
  try {
    await openRecording(metadata);
    if (savedName) await uploadSavedTs(savedName);
    else if (state.format === 'cmaf') await recordCmaf(url, audioUrl);
    else await record();
  } catch (error) {
    if (!state.cancelReason) {
      if (state.backend === 'native' && !(error instanceof SourceMediaError || error instanceof NativeUploadError)) {
        state.error = savedName ? 'Could not read the saved MPEG-TS recording.' : 'Could not collect the source media.';
        state.errorCode = savedName ? 'SAVED_RECORDING_READ_FAILED' : 'SOURCE_MEDIA_ERROR';
      } else {
        state.error = String(error.message || error);
        state.errorCode = error.code;
      }
    }
  } finally {
    await finishRecording();
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const workerUrl = chrome.runtime.getURL('background.js');
  if (msg.target !== 'recorder' || sender.id !== chrome.runtime.id || sender.tab ||
      (sender.url !== workerUrl && (sender.url || sender.documentId))) return;
  if (msg.type === 'STATUS') { sendResponse(status()); return; }
  if (['LIST_RECORDINGS', 'EXPORT_RECORDING', 'DELETE_RECORDING'].includes(msg.type)) {
    (async () => {
      if (msg.type === 'LIST_RECORDINGS') return { recordings: await opfs.list() };
      if (msg.type === 'EXPORT_RECORDING') {
        if (isActiveSavedFile(msg.name)) throw Error('Stop recording before exporting this file');
        await opfs.download(msg.name);
        if (msg.name === state.fileName && state.exportError) {
          state.exportError = '';
          state.lastMessage = 'Download requested. A disk-backed copy remains in Saved recordings.';
        }
        return { ok: true };
      }
      if (isActiveSavedFile(msg.name)) throw Error('Cannot delete an active recording');
      await opfs.remove(msg.name); return { ok: true };
    })().then(sendResponse, error => sendResponse({ error: String(error.message || error) }));
    return true;
  }
  if (msg.type === 'CANCEL' || msg.type === 'NATIVE_DISCONNECTED') {
    if (state.running && !state.cancelReason && (!msg.jobId || msg.jobId === state.jobId)) {
      state.cancelReason = msg.type === 'CANCEL' ? 'cancelled' : 'host_disconnected';
      state.stopping = true;
      state.state = 'cancelling';
      state.cancelSignal.abort();
      if (state.backend === 'native' && state.job) nativeStorage.interrupt(state.job);
      if (state.cancelReason === 'host_disconnected' && !state.error) {
        state.error = 'Native recording host disconnected.';
        state.errorCode = 'HOST_UNAVAILABLE';
      }
    }
    sendResponse(status());
    return;
  }
  if (msg.type === 'STOP') {
    if (state.running && state.source !== 'saved-ts') { state.stopping = true; state.state = 'stopping'; }
    sendResponse(status());
    return;
  }
  if (msg.type === 'START' || msg.type === 'START_SAVED_TS') {
    if (state.running) { sendResponse({ error: 'Already recording' }); return; }
    const saved = msg.type === 'START_SAVED_TS';
    const backend = msg.backend === 'native' ? 'native' : 'opfs';
    let url = '';
    if (saved) {
      if (backend !== 'native' || typeof msg.name !== 'string' || !/^[^/\\]+\.ts$/i.test(msg.name)) {
        sendResponse({error:'Choose a saved MPEG-TS recording and configure the native host'});
        return;
      }
    } else {
      try {
        const playlist = new URL(msg.url);
        if (playlist.protocol !== 'https:' && playlist.protocol !== 'http:') throw Error('Invalid scheme');
        url = playlist.href;
      } catch { sendResponse({error:'Supply an absolute HTTP(S) playlist URL'}); return; }
    }
    const requestedMinutes = Number(msg.maxMinutes || 0);
    if (!Number.isFinite(requestedMinutes) || requestedMinutes < 0 || requestedMinutes > MAX_MINUTES) {
      sendResponse({ error: 'Recording limit must be between 0 and 720 minutes' }); return;
    }
    const format = !saved && msg.mode === 'cmaf' ? 'cmaf' : 'ts';
    Object.assign(state, {
      jobId:msg.jobId, backend, format, source:saved ? 'saved-ts' : undefined,
      errorCode:undefined, fallback:msg.fallback,
      storage:backend === 'native' ? nativeStorage : opfs, mediaTracks:new Set(),
      cancelSignal:new AbortController(), cancelReason:null,
      state: 'recording', url, segments: 0, bytes: 0,
      error: '', exportError: '', job: null, fileName: saved ? msg.name : '', keys: new Map(), maxMinutes: requestedMinutes,
      running: true, stopping: false, startedAt: Date.now(), endedAt: null, mediaSeconds: 0,
      lastSequence: null, retryCount: 0, gaps: 0, totalSegments: null, totalMediaSeconds: null, vod: false,
      lastMessage: saved ? 'Uploading saved MPEG-TS recording' : 'Connecting to playlist'
    });
    state.run = runRecording({jobId:msg.jobId, mode:format, connection:msg.connection}, url, msg.audioUrl || '', saved ? msg.name : '');
    sendResponse(status());
  }
});
