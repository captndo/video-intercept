importScripts('native.js');

const candidates = new Map();
const OFFSCREEN_URL = 'offscreen.html';
const CDN_REQUEST_PATTERNS = ['https://*.cdn.bg/*', 'https://edge.masterclass.com/*', 'https://*.b-cdn.net/*', 'http://localhost/*', 'http://127.0.0.1/*'];
let creatingOffscreen;
const pending = new Map();

function plausiblePlaylist(url, contentType = '') {
  return /(?:\.m3u8(?:[?#]|$)|\/chunks?(?:[?#]|$))/i.test(url) || /mpegurl/i.test(contentType);
}
function classify(url) {
  const u = new URL(url);
  const name = u.pathname.split('/').pop();
  const audio = /^(.*)_AAC_\d+_t\d+\.m3u8$/i.exec(name);
  const video = /^(.*)_\d+\.m3u8$/i.exec(name);
  const match = audio || video;
  return {url, kind: audio ? 'audio' : video ? 'video' : 'other', group: match ? u.origin + u.pathname.slice(0,u.pathname.lastIndexOf('/')+1) + match[1] : ''};
}
function selectCandidate(items) {
  const latest = items.at(-1);
  if (!latest) return {ready:false, message:'Start video playback to detect a stream.'};
  if (latest.kind === 'other') return {ready:true, mode:'ts', url:latest.url, message:'HLS playlist detected'};
  const group = items.filter(x => x.group === latest.group);
  const video = group.findLast(x => x.kind === 'video');
  const audio = group.findLast(x => x.kind === 'audio');
  if (!video || !audio) return {ready:false, message:'Waiting for matching audio and video playlists…'};
  return {ready:true, mode:'cmaf', url:video.url, audioUrl:audio.url, message:'CMAF video and audio detected'};
}
function enqueue(tabId, task) {
  const previous = pending.get(tabId) || Promise.resolve();
  const next = previous.catch(()=>{}).then(task);
  pending.set(tabId,next);
  next.catch(console.error).finally(()=>{if(pending.get(tabId)===next) pending.delete(tabId);});
  return next;
}
async function loadCandidates(tabId) {
  if (candidates.has(tabId)) return candidates.get(tabId);
  const key = `candidate_${tabId}`;
  const saved = (await chrome.storage.session.get(key))[key];
  return Array.isArray(saved) ? saved : [];
}
function remember(details, contentType = '') {
  if (details.tabId < 0 || !plausiblePlaylist(details.url,contentType)) return;
  enqueue(details.tabId, async()=>{
    const items = (await loadCandidates(details.tabId)).filter(x=>x.url!==details.url);
    items.push(classify(details.url));
    const trimmed = items.slice(-50);
    candidates.set(details.tabId,trimmed);
    await chrome.storage.session.set({[`candidate_${details.tabId}`]:trimmed});
  });
}
chrome.webRequest.onHeadersReceived.addListener(details=>{
  if (details.statusCode < 200 || details.statusCode >= 300) return;
  const ct = details.responseHeaders?.find(h=>h.name.toLowerCase()==='content-type')?.value || '';
  remember(details,ct);
}, {urls:CDN_REQUEST_PATTERNS,types:['xmlhttprequest','other','media']}, ['responseHeaders']);
function forget(tabId) {
  enqueue(tabId, async()=>{ candidates.delete(tabId); await chrome.storage.session.remove(`candidate_${tabId}`); });
}
chrome.webNavigation.onCommitted.addListener(details=>{if(details.frameId===0 && details.tabId>=0) forget(details.tabId);});
chrome.tabs.onRemoved.addListener(forget);

async function ensureOffscreen() {
  if (creatingOffscreen) return creatingOffscreen;
  const url = chrome.runtime.getURL(OFFSCREEN_URL);
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url]
  });
  if (existing.length) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['BLOBS'],
      justification: 'Store authorized HLS recordings in OPFS or stream data to the local native host.'
    }).finally(() => { creatingOffscreen = undefined; });
  }
  await creatingOffscreen;
}

function missingRecorder(error) {
  return error.message?.includes('Receiving end does not exist');
}

