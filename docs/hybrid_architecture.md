# Video Intercept — Hybrid Native Backend Specification

**Status:** Implemented and exercised on Linux. macOS release verification is pending.  
**Baseline:** `video-intercept.tar`, extension v0.6.1 and `mp4walker`  
**Target:** Brave / Chromium Manifest V3; Rust native host; FFmpeg  
**Scope:** Local storage and post-processing of recordings the user is authorized to make. Existing remote media access rules remain unchanged.

## 1. Objective

Replace the manual export and conversion workflow with an integrated recording pipeline. When a recording finishes, the extension shall automatically associate its tracks, invoke native post-processing and publish one playable MP4 in a configured output directory. The user shall not have to pair filenames, export separate tracks or invoke FFmpeg manually.

Use a hybrid communication architecture:

- **Control plane:** Chromium Native Messaging, carrying small JSON commands, responses and progress events.
- **Data plane:** a temporary HTTP server bound to the local loopback interface, carrying raw binary recording data directly from the offscreen recorder to Rust.
- **Storage and conversion:** Rust manages temporary files, validates the completed job and invokes the existing FFmpeg conversion logic.
- **Fallback:** retain the existing OPFS recording/export path when native integration is disabled or unavailable before a job begins.

The native host shall be started by Brave on demand. No permanent daemon, fixed listening port, public network service or Base64 media transfer is required.

## 2. Existing implementation and migration boundaries

The supplied repository contains two projects:

| Existing component | Observed behavior | Proposed change |
|---|---|---|
| `extension/src/background.js` | Candidate detection, tab state, offscreen message relay | Add native connection and job coordination; leave detection behavior independent |
| `extension/src/recorder.js` | MPEG-TS recording, OPFS writers, finalization and export | Replace direct storage calls with a shared storage interface |
| `extension/src/cmaf.js` | Separate audio/video writers, initialization and media writes | Use the same storage interface with separate track identifiers |
| `extension/src/offscreen.html` | Loads CMAF and recorder scripts | Load shared storage and transport modules before recording scripts |
| `extension/src/popup.js` | Recording status and saved-file UI | Add native availability, job phase, errors and output information |
| `extension/src/manifest.json` | MV3, offscreen, storage, loopback host permissions | Add `nativeMessaging` and an options page |
| `mp4walker/src/scanner.rs` | Defines `Recording`; discovers MP4 pairs and TS files | Move `Recording` to shared module; retain scanner for CLI only |
| `mp4walker/src/converter.rs` | Private `convert`, public `convert_all`, FFmpeg stream copy, staged output | Expose single-job conversion, capture diagnostics and prevent overwrite |
| `mp4walker/src/main.rs` | Directory-oriented standalone CLI | Retain existing command behavior using shared library |

Do not rewrite stream detection, media acquisition, decryption, playlist handling or provider authorization as part of this migration. Those concerns are independent of local IPC and are not solved by this architecture. Test using locally generated media or explicitly authorized test fixtures.

## 3. Architecture

```mermaid
flowchart TD
  UI[Popup and settings] --> SW[Background service worker]
  SW <-->|Native Messaging: JSON| NH[mp4walker-native]
  SW <-->|Extension messages: job metadata| REC[Offscreen recording engine]
  REC --> SINK[Storage interface]
  SINK -->|Native mode: binary HTTP| HTTP[Temporary loopback server]
  SINK -->|Fallback mode| OPFS[OPFS storage]
  NH --> JM[Native job manager]
  HTTP --> JM
  JM --> TMP[Job-owned temporary tracks]
  TMP --> FF[Shared FFmpeg converter]
  FF --> OUT[Final MP4]
  JM --> NH
```

The service worker owns the control connection; the offscreen document sends binary data directly to the local HTTP endpoint. Neither media bytes nor Base64 representations shall pass through the service worker. The HTTP server only accepts local recording bytes; it does not fetch remote URLs or receive website credentials.

### 3.1 Design decisions

