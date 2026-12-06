class NativeUploadError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

class NativeHttpStorageBackend {
  async createJob({jobId, connection}) {
    const endpoint = new URL(connection.endpoint);
    if (endpoint.origin !== connection.endpoint || endpoint.protocol !== 'http:' ||
        endpoint.hostname !== '127.0.0.1' || !endpoint.port || !/^[a-f0-9]{64}$/.test(connection.secret) ||
        !Number.isSafeInteger(connection.maxChunk) || connection.maxChunk < 1 || connection.maxChunk > 4 * 1024 * 1024 ||
        !Number.isSafeInteger(connection.targetChunk) || connection.targetChunk < 1 ||
        connection.targetChunk > connection.maxChunk) {
      throw new NativeUploadError('INVALID_ENDPOINT', 'The native host supplied invalid upload settings.');
    }
    return {
      jobId, endpoint: endpoint.origin, secret: connection.secret, chunkSize: connection.targetChunk,
      offsets: Object.fromEntries(connection.tracks.map(track => [track, 0])), abort: new AbortController()
    };
  }

  async control(type, job, fields = {}) {
    const status = await chrome.runtime.sendMessage({ target:'background', type, jobId:job.jobId, ...fields });
    if (!status || status.error) {
      throw new NativeUploadError(status?.code || 'HOST_UNAVAILABLE', status?.error || 'Native recording host disconnected.');
    }
    return status;
  }

  async append(job, track, data) {
    if (!Object.hasOwn(job.offsets, track)) throw new NativeUploadError('INVALID_TRACK', 'Unexpected recording track.');
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    for (let cursor = 0; cursor < bytes.byteLength; cursor += job.chunkSize) {
      const chunk = bytes.subarray(cursor, cursor + job.chunkSize);
      const offset = job.offsets[track];
      const next = offset + chunk.byteLength;
      if (!Number.isSafeInteger(next)) throw new NativeUploadError('OFFSET_MISMATCH', 'The track exceeded its supported size.');
      await this.upload(job, track, offset, next, chunk);
      job.offsets[track] = next;
    }
  }

  async upload(job, track, offset, next, chunk) {
    const url = `${job.endpoint}/v1/jobs/${job.jobId}/tracks/${track}?offset=${offset}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      job.abort.signal.throwIfAborted();
      try {
        const response = await fetch(url, {
          method:'PUT', body:chunk, credentials:'omit', cache:'no-store', redirect:'error',
          signal:AbortSignal.any([job.abort.signal, AbortSignal.timeout(20_000)]),
          headers:{ Authorization:`Bearer ${job.secret}`, 'Content-Type':'application/octet-stream' }
        });
        if (response.ok) {
          const ack = await response.json();
          if (ack.next_offset !== next) throw new NativeUploadError('OFFSET_MISMATCH', 'Native upload acknowledged a different offset.');
          return;
        }
        if (response.status === 409) {
          if ((await response.json().catch(() => null))?.code !== 'TRACK_BUSY') {
            throw new NativeUploadError('OFFSET_MISMATCH', 'Native upload offset or job state conflicted.');
          }
        } else if (response.status !== 408 && response.status !== 503) {
          const code = response.status === 507 ? 'DISK_FULL' : 'UPLOAD_FAILED';
          throw new NativeUploadError(code, `Native upload failed (HTTP ${response.status}).`);
        }
      } catch (error) {
        job.abort.signal.throwIfAborted();
        if (error instanceof NativeUploadError) throw error;
      }
      if (attempt === 2) break;
      const status = await this.control('NATIVE_OFFSET', job);
      const committed = status.committed?.[track];
      if (status.phase !== 'receiving' || (committed !== offset && committed !== next)) {
        throw new NativeUploadError('OFFSET_MISMATCH', 'Could not reconcile the native upload after a timeout.');
      }
      await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1)));
    }
    throw new NativeUploadError('UPLOAD_TIMEOUT', 'Native upload did not acknowledge the chunk.');
  }

  async finalize(job, trackSizes) {
    await this.control('NATIVE_FINALIZE', job, {trackSizes});
    job.secret = null;
  }

  async abort(job, reason) {
    this.interrupt(job);
    if (reason !== 'host_disconnected') {
      await this.control('NATIVE_ABORT', job, {failed: reason !== 'cancelled'});
    }
  }

  interrupt(job) {
    job.abort.abort();
    job.secret = null;
  }
}
