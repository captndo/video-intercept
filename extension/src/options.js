const field = id => document.getElementById(id);
const feedback = field('feedback');

async function load() {
  const values = await chrome.storage.local.get(NATIVE_DEFAULTS);
  for (const [id, value] of Object.entries(values)) {
    if (typeof value === 'boolean') field(id).checked = value;
    else field(id).value = value;
  }
}

field('settings').addEventListener('submit', async event => {
  event.preventDefault();
  const nativeEnabled = field('nativeEnabled').checked;
  const outputDirectory = field('outputDirectory').value;
  if (nativeEnabled && !outputDirectory.startsWith('/')) {
    feedback.textContent = 'Enter an absolute output folder before enabling native recording.';
    field('outputDirectory').focus();
    return;
  }
  try {
    await chrome.storage.local.set({
      nativeEnabled, outputDirectory, keepSources:field('keepSources').checked,
      allowFallback:field('allowFallback').checked
    });
    feedback.textContent = 'Settings saved.';
  } catch (error) {
    feedback.textContent = error.message;
  }
});

field('check').addEventListener('click', async () => {
  field('check').disabled = true;
  feedback.textContent = 'Connecting to the native host…';
  try {
    const status = await chrome.runtime.sendMessage({target:'background', type:'NATIVE_CHECK', probe:true});
    feedback.textContent = status.available
      ? `Host ${status.version} connected · FFmpeg ${status.ffmpeg ? 'available' : 'missing'} · ffprobe ${status.ffprobe ? 'available' : 'missing'}`
      : status.error || 'Native recording host unavailable.';
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    field('check').disabled = false;
  }
});

load().catch(error => { feedback.textContent = error.message; });
