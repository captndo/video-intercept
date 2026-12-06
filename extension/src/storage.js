const STORAGE_DIR = 'recordings';

class OpfsStorageBackend {
  async directory() {
    return (await navigator.storage.getDirectory()).getDirectoryHandle(STORAGE_DIR, {create:true});
  }

  async createJob({mode}) {
    const dir = await this.directory();
    const prefix = `hls-recording-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    const names = mode === 'cmaf'
      ? {video:`${prefix}-video.mp4`, audio:`${prefix}-audio.mp4`}
      : {input:`${prefix}.ts`};
    const job = {dir, names, writers:new Map(), created:new Set()};
    if (mode !== 'cmaf') await this.openTrack(job, 'input');
    return job;
  }

  async openTrack(job, track) {
    if (job.writers.has(track)) return job.writers.get(track);
    const handle = await job.dir.getFileHandle(job.names[track], {create:true});
    job.created.add(track);
    const writer = await handle.createWritable();
    job.writers.set(track, writer);
    return writer;
  }

  async append(job, track, bytes) {
    await (await this.openTrack(job, track)).write(bytes);
  }

  async finalize(job) {
    const results = await Promise.allSettled([...job.writers.values()].map(writer => writer.close()));
    job.writers.clear();
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  async abort(job) {
    const failures = await Promise.allSettled([...job.writers.values()].map(writer => writer.abort()));
    job.writers.clear();
    const failure = failures.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    for (const track of job.created) await job.dir.removeEntry(job.names[track]);
  }

  async list() {
    const result = [];
    for await (const [name, handle] of (await this.directory()).entries()) {
      if (handle.kind !== 'file' || ! /\.(ts|mp4)$/.test(name)) continue;
      const file = await handle.getFile();
      result.push({name, bytes:file.size, modified:file.lastModified});
    }
    return result.sort((a,b) => b.modified-a.modified);
  }

  async savedFile(name) {
    const dir = await this.directory();
    const handle = await dir.getFileHandle(name);
    return handle.getFile();
  }

  async download(name) {
    const file = await this.savedFile(name);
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

  async remove(name) {
    if (!/^hls-recording-[0-9TZ-]+(?:\.ts|-(?:video|audio)\.mp4)$/.test(name)) throw Error('Invalid recording name');
    await (await this.directory()).removeEntry(name);
  }
}
