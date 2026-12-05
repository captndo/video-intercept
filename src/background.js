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
  const url = chrome.runtime.getURL(OFFSCREEN_URL);
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url]
  });
  if (existing.length) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['BLOBS'],
      justification: 'Store HLS data to origin-private disk and export completed MPEG-TS files.'
    }).finally(() => { creatingOffscreen = undefined; });
  }
  await creatingOffscreen;
}

async function relay(type, fields = {}) {
  await ensureOffscreen();
  return chrome.runtime.sendMessage({ target: 'recorder', type, ...fields });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target !== 'background') return;
  (async () => {
    switch (msg.type) {
      case 'CANDIDATE': {
        await pending.get(msg.tabId);
        const {ready,mode,message} = selectCandidate(await loadCandidates(msg.tabId));
        return {ready,mode,message};
      }
      case 'START': {
        await pending.get(msg.tabId);
        const selected = selectCandidate(await loadCandidates(msg.tabId));
        if (!selected.ready) throw Error(selected.message);
        return relay('START', {...selected,maxMinutes:msg.maxMinutes});
      }
      case 'STOP': return relay('STOP');
      case 'LIST_RECORDINGS': return relay('LIST_RECORDINGS');
      case 'EXPORT_RECORDING': return relay('EXPORT_RECORDING', { name: msg.name });
      case 'DELETE_RECORDING': return relay('DELETE_RECORDING', { name: msg.name });
      case 'STATUS': {
        const url = chrome.runtime.getURL(OFFSCREEN_URL);
        const open = await chrome.runtime.getContexts({
          contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url]
        });
        if (!open.length) return { state: 'idle', segments: 0, bytes: 0 };
        return chrome.runtime.sendMessage({ target: 'recorder', type: 'STATUS' });
      }
      default: throw Error(`Unknown request ${msg.type}`);
    }
  })().then(sendResponse, err => sendResponse({ error: String(err.message || err) }));
  return true;
});
