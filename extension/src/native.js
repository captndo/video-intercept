const HOST_NAME = 'com.video_intercept.mp4walker';
const NATIVE_DEFAULTS = {nativeEnabled:false, outputDirectory:'', keepSources:false, allowFallback:true};
const NATIVE_LATEST = 'latestNativeJob';
const NATIVE_ROW = 'nativeJob:';
const NATIVE_BUSY = ['initializing', 'recording', 'stopping', 'finalizing', 'processing', 'cancelling'];
const NATIVE_FALLBACK = ['HOST_UNAVAILABLE', 'NATIVE_TIMEOUT', 'VERSION_MISMATCH', 'FFMPEG_NOT_FOUND'];
const NATIVE_PHASE = {receiving:'recording', completed:'done', failed:'error'};

class NativeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function disconnectedHost(detail) {
  const message = 'The native recording host disconnected.';
  return new NativeError('HOST_UNAVAILABLE', detail ? `${message} ${detail}` : message);
}

class NativeClient {
  constructor(onEvent = () => {}, onDisconnect = () => {}) {
    this.pending = new Map();
    try {
      this.port = chrome.runtime.connectNative(HOST_NAME);
    } catch (error) {
      throw disconnectedHost(error.message);
    }
    this.port.onMessage.addListener(message => {
      if (!message || typeof message !== 'object') return;
      if (message.request_id) {
        const waiter = this.pending.get(message.request_id);
        if (!waiter) return;
        this.settle(message.request_id);
        if (message.v !== 1 || (waiter.jobId && waiter.jobId !== message.job_id)) {
          waiter.reject(new NativeError('VERSION_MISMATCH', 'The native host supplied an incompatible response.'));
        } else if (message.type === 'error') {
          waiter.reject(new NativeError(message.error?.code || 'NATIVE_ERROR', message.error?.message || 'Native recording failed.'));
        } else {
          waiter.resolve(message);
        }
      } else if (message.v === 1 && message.job_id && Number.isSafeInteger(message.event_seq)) {
        onEvent(message);
      }
    });
    this.port.onDisconnect.addListener(() => {
      const detail = chrome.runtime.lastError?.message;
      if (this.closed) return;
      const error = disconnectedHost(detail);
      this.close(false, error);
      onDisconnect(error);
    });
  }

  settle(id) {
    clearTimeout(this.pending.get(id)?.timer);
    this.pending.delete(id);
  }

  request(type, payload = {}, timeout = 12_000) {
    if (this.closed) return Promise.reject(this.closeError);
    const request_id = crypto.randomUUID();
    const message = {v:1, type, request_id, ...payload};
    if (new TextEncoder().encode(JSON.stringify(message)).byteLength > 64 * 1024) {
      return Promise.reject(new NativeError('INVALID_REQUEST', 'The native control message is too large.'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.settle(request_id);
        reject(new NativeError('NATIVE_TIMEOUT', 'The native recording host did not respond.'));
      }, timeout);
      this.pending.set(request_id, {resolve, reject, timer, jobId:payload.job_id});
      try {
        this.port.postMessage(message);
      } catch (error) {
        this.settle(request_id);
        reject(disconnectedHost(error.message));
      }
    });
  }

  async hello() {
    const reply = await this.request('hello', {supported_versions:[1]});
    if (reply.selected_version !== 1 || !reply.capabilities) {
      throw new NativeError('VERSION_MISMATCH', 'The installed native host does not support protocol v1.');
    }
    return reply;
  }

  close(disconnect = true, error = disconnectedHost()) {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error;
    for (const [id, waiter] of this.pending) {
      this.settle(id);
      waiter.reject(error);
    }
    if (disconnect) this.port.disconnect();
  }
}

class NativeJobs {
  constructor(getRecorder, relay) {
    this.getRecorder = getRecorder;
    this.relay = relay;
  }