- One active native recording per host instance in the first release. One temporary HTTP listener per recording, potentially serving multiple requests and both tracks.
- Use HTTP request/response rather than WebSocket or raw TCP. Binary upload requests provide natural boundaries, status codes, acknowledgements and retry semantics.
- Bind to `127.0.0.1:0`; the OS selects an available port. Use the actual bound address in the control response.
- Keep the Native Messaging port open through upload and FFmpeg processing. Close the HTTP listener once the inputs are finalized.
- Use direct native storage as the intended production path. Implement and test a standalone synthetic transfer first; optionally use completed OPFS files as an intermediate migration adapter.
- No automatic switch from native storage to OPFS after bytes have been committed: this could silently split a recording. Fail explicitly and preserve available partial data.

## 4. Recording lifecycle

```mermaid
stateDiagram-v2
  [*] --> Ready
  Ready --> Initializing: Start
  Initializing --> Receiving: Host and storage ready
  Receiving --> Finalizing: Stop and save / end of input
  Finalizing --> Processing: Tracks verified and HTTP closed
  Processing --> Completed: Output published
  Initializing --> Failed
  Receiving --> Failed
  Finalizing --> Failed
  Processing --> Failed
  Receiving --> Cancelled: Cancel
  Processing --> Cancelled: Cancel
  Failed --> Processing: Retry verified inputs
  Completed --> [*]
  Cancelled --> [*]
```

1. User starts recording. The extension generates a UUID and snapshots title, storage mode and output configuration.
2. The background worker connects to `com.video_intercept.mp4walker`, negotiates protocol version and checks FFmpeg availability.
3. Rust creates the job directory and binds the HTTP listener. It returns the endpoint, a random session secret and accepted transfer limits over Native Messaging.
4. The offscreen recorder writes the recording's authorized media bytes through the storage interface. MPEG-TS has one `input` track; split MP4 has `video` and `audio` tracks.
5. Each successful upload acknowledges the committed offset. The recorder applies backpressure and reports progress.
6. On normal completion or Stop and save, stop accepting new media, drain outstanding writes, close all logical tracks and send final sizes.
7. Rust verifies the complete track set, lengths and job state, closes the listener and starts FFmpeg.
8. Rust stages output in the destination directory, verifies conversion success and publishes the final file without overwriting an existing file.
9. The extension receives the result and displays the output path. Delete temporary inputs only after successful publication and according to retention settings.
10. Disconnect the native port once the job reaches a terminal state. The host exits cleanly.

Stop and save is a successful partial recording request; Cancel is an abort and must not silently publish an incomplete result. A failed transfer must not automatically trigger conversion.

## 5. Control-plane protocol

### 5.1 Framing and connection

Use `chrome.runtime.connectNative('com.video_intercept.mp4walker')` in the background service worker. The native executable reads and writes JSON messages framed by a four-byte unsigned length in native byte order, followed by UTF-8 bytes. Stdout is exclusively reserved for framed protocol messages; all logs and FFmpeg diagnostics go to stderr or bounded log files.

Choose a project-level maximum control message size of 64 KiB in both directions. Reject oversized messages before allocation. Handle clean EOF separately from truncated frames. Use one serialized writer for responses and asynchronous events to avoid interleaving frames.

Every request has `v`, `type`, `request_id` and, where applicable, `job_id`. Responses echo `request_id`. Events have `job_id` and a monotonically increasing `event_seq`. Protocol version 1 is proposed; reject incompatible versions explicitly.

### 5.2 Message types

| Request | Required payload | Result |
|---|---|---|
| `hello` | supported protocol versions | selected version, host version, FFmpeg capabilities |
| `create_job` | UUID, title, format, destination policy | endpoint, session secret, allowed tracks, chunk limit |
| `get_status` | job ID | phase, per-track committed offsets, errors |
| `finalize_job` | job ID, final byte counts per track | acceptance or validation error; then processing events |
| `cancel_job` | job ID | cancellation status |
| `retry_processing` | job ID | acceptance if verified inputs remain |
| `cleanup_job` | job ID | cleanup confirmation |
| `ping` | none | pong |

