const $ = id => document.getElementById(id);
const send = (type, props = {}) => chrome.runtime.sendMessage({ target: 'background', type, ...props });
const clock = seconds => {
  const s = Math.max(0, Math.floor(seconds || 0));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return `${h ? String(h).padStart(2, '0') + ':' : ''}${String(m).padStart(2,'0')}:${String(s % 60).padStart(2,'0')}`;
};
let detected = false, busy = false, starting = false;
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
  try {
    const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
    if(!tab) throw Error('No active tab');
    const result=await send('START',{tabId:tab.id,maxMinutes:Number($('maxMinutes').value||0)});
    if(result.error) throw Error(result.error);
    await update();
  } catch(e) { $('error').textContent=String(e); }
  finally {starting=false; $('start').disabled=busy || !detected;}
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
    const phase = s.state || 'idle';
    $('status').textContent = ({ idle:'Ready', recording:'Recording', stopping:'Finishing segment…', exporting:'Preparing download…', done:'Recording finished', error:'Recording stopped with error' })[phase] || phase;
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
    if (s.error || s.exportError) $('error').textContent = s.error || `Recording saved; download failed: ${s.exportError}`;
    busy = ['recording','stopping','exporting'].includes(phase);
    $('start').disabled = busy || starting || !detected;
    $('stop').disabled = phase !== 'recording';
    $('detect').disabled = busy;
    $('maxMinutes').disabled = busy;
  } catch (e) { $('error').textContent = String(e); }
}
(async () => { await update(); await detect(); setInterval(async()=>{await update(); if(!busy && !starting) await detect();}, 1000); })();

async function refreshFiles() {
  try {
    const result = await send('LIST_RECORDINGS');
    if (result.error) throw Error(result.error);
    const list = $('files');
    list.replaceChildren();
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
      let confirmingDelete = false;
      cancelButton.onclick = () => {
        confirmingDelete = false;
        deleteButton.textContent = 'Delete';
        cancelButton.hidden = true;
        exportButton.hidden = false;
      };
      deleteButton.onclick = async () => {
        if (deleteButton.disabled) return;
        if (!confirmingDelete) {
          confirmingDelete = true;
          deleteButton.textContent = 'Delete permanently';
          cancelButton.hidden = false;
          exportButton.hidden = true;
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
      list.append(item);
    }
  } catch (e) { $('error').textContent = String(e); }
}
$('refreshFiles').onclick = refreshFiles;
refreshFiles();