  settings() {
    return chrome.storage.local.get(NATIVE_DEFAULTS);
  }

  remember(job, latest = false) {
    const data = {[NATIVE_ROW + job.id]:job.status};
    if (latest) data[NATIVE_LATEST] = job.id;
    if (latest || this.latest?.jobId === job.id) this.latest = job.status;
    return chrome.storage.local.set(data);
  }

  async withClient(action) {
    const client = new NativeClient();
    try {
      const hello = await client.hello();
      return await action(client, hello);
    } finally {
      client.close();
    }
  }

  async check(force = false) {
    const settings = await this.settings();
    if (!force && !settings.nativeEnabled) return {enabled:false};
    if (this.active?.host) return {...this.active.host, enabled:settings.nativeEnabled};
    try {
      const info = await this.withClient((_, hello) => ({
        available:true, ffmpeg:hello.capabilities.ffmpeg, ffprobe:hello.capabilities.ffprobe,
        version:hello.host_version
      }));
      return {...info, enabled:settings.nativeEnabled};
    } catch (error) {
      return {enabled:settings.nativeEnabled, available:false, code:error.code, error:error.message};
    }
  }

  async open(jobId, {format, title, settings, source, outputName = ''}) {
    if (typeof outputName !== 'string') throw new NativeError('INVALID_OUTPUT_NAME', 'Enter a plain MP4 filename.');
    outputName = outputName.trim();
    if (outputName && !settings.nativeEnabled) {
      throw new NativeError('NATIVE_DISABLED', 'Enable native MP4 recording in Settings to use a filename for new recordings.');
    }
    if (!settings.nativeEnabled) return {backend:'opfs'};
    const job = this.activate(jobId, {format, title:outputName || title, source, startedAt:Date.now(), bytes:0});
    try {
      job.client = this.connect(job);
      const hello = await job.client.hello();
      job.host = {available:true, ffmpeg:hello.capabilities.ffmpeg, ffprobe:hello.capabilities.ffprobe, version:hello.host_version};
      if (!job.host.ffmpeg) throw new NativeError('FFMPEG_NOT_FOUND', 'FFmpeg is missing in Brave’s native host.');
      if (outputName && hello.capabilities.output_names !== true) {
        throw new NativeError('HOST_UPDATE_REQUIRED', 'Rebuild and reinstall the native host to use a custom MP4 filename.');
      }
    } catch (error) {
      this.release(job);
      if (settings.allowFallback && NATIVE_FALLBACK.includes(error.code)) {
        return {backend:'opfs', fallback:error.message};
      }
      throw error;
    }

    try {
      await this.remember(job, true);
      const reply = await job.client.request('create_job', {
        job_id:jobId, title, format, keep_sources:settings.keepSources,
        ...(outputName ? {output_name:outputName} : {}),
        destination:{mode:'configured_directory', directory:settings.outputDirectory}
      });
      job.created = true;
      const tracks = format === 'cmaf' ? ['video', 'audio'] : ['input'];
      if (!Array.isArray(reply.tracks) || reply.tracks.length !== tracks.length ||
          !tracks.every(track => reply.tracks.includes(track))) {
        throw new NativeError('INVALID_TRACK', 'The native host returned an incompatible track layout.');
      }
      job.status = {...job.status, state:'recording'};
      await this.remember(job);
      return {backend:'native', connection:{endpoint:reply.endpoint, secret:reply.session_secret,
        tracks, maxChunk:reply.max_chunk_bytes, targetChunk:reply.target_chunk_bytes || 1024 * 1024}};
    } catch (error) {
      if (job.created) {
        await job.client.request('cancel_job', {job_id:jobId, failed:true}).catch(() => {});
      }
      if (this.active === job) this.release(job);
      job.status = {...job.status, state:'error', endedAt:Date.now(), error:error.message, errorCode:error.code,
        reconcile:job.created || error.code === 'NATIVE_TIMEOUT' || error.code === 'HOST_UNAVAILABLE'};
      await this.remember(job);
      throw error;
    }
  }