Hosts that advertise `output_names` in the `hello` capabilities accept an optional `output_name` in `create_job`. The host validates it as a filename in the configured directory and uses the recording title when it is omitted.

Example initialization (illustrative values):

```json
{"v":1,"type":"create_job","request_id":"r2","job_id":"0c21d593-3cf0-4b43-9a9d-c492f42d7839","format":"cmaf","title":"Local test recording","destination":{"mode":"configured_directory"}}
```

```json
{"v":1,"type":"job_created","request_id":"r2","job_id":"0c21d593-3cf0-4b43-9a9d-c492f42d7839","endpoint":"http://127.0.0.1:49152","session_secret":"<random secret>","tracks":["video","audio"],"max_chunk_bytes":4194304}
```

Example completion request:

```json
{"v":1,"type":"finalize_job","request_id":"r3","job_id":"0c21d593-3cf0-4b43-9a9d-c492f42d7839","track_bytes":{"video":104857600,"audio":4194304}}
```

Example asynchronous result:

```json
{"v":1,"type":"job_completed","job_id":"0c21d593-3cf0-4b43-9a9d-c492f42d7839","event_seq":9,"output_path":"/home/user/Videos/Local test recording.mp4","output_bytes":109051904}
```

Errors shall include a stable code, human-readable message, phase and retryability; examples: `HOST_UNAVAILABLE`, `VERSION_MISMATCH`, `DISK_FULL`, `OFFSET_MISMATCH`, `TRACK_INCOMPLETE`, `FFMPEG_NOT_FOUND`, `CONVERSION_FAILED`, `OUTPUT_EXISTS`. Never include remote signed URLs or session secrets in logs.

## 6. Binary data-plane protocol

### 6.1 HTTP interface

Use `PUT /v1/jobs/{job_id}/tracks/{track}?offset={offset}` with `Content-Type: application/octet-stream` and a bearer session secret in the Authorization header. The request body is raw bytes; no JSON or Base64 encoding. Only fixed track identifiers from the job format are accepted.

Successful response: HTTP 200 with a small JSON acknowledgement containing `next_offset`. The offset is measured in raw bytes from the start of the track. The client must not advance until the server confirms the write.

| Status | Meaning |
|---|---|
| 200 | Chunk committed or identical retry acknowledged |
| 400 | Malformed request or invalid metadata |
| 401/403 | Missing or invalid session authorization |
| 404 | Unknown job or track |
| 409 | Unexpected offset, conflicting retry or job not receiving |
| 413 | Chunk exceeds configured maximum |
| 507 | Insufficient storage |
| 500 | Internal write failure |

Initial limits: 1 MiB target chunk size, 4 MiB maximum, one in-flight request per track and at most two tracks uploading simultaneously. These are engineering defaults, subject to benchmark results. Larger buffers may improve throughput; smaller buffers reduce latency and memory.

### 6.2 Ordering, retries and backpressure

- The extension splits large writes into bounded chunks, preserving byte order within each track.
- Rust serializes writes per track. Independent audio/video tracks may be written concurrently.
- Enforce `offset == committed_offset` for a new write. Buffer at most one bounded chunk per request before appending, and roll back partial writes on failure where possible.
- If an acknowledgement is lost, query the committed offset. For a retry of an already committed range, compare the bytes or their recorded digest before returning success. Conflicting bytes must fail rather than be appended again.
- Never acknowledge a partial write. Acknowledgements indicate successful write completion, not necessarily crash-durable disk sync. Flush and sync files before finalization; document any recovery checkpoint policy.
- Use bounded timeouts and limited retries only for transient local transfer failures. Permanent validation or authorization failures terminate the job.
- Backpressure must reach the recorder: await the storage append promise before accepting unbounded additional data. Do not accumulate the entire recording in browser RAM.
- Once finalization begins, reject new uploads and wait for accepted writes to finish before validating lengths.

