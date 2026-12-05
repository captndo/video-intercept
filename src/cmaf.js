// Unencrypted, fixed-rendition CMAF VOD support. No key or license handling.
function parseCmaf(text, base) {
  const lines = text.trim().split(/\r?\n/).map(s => s.trim());
  if (lines[0] !== '#EXTM3U') throw Error('Not an HLS playlist');
  let init, duration, pending, previous;
  const segments = [];
  function range(value, url, prior) {
    if (!value) return null;
    const m = /^(\d+)(?:@(\d+))?$/.exec(value);
    if (!m) throw Error('Invalid byte range');
    const length = Number(m[1]);
    const start = m[2] === undefined ? (prior?.url === url && Number.isSafeInteger(prior.end) ? prior.end + 1 : NaN) : Number(m[2]);
    const end = start + length - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || length < 1) throw Error('Invalid byte range offset');
    return {url, start, end};
  }
  for (const line of lines) {
    if (line.startsWith('#EXT-X-KEY:') && parseAttributes(line.slice(11)).METHOD !== 'NONE') throw Error('Encrypted CMAF is not supported');
    if (line === '#EXT-X-DISCONTINUITY') throw Error('CMAF discontinuities are not supported');
    if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttributes(line.slice(11));
      if (!a.URI) throw Error('Missing initialization URI');
      const url = new URL(a.URI, base).href;
      const next = range(a.BYTERANGE, url) || {url};
      if (init && JSON.stringify(init) !== JSON.stringify(next)) throw Error('Changing initialization segment is unsupported');
      init = next;
    } else if (line.startsWith('#EXTINF:')) duration = Number(line.slice(8).split(',')[0]);
    else if (line.startsWith('#EXT-X-BYTERANGE:')) pending = line.slice(17);
    else if (line && !line.startsWith('#') && duration !== undefined) {
      if (!init || !Number.isFinite(duration) || duration <= 0) throw Error('Invalid CMAF segment');
      const url = new URL(line, base).href;
      const part = range(pending, url, previous) || {url};
      segments.push({...part, duration}); previous = part; pending = undefined; duration = undefined;
    }
  }
  if (!init || !segments.length || !lines.includes('#EXT-X-ENDLIST')) throw Error('Expected a complete CMAF VOD media playlist');
  return {init, segments};
}
async function fetchCmafPart(part) {
  const ranged = part.start !== undefined;
  const headers = ranged ? {Range: `bytes=${part.start}-${part.end}`} : {};
  const response = await fetch(part.url, {headers, credentials:'include', cache:'no-store', signal:AbortSignal.timeout(15000)});
  if (!response.ok) throw Error(`Media HTTP ${response.status}`);
  if (ranged) {
    const match = /^bytes (\d+)-(\d+)\/(?:\d+|\*)$/.exec(response.headers.get('Content-Range') || '');
    if (response.status !== 206 || !match || Number(match[1]) !== part.start || Number(match[2]) !== part.end) throw Error('Unexpected Content-Range');
  }
  const data = await response.arrayBuffer();
  if (ranged && data.byteLength !== part.end - part.start + 1) throw Error('Truncated media range');
  return data;
}
async function recordCmaf(videoUrl, audioUrl) {
  const tracks = [];
  try {
    const urls = [[videoUrl, 'video'], ...(audioUrl ? [[audioUrl,'audio']] : [])];
    for (const [url, kind] of urls) tracks.push({kind, ...parseCmaf(await fetchText(url), url), index:0, seconds:0});
    const dir = await recordingDirectory();
    const prefix = `hls-recording-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    for (const t of tracks) {
      t.name = `${prefix}-${t.kind}.mp4`;
      const handle = await dir.getFileHandle(t.name,{create:true});
      t.writer = await handle.createWritable();
      const initData = await fetchCmafPart(t.init);
      await t.writer.write(initData);
      state.bytes += initData.byteLength;
    }
    while (!state.stopping) {
      const next = tracks.filter(t => t.index < t.segments.length && (!state.maxMinutes || t.seconds < state.maxMinutes * 60)).sort((a,b)=>a.seconds-b.seconds)[0];
      if (!next) break;
      const part = next.segments[next.index];
      const data = await fetchCmafPart(part);
      await next.writer.write(data);
      next.index++; next.seconds += part.duration;
      state.segments++; state.bytes += data.byteLength;
      state.mediaSeconds = Math.min(...tracks.map(t=>t.seconds));
      state.lastMessage = 'Saving CMAF tracks';
    }
  } catch (e) { state.error = String(e.message || e); }
  finally {
    state.endedAt = Date.now();
    state.state = 'exporting';
    for (const t of tracks) {
      if (!t.writer) continue;
      try { await t.writer.close(); } catch(e) { state.error = `Commit failed: ${e.message}`; }
    }
    state.running = false; state.stopping = false;
    state.state = state.error ? 'error' : 'done';
    if (!state.error) state.lastMessage = 'Tracks saved separately. Export from Saved recordings; mux with FFmpeg if needed.';
  }
}