  activate(id, status) {
    if (this.active) throw new NativeError('JOB_BUSY', 'A native recording or conversion is already active.');
    const job = {id, status:{...status, jobId:id, backend:'native', state:'initializing', eventSeq:-1}};
    this.active = job;
    return job;
  }

  connect(job) {
    return new NativeClient(
      message => this.apply(job, message),
      error => {
        if (this.active !== job || !job.created) return;
        job.status = {...job.status, state:'error', errorCode:'HOST_UNAVAILABLE',
          error:error.message, endedAt:job.status.endedAt || Date.now(), reconcile:true};
        this.release(job);
        void this.remember(job).catch(console.error);
        void this.relay('NATIVE_DISCONNECTED', {jobId:job.id}).catch(() => {});
      }
    );
  }

  release(job) {
    if (this.active === job) this.active = null;
    job.client?.close();
  }

  apply(job, message) {
    if (message.job_id !== job.id || message.event_seq < job.status.eventSeq || !message.phase) return;
    const phase = NATIVE_PHASE[message.phase] || message.phase;
    if (!NATIVE_BUSY.includes(phase) && !['done', 'error', 'cancelled'].includes(phase)) return;
    const old = job.status;
    const bytes = Object.values(message.committed || {}).reduce((sum, count) => sum + count, 0);
    const state = phase === 'recording' && old.state === 'stopping' ? 'stopping' : phase;
    const failure = message.error?.code === 'RECORDING_FAILED' ? job.recorderFailure || message.error : message.error;
    job.status = {...old, state, bytes, eventSeq:message.event_seq, reconcile:false,
      endedAt:['recording', 'stopping'].includes(state) ? old.endedAt : old.endedAt || Date.now(),
      error:state === 'error' ? failure?.message || old.error : undefined,
      errorCode:failure?.code, canRetry:message.can_retry, outputPath:message.output_path};
    if (old.state !== state || old.reconcile) void this.remember(job).catch(console.error);
    if (!NATIVE_BUSY.includes(state) && this.active === job) {
      this.release(job);
      if (state === 'error' || state === 'cancelled') void this.relay('NATIVE_DISCONNECTED', {jobId:job.id}).catch(() => {});
    }
  }

  async recorderCommand(type, {jobId, trackSizes, failure}) {
    const job = this.active;
    if (!job?.created || job.id !== jobId) throw new NativeError('HOST_UNAVAILABLE', 'The native recording job is no longer connected.');
    if (type === 'NATIVE_OFFSET') return job.client.request('get_status', {job_id:jobId});
    if (type === 'NATIVE_FINALIZE') {
      job.status.endedAt = Date.now();
      return job.client.request('finalize_job', {job_id:jobId, track_bytes:trackSizes});
    }
    job.recorderFailure ??= failure;
    return job.client.request('cancel_job', {job_id:jobId, failed:true});
  }

  async cancel() {
    const job = this.active;
    if (!job?.created) return this.relay('CANCEL');
    await this.relay('CANCEL', {jobId:job.id}).catch(() => {});
    try {
      const status = await job.client.request('cancel_job', {job_id:job.id});
      this.apply(job, status);
    } catch (error) {
      if (this.active === job) throw error;
    }
    return job.status;
  }

  async retry(id) {
    const status = (await chrome.storage.local.get(NATIVE_ROW + id))[NATIVE_ROW + id];
    if (!status?.canRetry) throw new NativeError('TRACK_INCOMPLETE', 'No verified sources are available to retry.');
    const job = this.activate(id, {...status, error:undefined, errorCode:undefined, reconcile:false});
    try {
      job.client = this.connect(job);
      const hello = await job.client.hello();
      if (!hello.capabilities.ffmpeg) throw new NativeError('FFMPEG_NOT_FOUND', 'FFmpeg is missing in Brave’s native host.');
      job.created = true;
      job.status.state = 'processing';
      await this.remember(job, true);
      await job.client.request('retry_processing', {job_id:id});
    } catch (error) {
      this.release(job);
      await this.remember({id, status:{...status, reconcile:error.code === 'NATIVE_TIMEOUT'}}, true);
      throw error;
    }
    return job.status;
  }