### 6.3 Security

Bind only to IPv4 loopback; do not bind to `0.0.0.0`. Generate a cryptographically random session secret of at least 256 bits. Scope it to the single job and expire it on finalization, cancellation, timeout or disconnect. Do not put the secret in query strings or persistent browser storage.

Validate the Host header and, when present, the Origin against the registered extension origin. Do not rely on CORS alone as authentication. Do not enable wildcard CORS; if Chromium requires preflight, permit only the expected extension origin, methods and headers. Reject unrelated routes and limit request size, concurrency and idle time. Never serve arbitrary files, accept arbitrary filesystem paths in upload requests, or expose a general command execution endpoint. No remote URLs or media authorization data are accepted by the HTTP service.

## 7. Storage and job model

```text
<user-private application data>/jobs/<uuid>/
  job.json
  video.mp4       # CMAF only
  audio.mp4       # CMAF only
  input.ts        # MPEG-TS only
  processing.log
```

Use OS-appropriate private application storage, not a globally writable predictable directory. Rust chooses and validates all file paths. Store job state and metadata using atomic replacement; never trust a title as a path. Keep a job manifest with format, expected track set, committed lengths, state, timestamps, output policy and last error. Do not persist the HTTP session secret.

Use a persistent private staging directory rather than an automatically deleted `TempDir` if retry after process exit is required. Native host startup shall identify interrupted jobs, retain verified inputs, and mark incomplete uploads as interrupted. First release need not resume interrupted uploads, but must support retrying conversion of fully finalized inputs. Apply retention limits and provide explicit cleanup.

### 7.1 Storage abstraction in JavaScript

Proposed interface:

```js
class RecordingStorage {
  async createJob(metadata) { /* returns job handle */ }
  async append(job, track, bytes) { /* resolves after acknowledged write */ }
  async finalize(job, trackSizes) { /* seals inputs */ }
  async abort(job, reason) { /* stops writes and records failure */ }
}
```

Implement `OpfsStorageBackend` using existing OPFS code, and `NativeHttpStorageBackend` using the endpoint obtained from the service worker. Track associations use UUIDs and explicit roles, never filename heuristics. Existing recorder format handling remains responsible for producing valid input media; the storage layer treats bytes as opaque.

## 8. Rust implementation

Proposed layout:

```text
mp4walker/
  Cargo.toml
  src/
    lib.rs
    recording.rs
    scanner.rs
    converter.rs
    native.rs
    protocol.rs
    jobs.rs
    server.rs
    storage.rs
    config.rs
    bin/
      mp4walker.rs
      mp4walker-native.rs
```

The existing CLI remains available as `mp4walker [directory]`. Both binaries use the shared library. Move the current `Recording` enum into `recording.rs`, update scanner and converter imports and expose the existing single-recording converter as a library function. Native jobs construct `Recording::SplitMp4` or `Recording::TransportStream` directly using the verified native paths; the scanner is not involved.

Suggested dependencies: keep `walkdir`; add `serde`, `serde_json`, `tokio`, `axum`, `uuid`, a cryptographic random source and an OS application-directory helper. Pin compatible versions through Cargo.lock. A bounded blocking worker or `tokio::process` can run FFmpeg without blocking control messages or cancellation. Use a single Native Messaging stdout writer; keep the HTTP task and native control loop independent.

### 8.1 FFmpeg conversion

Retain current stream-copy mappings and staged-output approach. Example for valid local split tracks:

```sh
ffmpeg -nostdin -loglevel error -i video.mp4 -i audio.mp4 \
  -map 0:v:0 -map 1:a:0 -c copy -f mp4 output.part
```

For MPEG-TS, retain the current `0:v:0` and optional `0:a:0?` mappings. Use `std::process::Command` or `tokio::process::Command` with separate arguments, never a shell. Capture bounded stderr and optionally parse `-progress pipe:1`; redirect child stdout away from the native protocol stream. Use `ffprobe` to validate expected tracks and plausible durations where available; do not silently truncate or change timestamps to hide synchronization issues.

