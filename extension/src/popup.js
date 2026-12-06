const $ = id => document.getElementById(id);
const send = (type, props = {}) => chrome.runtime.sendMessage({ target: 'background', type, ...props });
const clock = seconds => {
  const s = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return `${h ? String(h).padStart(2, '0') + ':' : ''}${String(m).padStart(2,'0')}:${String(s % 60).padStart(2,'0')}`;
};
const BUSY = ['initializing', 'recording', 'stopping', 'exporting', 'finalizing', 'processing', 'cancelling'];
let detected = false, busy = false, starting = false;
let currentStatus = {}, hostStatus = {}, shownStatusError = '';
let convertButtons = [];
function updateJobInputs() {
  $('outputName').disabled = busy || starting;
  for (const button of convertButtons) button.disabled = busy || starting;
}

$('options').onclick = () => chrome.runtime.openOptionsPage();
$('cancel').addEventListener('click', async () => {
  $('cancel').disabled = true;
  try {
    const reply = await send('CANCEL');
    if (reply.error) throw Error(reply.error);
    await update();
  } catch (error) { $('error').textContent = error.message; }
});
async function checkHost() {
  try {
    hostStatus = await send('NATIVE_CHECK');
    $('nativeHost').textContent = hostStatus.enabled
      ? (hostStatus.available ? (hostStatus.ffmpeg ? 'Native host connected · FFmpeg available' : 'Native host connected · FFmpeg missing') : hostStatus.error || 'Native host unavailable')
      : '';
  } catch {
    $('nativeHost').textContent = 'Native host status unavailable';
  }
}
async function detect() {
  try {
    const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
    const result = tab ? await send('CANDIDATE',{tabId:tab.id}) : {};
    detected = !!result.ready;
    $('detected').textContent = result.message || 'Start playback to detect a stream.';
    $('start').disabled = busy || starting || !detected;
  } catch(e) { detected=false; $('start').disabled=true; $('error').textContent=String(e); }
}
$('detect').addEventListener('click',detect);
$('start').addEventListener('click',async()=>{
  if(starting || busy || !detected) return;
  starting=true; $('start').disabled=true; $('error').textContent='';
  updateJobInputs();
  try {
    const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
    if(!tab) throw Error('No active tab');
    const result = await send('START', {
      tabId:tab.id, maxMinutes:Number($('maxMinutes').value || 0), outputName:$('outputName').value
    });
    if(result.error) throw Error(result.error);
    if (result.backend === 'native') $('outputName').value = '';
    await update();
  } catch(e) { $('error').textContent=String(e); }
  finally {starting=false; $('start').disabled=busy || !detected; updateJobInputs();}
});
$('stop').addEventListener('click', async () => {
  $('error').textContent = '';
  $('stop').disabled = true;
  try { const result = await send('STOP'); if (result.error) throw Error(result.error); await update(); setTimeout(refreshFiles, 3000); }
  catch (e) { $('error').textContent = String(e); }
});
async function update() {
  try {
    const s = await send('STATUS');
    currentStatus = s;
    const phase = s.state || 'idle';
    const saved = s.source === 'saved-ts';
    $('status').textContent = ({ idle:'Ready', initializing:'Connecting to native host…', recording:saved ? 'Uploading saved recording…' : 'Recording',
      stopping:'Finishing segment…', exporting:'Saving recording…', finalizing:'Verifying tracks…',
      processing:'Processing MP4…', cancelling:'Cancelling…', done:saved ? 'MP4 saved' : 'Recording finished',
      cancelled:'Cancelled', error:saved ? 'MP4 conversion failed' : 'Recording failed' })[phase] || phase;
    $('dot').className = `dot ${phase}`;
    $('segments').textContent = Number(s.segments || 0).toLocaleString();
    $('duration').textContent = clock(s.mediaSeconds);
    $('size').textContent = `${((s.bytes || 0) / 1048576).toFixed(1)} MiB`;
    $('elapsed').textContent = clock(s.startedAt ? ((s.endedAt ?? (['recording','stopping'].includes(phase) ? Date.now() : s.startedAt)) - s.startedAt)/1000 : 0);
    const progress = $('progress');
    const elapsed = s.startedAt ? Math.max(0, ((s.endedAt ?? Date.now()) - s.startedAt) / 1000) : 0;
    const speed = elapsed > 0 ? (s.mediaSeconds || 0) / elapsed : 0;
    const remaining = speed > 0 ? Math.max(0, (s.totalMediaSeconds - s.mediaSeconds) / speed) : null;
    if (progress) progress.textContent = s.totalSegments ? `${Math.min(100, 100 * s.segments / s.totalSegments).toFixed(1)}% · ${s.segments}/${s.totalSegments} segments${speed ? ` · ${speed.toFixed(1)}×` : ''}${phase === 'recording' && remaining !== null ? ` · ETA ${clock(remaining)}` : ''}` : '';
    $('gaps').textContent = `Missing segments: ${s.gaps || 0}`;
    $('message').textContent = s.lastMessage || 'Ready';
    $('retries').textContent = s.retryCount ? `${s.retryCount} retries` : '';
    const statusError = s.error || (s.exportError ? `Recording saved. Download failed: ${s.exportError}` : '');
    if (statusError || $('error').textContent === shownStatusError) $('error').textContent = statusError;
    shownStatusError = statusError;
    $('outputPath').textContent = s.outputPath || '';
    const format = s.format === 'cmaf' ? 'CMAF' : s.format === 'ts' ? 'MPEG-TS' : '';
    const transfer = s.backend === 'native' && elapsed > 0 && s.bytes ? `${(s.bytes / elapsed / 1e6).toFixed(2)} MB/s` : '';
    $('jobDetails').textContent = [s.title, format, s.backend === 'native' ? 'Native storage' : s.backend === 'opfs' ? 'Browser storage' : '', transfer].filter(Boolean).join(' · ');
    if (s.fallback) $('jobDetails').textContent += ` · ${s.fallback}`;
    const wasBusy = busy;
    busy = BUSY.includes(phase) || !!s.captureBusy;
    updateJobInputs();
    $('cancel').disabled = !['recording', 'stopping', 'finalizing', 'processing'].includes(phase);
    if (wasBusy && !busy) {
      void refreshFiles();
      void refreshNative();
    }
    $('start').disabled = busy || starting || !detected;
    $('stop').disabled = saved || phase !== 'recording';
    $('detect').disabled = busy;
    $('maxMinutes').disabled = busy;
  } catch (e) {
    shownStatusError = String(e);
    $('error').textContent = shownStatusError;
  }
}
(async () => { await update(); await detect(); setInterval(async()=>{await update(); if(!busy && !starting) await detect();}, 1000); })();