async function recorderMessage(type, fields = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await chrome.runtime.sendMessage({target:'recorder', type, ...fields});
    } catch (error) {
      // The offscreen context can be listed before its scripts have registered listeners.
      if (attempt === 5 || !missingRecorder(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

async function relay(type, fields = {}) {
  await ensureOffscreen();
  return recorderMessage(type, fields);
}

async function getRecorderStatus() {
  const open = await chrome.runtime.getContexts({
    contextTypes:['OFFSCREEN_DOCUMENT'], documentUrls:[chrome.runtime.getURL(OFFSCREEN_URL)]
  });
  const idle = {state:'idle', segments:0, bytes:0};
  if (!open.length) return idle;
  try {
    return await recorderMessage('STATUS') || idle;
  } catch (error) {
    if (missingRecorder(error)) return idle;
    throw error;
  }
}

const nativeJobs = new NativeJobs(getRecorderStatus, relay);
let starting = false;

async function startExclusive(action) {
  if (starting || nativeJobs.active) throw Error('A recording or conversion is already active');
  starting = true;
  try {
    const current = await getRecorderStatus();
    if (['recording', 'stopping', 'exporting', 'cancelling'].includes(current.state)) {
      throw Error('A recording or conversion is already active');
    }
    return await action();
  } finally {
    starting = false;
  }
}

async function startJob({type, fields, format, title, settings, source, outputName}) {
  await ensureOffscreen();
  const jobId = crypto.randomUUID();
  const backend = await nativeJobs.open(jobId, {format, title, settings, source, outputName});
  try {
    const status = await relay(type, {...fields, jobId, ...backend});
    if (!status || status.error) throw Error(status?.error || 'Offscreen recorder did not start');
    return status;
  } catch (error) {
    if (backend.backend === 'native' && nativeJobs.active?.id === jobId) {
      const failure = {code:'RECORDER_START_FAILED', message:'The offscreen recorder did not start.'};
      await nativeJobs.recorderCommand('NATIVE_ABORT', {jobId, failure}).catch(() => {});
    }
    throw error;
  }
}

function startRecording(msg) {
  return startExclusive(async () => {
    const maxMinutes = Number(msg.maxMinutes || 0);
    if (!Number.isFinite(maxMinutes) || maxMinutes < 0 || maxMinutes > 720) {
      throw Error('Recording limit must be between 0 and 720 minutes');
    }
    await pending.get(msg.tabId);
    const selected = selectCandidate(await loadCandidates(msg.tabId));
    if (!selected.ready) throw Error(selected.message);
    const tab = await chrome.tabs.get(msg.tabId).catch(() => null);
    const title = tab?.title?.slice(0, 160) || 'Recording';
    return startJob({type:'START', fields:{...selected, maxMinutes}, format:selected.mode, title,
      settings:await nativeJobs.settings(), outputName:msg.outputName});
  });
}

function convertSavedTs(name, outputName) {
  return startExclusive(async () => {
    if (typeof name !== 'string' || !/^[^/\\]+\.ts$/i.test(name)) throw Error('Choose a saved MPEG-TS recording');
    const settings = await nativeJobs.settings();
    if (!settings.outputDirectory) throw Error('Set an output folder in Settings before converting to MP4');
    return startJob({type:'START_SAVED_TS', fields:{name}, format:'ts', title:name.slice(0, -3),
      settings:{...settings, nativeEnabled:true, allowFallback:false}, source:'saved-ts', outputName});
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target !== 'background' || sender.id !== chrome.runtime.id) return;
  const offscreen = sender.url === chrome.runtime.getURL(OFFSCREEN_URL) && !sender.tab;
  const recorderCommand = ['NATIVE_OFFSET', 'NATIVE_FINALIZE', 'NATIVE_ABORT'].includes(msg.type);
  if (recorderCommand ? !offscreen : !['popup.html', 'options.html'].some(path => sender.url === chrome.runtime.getURL(path))) return;
  (async () => {
    switch (msg.type) {
      case 'CANDIDATE': {
        await pending.get(msg.tabId);
        const {ready,mode,message} = selectCandidate(await loadCandidates(msg.tabId));
        return {ready,mode,message};
      }
      case 'START': return startRecording(msg);
      case 'STOP': {
        const status = await relay('STOP');
        if (nativeJobs.active && status.jobId === nativeJobs.active.id && status.state === 'stopping') {
          nativeJobs.active.status.state = 'stopping';
        }
        return status;
      }
      case 'CANCEL': return nativeJobs.cancel();
      case 'LIST_RECORDINGS': return relay('LIST_RECORDINGS');
      case 'EXPORT_RECORDING': return relay('EXPORT_RECORDING', {name:msg.name});
      case 'CONVERT_SAVED_TS': return convertSavedTs(msg.name, msg.outputName);
      case 'DELETE_RECORDING': return relay('DELETE_RECORDING', {name:msg.name});
      case 'STATUS': return nativeJobs.status();
      case 'NATIVE_CHECK': return nativeJobs.check(msg.probe === true);
      case 'NATIVE_OFFSET':
      case 'NATIVE_FINALIZE':
      case 'NATIVE_ABORT': return nativeJobs.recorderCommand(msg.type, msg);
      case 'NATIVE_RETRY': return startExclusive(() => nativeJobs.retry(msg.jobId));
      case 'NATIVE_CLEANUP': return nativeJobs.cleanup(msg.jobId);
      case 'NATIVE_LIST': return nativeJobs.list();
      default: throw Error(`Unknown request ${msg.type}`);
    }
  })().then(sendResponse, error => sendResponse({error:String(error.message || error), code:error.code}));
  return true;
});