Native jobs stage in the configured destination directory and publish with atomic no-replace semantics. If a name is taken, try numbered names such as `Lecture (2).mp4`. Preserve verified inputs on failure for retry. The standalone CLI retains its documented replacement behavior on rerun. Compression, HEVC/AV1 options and native file dialogs are follow-up features.

## 9. Extension implementation

```text
extension/src/
  manifest.json       # add nativeMessaging and options_ui
  background.js       # connection owner and job coordination
  native.js           # control protocol client, request correlation
  storage.js          # backend selection and OPFS implementation
  native-http.js      # bounded binary uploads
  recorder.js         # integrate storage interface
  cmaf.js             # integrate storage interface
  offscreen.html      # load dependencies
  popup.html/js/css   # state, progress, diagnostics
  options.html/js/css # native and destination configuration
```

Use existing `http://127.0.0.1/*` permission for loopback requests; verify access in Brave. Do not widen unrelated host permissions for this feature. The native control port is owned by the service worker, and the offscreen document receives only the current job's local transfer parameters through internal extension messaging. Restrict message handlers to intended extension contexts; never expose native commands to ordinary websites or content-script input. Keep secrets in memory only.

Persist nonsecret job metadata and terminal status in extension storage so closing/reopening the popup cannot reset the state. If the native port disconnects, report a clear error and stop recording; do not continue a misleading timer. Verify service-worker/offscreen lifetimes in a real browser, including closing the popup and worker restarts.

### 9.1 UI and configuration

Settings: native integration enabled, output directory, retain source tracks on success, explicit OPFS fallback policy. Prefer an OS-selected or manually entered absolute directory validated by Rust; no implicit shell expansion. For MVP, use configured-directory output; later add native Save As / folder chooser if desired.

Popup: show host connectivity, FFmpeg availability, current job title and format, storage backend, recorded bytes, transfer throughput, phase, elapsed time, last error, and final output path. Separate recording, finalization and processing progress. Freeze timer on terminal states. A diagnostics copy button must redact secrets, remote URLs and any sensitive fields. Provide a retry action for verified inputs after FFmpeg failure.

## 10. Performance and transport evaluation

Media bitrate is not the same as incoming download rate. Real-time 8.25 Mbps media needs roughly 1.03 MB/s of payload; a faster local ingestion pipeline may need to match the actual measured download rate. The following are design targets, not measured results:

| Incoming rate | Raw payload | Target local throughput (2x headroom) |
|---:|---:|---:|
| 100 Mbps | 12.5 MB/s | 25 MB/s |
| 250 Mbps | 31.25 MB/s | 62.5 MB/s |
| 500 Mbps | 62.5 MB/s | 125 MB/s |
| 1 Gbps | 125 MB/s | 250 MB/s |

Use decimal MB/s for throughput and binary MiB for chunk sizes. Native Messaging carries only metadata; ten 500-byte events per second correspond to about 5 KB/s before framing. Base64 would add about 33% to bulk media traffic; the HTTP design avoids it.

With one outstanding 1 MiB request, throughput is approximately `chunk_bytes / acknowledgement_seconds`; at 10 ms it is about 105 MB/s. Actual performance depends on browser scheduling, disk I/O, CPU and implementation. Measure rather than assume.

Benchmark synthetic local bytes (not a third-party stream) using 64 MiB, 256 MiB and 1 GiB datasets; chunk sizes 64 KiB, 256 KiB, 1 MiB and 4 MiB; discard and disk destinations; one and two concurrent tracks. Record wall time, payload MB/s, CPU usage, peak memory, p50/p95 acknowledgement latency and SHA-256 integrity. Run three or more repeats and report medians and spread. Compare a bounded Native Messaging Base64 baseline only if useful. Verify memory does not grow proportionally with recording length and that disk throughput is not confused with page-cache throughput. Select defaults based on results and keep backpressure regardless of benchmark speed. The Linux benchmark retained the 1 MiB target and 4 MiB request limit. [Linux benchmark results](hybrid_benchmark.md)

