# HLS Recorder 0.6.1 — Brave / Chromium

Use only media you are authorized to record. Open `brave://extensions` or `chrome://extensions`, enable Developer mode, and choose **Load unpacked**. Select the `src/` directory in this subproject (`extension/src/` from the repository root). Reload the video page after installation so the extension can observe fresh playlist responses.

If you previously loaded the unpacked add-on from the repository's former root-level `src/`, export its saved recordings before removing that installation. To access it after the move, temporarily restore a copy of the add-on files at the original path and reload that installation. Chromium derives the ID of this unpacked add-on from its folder path. [Chromium source](https://chromium.googlesource.com/chromium/src/+/main/extensions/common/extension.cc)

## Native MP4 recording

Enable native recording in **Settings** after registering the host. Completed MPEG-TS and split CMAF recordings publish one MP4 to the chosen folder. Use **Stop & save** to finish capture and process its tracks, or **Cancel** to abort. A failed transfer preserves native staging data for cleanup. Conversion can be retried when the host still has verified tracks. [Native host installation](../mp4walker/README.md#automatic-mp4-recording-in-brave)

Enter an **MP4 filename** before starting a native recording or converting a saved TS file. The `.mp4` extension is optional. Leave the field blank to use the recording title or saved source name. If the name is taken, the host saves the next numbered name, for example `Lecture (2).mp4`.

## Browser storage and manual export

For a saved MPEG-TS recording, choose **Convert to MP4** in **Saved recordings**. The native host writes the MP4 to the output folder in Settings and keeps the original `.ts` in browser storage. This action works with automatic native recording turned off, provided the host is installed and an output folder is configured.

1. Play the video in the active tab.
2. Open the extension. Detection runs automatically while the popup is open. The Detect button refreshes the status; it does not initiate network requests.
3. When the stream is detected, set an optional duration limit (0 means unlimited) and click Start recording.
4. Click Stop & save or wait for completion. Refresh Saved recordings and export the resulting files.

The supported CMAF naming pattern is a shared asset directory and stem, with video `<stem>_<height>.m3u8` and audio `<stem>_AAC_<bitrate>_t<track>.m3u8`. The most recently observed matching audio and video playlists are selected; the recording uses fixed renditions. A complete pair is required. Detection is limited to the configured media origins (the previously supported CDN, the new observed media origin, and localhost). Other playlist naming conventions may be misclassified as legacy MPEG-TS. Only successful playlist responses associated with a tab are remembered, and navigation clears them. Playlist URLs remain in browser session storage and are not displayed in the UI. No captured URLs or credentials are bundled.

## CMAF recording

CMAF recording begins at the start of the VOD. In browser storage mode, it saves two separate MP4 tracks to OPFS. A partial recording can end with unequal track durations. Export the tracks from **Saved recordings**.

CMAF does not support encrypted playlists, live refresh, changing initialization segments, master-only detection, or adaptive changes during recording. Detection uses the observed naming convention rather than parsing a master manifest. Signed URLs can expire and browser-side fetches may fail due to server authentication or request context. The native and browser storage paths are covered by a Linux Brave smoke test with generated media.

## Tests

Run `node --test tests/*.cjs` from `extension/`. Tests use mock browser APIs and synthetic URLs. For a local smoke test, serve an authorized unencrypted HLS fixture using the naming convention above and play it with an HLS player in a localhost tab. Verify exported files with `ffprobe`.

### v0.5.2
Recording elapsed time is frozen when finalization begins, including on errors. Quality-switch detection is not changed in this release.

### v0.6.0
Adds the observed MPEG-TS media origin to the automatic detection filter and host permissions. Finite MPEG-TS playlists (`EXT-X-ENDLIST`) are downloaded from their first segment to their last, with sequential requests as soon as the previous segment is saved; there is no playback-clock pacing. The existing recorder already used this request loop. VOD limits now count saved media duration (rounded up to the next complete segment), while live limits use wall-clock time. The popup reports percentage, segment count, average effective speed and estimated time remaining for MPEG-TS VOD. The recording remains in its selected rendition and exports a `.ts` file. No parallel downloading or rate-limit bypass is implemented. MPEG-TS parsing now rejects initialization maps and byte ranges rather than treating them as transport streams. This is a format safety guard, not a full solution for the previously reported CMAF detection issue. The timer fix from 0.5.2 is retained. All tests are synthetic; actual Brave compatibility and server behavior are unverified. Use only authorized media and respect provider permissions and access restrictions.

### v0.6.1
Added PHLEARN page origin permissions and aligned CDN listener permissions. Browser integration remains unverified.