async function convertSavedFile(name) {
  if (busy || starting) return;
  starting = true;
  updateJobInputs();
  $('start').disabled = true;
  $('error').textContent = '';
  try {
    const reply = await send('CONVERT_SAVED_TS', {name, outputName:$('outputName').value});
    if (reply.error) throw Error(reply.error);
    $('outputName').value = '';
    await update();
  } catch (error) {
    $('error').textContent = error.message;
  } finally {
    starting = false;
    updateJobInputs();
    $('start').disabled = busy || !detected;
  }
}

async function refreshFiles() {
  try {
    const result = await send('LIST_RECORDINGS');
    if (result.error) throw Error(result.error);
    const list = $('files');
    list.replaceChildren();
    convertButtons = [];
    if (!result.recordings?.length) {
      const p = document.createElement('p');
      p.className = 'hint'; p.textContent = 'No saved recordings'; list.append(p); return;
    }
    for (const file of result.recordings) {
      const item = document.createElement('div'); item.className = 'saved-item';
      const title = document.createElement('span');
      title.textContent = `${file.name} (${(file.bytes / 1048576).toFixed(1)} MiB)`;
      title.title = file.name;
      const exportButton = document.createElement('button');
      exportButton.textContent = 'Export'; exportButton.className = 'quiet';
      exportButton.onclick = async () => {
        exportButton.disabled = true;
        $('error').textContent = '';
        try {
          const response = await send('EXPORT_RECORDING', { name: file.name });
          if (response.error) throw Error(response.error);
        } catch (e) {
          $('error').textContent = String(e.message || e);
        } finally {
          exportButton.disabled = false;
        }
      };
      const deleteButton = document.createElement('button');
      deleteButton.textContent = 'Delete'; deleteButton.className = 'quiet';
      const cancelButton = document.createElement('button');
      cancelButton.textContent = 'Cancel'; cancelButton.className = 'quiet'; cancelButton.hidden = true;
      const convertButton = /\.ts$/i.test(file.name) && file.bytes > 0 ? document.createElement('button') : null;
      if (convertButton) {
        convertButton.textContent = 'Convert to MP4';
        convertButton.className = 'quiet convert-ts';
        convertButton.onclick = () => convertSavedFile(file.name);
        convertButtons.push(convertButton);
      }
      let confirmingDelete = false;
      cancelButton.onclick = () => {
        confirmingDelete = false;
        deleteButton.textContent = 'Delete';
        cancelButton.hidden = true;
        exportButton.hidden = false;
        if (convertButton) convertButton.hidden = false;
      };
      deleteButton.onclick = async () => {
        if (deleteButton.disabled) return;
        if (!confirmingDelete) {
          confirmingDelete = true;
          deleteButton.textContent = 'Delete permanently';
          cancelButton.hidden = false;
          exportButton.hidden = true;
          if (convertButton) convertButton.hidden = true;
          return;
        }
        deleteButton.disabled = true;
        cancelButton.disabled = true;
        $('error').textContent = '';
        try {
          const response = await send('DELETE_RECORDING', { name: file.name });
          if (response.error) throw Error(response.error);
          await refreshFiles();
        } catch (e) {
          $('error').textContent = String(e.message || e);
        } finally {
          deleteButton.disabled = false;
          cancelButton.disabled = false;
          cancelButton.onclick();
        }
      };
      item.append(title, exportButton, deleteButton, cancelButton);
      if (convertButton) item.append(convertButton);
      list.append(item);
    }
    updateJobInputs();
  } catch (e) { $('error').textContent = String(e); }
}
$('refreshFiles').onclick = refreshFiles;
refreshFiles();