## 11. Installation

Build both binaries with `cargo build --release`. Install the native executable into a user-controlled executable directory, then register a Native Messaging host manifest in Brave's OS-specific registration location:

```json
{"name":"com.video_intercept.mp4walker","description":"Video Intercept native processing host","path":"/absolute/path/to/mp4walker-native","type":"stdio","allowed_origins":["chrome-extension://EXTENSION_ID/"]}
```

The browser starts the executable directly; a separate native binary avoids needing command-line arguments in the host manifest. The installer must obtain or accept the actual installed extension ID, use an absolute executable path, verify FFmpeg availability in the native host environment (which may differ from shell PATH), and provide uninstall instructions. OS-specific Brave paths and registration details must be validated on the target machine before release. Do not register wildcard extension origins.

## 12. Implementation sequence and acceptance criteria

| Phase | Deliverable | Acceptance test |
|---|---|---|
| 1 | Shared Rust library | Existing CLI still merges local MP4 pairs and remuxes TS; no regressions |
| 2 | Native messaging host and client | Brave settings can ping host, negotiate version and report missing FFmpeg |
| 3 | Temporary HTTP server | Synthetic upload of two tracks produces byte-identical files; listener closes at finalization |
| 4 | Performance benchmark | Throughput, CPU and memory measured; choose chunk and concurrency defaults |
| 5 | Native conversion pipeline | Locally generated split MP4 and TS fixtures produce valid playable MP4; inputs survive failure |
| 6 | Storage abstraction | Both existing backends can write to OPFS or native sink; synthetic browser integration tests pass |
| 7 | UI, settings, diagnostics | Correct phase and timer across popup reopen, cancellation, failure and retry |
| 8 | Installation and end-to-end testing | Fresh Brave installation, actual native connection, local authorized fixtures, successful final file and cleanup |

### Required negative tests

- Malformed or oversized native frames; unknown protocol version; stdout pollution.
- Wrong session secret, wrong job ID, invalid track, non-loopback bind prevention, invalid origin/host, oversized HTTP body.
- Out-of-order offset, duplicated chunk, conflicting retry, lost acknowledgement, partial disk write, final length mismatch.
- Host disconnect during upload; popup closure; worker restart; cancellation during upload and conversion; idle server timeout.
- Missing FFmpeg, corrupt input, output name collision, unwritable output directory and disk full.
- No conversion before all required tracks are finalized; no temporary input deletion before successful publication; no listener remaining after terminal state.

Test layers: Rust unit tests for framing, jobs and converter; HTTP integration tests for data integrity and security; existing Node regression tests for extension behavior; real Brave integration tests using synthetic/local fixtures. Passing unit tests alone is not evidence that browser integration works.

## 13. Definition of done and deferred work

MVP is complete when a user can install the native host, select a destination, start an authorized recording and obtain one valid MP4 automatically, without manual export or pairing. The native server exists only for that recording, memory use is bounded, errors are actionable, verified inputs can be retried, and the standalone CLI and OPFS fallback remain functional.

Deferred: multiple simultaneous native jobs, resumable incomplete uploads, optional compression, native save dialogs, direct raw TCP or WebSocket transports, provider-specific acquisition changes and universal stream detection.

## 14. Assumptions and open decisions

- The specification was derived from the supplied v0.6.1 repository. The native recorder and host are implemented in the current repository.
- HTTP chunk sizes, concurrency, 64 KiB control limit, 2x performance headroom and single-job scope are proposed defaults, not user-provided constraints or benchmark results.
- The first release uses a configured output directory instead of a native Save As dialog to reduce integration risk.
- macOS is the release target and Linux is the development platform. Verify Brave registration, FFmpeg, disk throughput and browser IPC on the target Mac before release.
- The architecture does not resolve existing remote stream detection or server authorization errors. Native processing receives only media that the existing authorized recording pipeline has already obtained.