  async cleanup(id) {
    const row = NATIVE_ROW + id;
    const saved = await chrome.storage.local.get(row);
    if (!saved[row] || NATIVE_BUSY.includes(saved[row].state) || this.active?.id === id) {
      throw new NativeError('INVALID_PHASE', 'This native job cannot be cleaned up right now.');
    }
    await this.withClient(async client => {
      try {
        await client.request('cleanup_job', {job_id:id});
      } catch (error) {
        if (error.code !== 'JOB_NOT_FOUND') throw error;
      }
    });
    await chrome.storage.local.remove(row);
    if (this.latest?.jobId === id) this.latest = null;
    return {ok:true};
  }

  async list() {
    const saved = await chrome.storage.local.get(null);
    return {jobs:Object.entries(saved).filter(([key, job]) => key.startsWith(NATIVE_ROW) && !NATIVE_BUSY.includes(job.state))
      .map(([, job]) => job).sort((a,b) => b.startedAt - a.startedAt)};
  }

  async recover(status) {
    const id = status.jobId;
    if (this.recovery?.id === id && Date.now() < this.recovery.until) return this.recovery.result;
    const job = {id, status:{...status, reconcile:true}};
    const result = (async () => {
      if (NATIVE_BUSY.includes(status.state)) {
        await this.relay('NATIVE_DISCONNECTED', {jobId:id}).catch(() => {});
        job.status = {...job.status, state:'error', error:'Native recording host disconnected.',
          errorCode:'HOST_UNAVAILABLE', endedAt:status.endedAt || Date.now()};
        await this.remember(job);
      }
      try {
        const snapshot = await this.withClient(client => client.request('get_status', {job_id:id}));
        this.apply(job, snapshot);
      } catch (error) {
        if (error.code === 'JOB_NOT_FOUND') {
          job.status = {...job.status, canRetry:false, reconcile:false};
          await this.remember(job);
        }
      }
      return job.status;
    })();
    this.recovery = {id, until:Date.now() + 5000, result};
    return result;
  }

  async status() {
    const recorder = await this.getRecorder();
    const job = this.active;
    if (job) {
      if (job.created && Date.now() - (job.polled || 0) > 1000) {
        job.polled = Date.now();
        void job.client.request('get_status', {job_id:job.id}).then(
          message => this.apply(job, message),
          () => {}
        );
      }
      if (recorder.jobId !== job.id) return job.status;
      const receiving = job.status.state === 'recording';
      return {...recorder, ...job.status, state:receiving && recorder.state === 'stopping' ? 'stopping' : job.status.state,
        bytes:Math.max(recorder.bytes || 0, job.status.bytes || 0)};
    }
    let latest = this.latest;
    if (!latest) {
      const id = (await chrome.storage.local.get(NATIVE_LATEST))[NATIVE_LATEST];
      if (!id) return recorder;
      latest = (await chrome.storage.local.get(NATIVE_ROW + id))[NATIVE_ROW + id];
    }
    if (!latest || (recorder.backend === 'opfs' && recorder.startedAt > latest.startedAt)) return recorder;
    if (latest.reconcile || NATIVE_BUSY.includes(latest.state)) latest = await this.recover(latest);
    if (!this.latest || this.latest.jobId === latest.jobId) this.latest = latest;
    const captureBusy = recorder.jobId === latest.jobId &&
      ['recording', 'stopping', 'exporting', 'cancelling'].includes(recorder.state);
    return {...latest, captureBusy};
  }
}