async function refreshNative() {
  try {
    const {jobs = []} = await send('NATIVE_LIST');
    const list = $('nativeJobs');
    list.replaceChildren();
    $('nativeHistory').hidden = !jobs.length && !hostStatus.enabled;
    for (const job of jobs) {
      const row = document.createElement('div');
      row.className = 'saved-item';
      const title = document.createElement('span');
      title.textContent = `${job.title || 'Recording'} · ${{done:'Saved', error:'Failed', cancelled:'Cancelled'}[job.state] || job.state}`;
      title.title = job.outputPath || job.error || job.title || '';
      row.append(title);
      if (job.canRetry) {
        const retry = document.createElement('button');
        retry.className = 'quiet';
        retry.textContent = 'Retry';
        retry.disabled = busy;
        retry.onclick = async () => {
          retry.disabled = true;
          try {
            const reply = await send('NATIVE_RETRY', {jobId:job.jobId});
            if (reply.error) throw Error(reply.error);
            await update();
          } catch (error) {
            $('error').textContent = error.message;
            retry.disabled = false;
          }
        };
        row.append(retry);
      }
      const cleanup = document.createElement('button');
      cleanup.className = 'quiet';
      cleanup.textContent = 'Clean up';
      let confirming = false;
      const back = document.createElement('button');
      back.className = 'quiet';
      back.textContent = 'Keep';
      back.hidden = true;
      back.onclick = () => {
        confirming = false;
        back.hidden = true;
        cleanup.textContent = 'Clean up';
      };
      cleanup.onclick = async () => {
        if (!confirming) {
          confirming = true;
          cleanup.textContent = 'Delete staged tracks';
          back.hidden = false;
          return;
        }
        cleanup.disabled = true;
        back.disabled = true;
        try {
          const reply = await send('NATIVE_CLEANUP', {jobId:job.jobId});
          if (reply.error) throw Error(reply.error);
          await refreshNative();
        } catch (error) {
          $('error').textContent = error.message;
          cleanup.disabled = false;
          back.disabled = false;
          back.onclick();
        }
      };
      row.append(cleanup, back);
      list.append(row);
    }
  } catch (error) {
    $('error').textContent = error.message;
  }
}

$('copyDiagnostics').onclick = async () => {
  const {state, backend, format, bytes, errorCode} = currentStatus;
  try {
    await navigator.clipboard.writeText(JSON.stringify({
      state, backend, format, bytes, errorCode,
      host:{available:hostStatus.available, version:hostStatus.version, ffmpeg:hostStatus.ffmpeg, ffprobe:hostStatus.ffprobe}
    }, null, 2));
    $('copyDiagnostics').textContent = 'Copied';
  } catch (error) { $('error').textContent = error.message; }
};
void refreshNative();
void checkHost().then(() => { if (hostStatus.enabled) return refreshNative(); });
