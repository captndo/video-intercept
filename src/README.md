# HLS Recorder 0.6.1 — Brave / Chromium

Use only media you are authorized to record. Load `src/` via `brave://extensions` → Developer mode → Load unpacked. If upgrading, reload the extension and accept the additional host permissions. Reload the video page after installation or upgrade so the extension can observe fresh playlist responses.

## Recording

1. Play the video in the active tab.
2. Open the extension. Detection runs automatically while the popup is open. The Detect button refreshes the status; it does not initiate network requests.
3. When the stream is detected, set an optional duration limit (0 means unlimited) and click Start recording.
4. Click Stop & save or wait for completion. Refresh Saved recordings and export the resulting files.

The supported CMAF naming pattern is a shared asset directory and stem, with video `<stem>_<height>.m3u8` and audio `<stem>_AAC_<bitrate>_t<track>.m3u8`. The most recently observed matching audio and video playlists are selected; the recording uses fixed renditions. A complete pair is required. Detection is limited to the configured media origins (the previously supported CDN, the new observed media origin, and localhost). Other playlist naming conventions may be misclassified as legacy MPEG-TS. Only successful playlist responses associated with a tab are remembered, and navigation clears them. Playlist URLs remain in browser session storage and are not displayed in the UI. No captured URLs or credentials are bundled.

## Export and limitations

CMAF recording begins at the start of the VOD, not the current player position. It saves two separate MP4 tracks to OPFS. A partial recording can end with unequal track durations. Combine exported tracks locally without re-encoding:

```sh
ffmpeg -i recording-video.mp4 -i recording-audio.mp4 -map 0:v:0 -map 1:a:0 -c copy -shortest recording.mp4
```

Replace filenames with actual exports. FFmpeg is not bundled. CMAF does not support encrypted playlists, live refresh, changing initialization segments, master-only detection, or adaptive changes during recording. Detection uses the observed naming convention rather than parsing a master manifest. Signed URLs can expire and browser-side fetches may fail due to server authentication or request context. Browser integration and live website behavior have not been tested.

## Tests

Run `node --test tests/*.cjs` from the root. Tests use mock browser APIs and synthetic URLs; they do not access remote media. For a local smoke test, serve an authorized unencrypted HLS fixture using the naming convention above and play it with an HLS player in a localhost tab. Verify exported files with `ffprobe`.

### v0.5.2
Recording elapsed time is frozen when finalization begins, including on errors. Quality-switch detection is not changed in this release.

### v0.6.0
Adds the observed MPEG-TS media origin to the automatic detection filter and host permissions. Finite MPEG-TS playlists (`EXT-X-ENDLIST`) are downloaded from their first segment to their last, with sequential requests as soon as the previous segment is saved; there is no playback-clock pacing. The existing recorder already used this request loop. VOD limits now count saved media duration (rounded up to the next complete segment), while live limits use wall-clock time. The popup reports percentage, segment count, average effective speed and estimated time remaining for MPEG-TS VOD. The recording remains in its selected rendition and exports a `.ts` file. No parallel downloading or rate-limit bypass is implemented. MPEG-TS parsing now rejects initialization maps and byte ranges rather than treating them as transport streams. This is a format safety guard, not a full solution for the previously reported CMAF detection issue. The timer fix from 0.5.2 is retained. All tests are synthetic; actual Brave compatibility and server behavior are unverified. Use only authorized media and respect provider permissions and access restrictions.

### v0.6.1
Added PHLEARN page origin permissions and aligned CDN listener permissions. Browser integration remains unverified.
