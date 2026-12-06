# mp4walker

mp4walker searches a directory and its subdirectories for split MP4 tracks and MPEG-TS files. It writes the resulting MP4s alongside the inputs and copies streams without re-encoding.

Requires Rust 1.85 or later, Cargo, and `ffmpeg` on your PATH. Run the following from `mp4walker/`, substituting your media directory.

```sh
cargo run --release --locked -- "/path/to/media"
```

Omit the directory argument to scan the current directory. Each split pair must be in the same folder. A successful rerun replaces the output and keeps the inputs.

Use `cargo check --locked` from this directory to check the crate.

## Automatic MP4 recording in Brave

Install Rust 1.85 or later and FFmpeg on the target Mac or Linux machine. Install `ffprobe` alongside FFmpeg to enable the output stream and duration checks. Load `extension/src/` as an unpacked extension in stable Brave and copy its ID from `brave://extensions`.

From the repository root, build and register the host for your user account.

```sh
cargo build --release --locked --manifest-path mp4walker/Cargo.toml
mp4walker/target/release/mp4walker-native install YOUR_EXTENSION_ID
```

The installer finds FFmpeg and records its absolute path for Brave. Pass an absolute FFmpeg path as the second argument if you use a custom installation. The same installer command updates an existing registration. Use the same unpacked extension path to keep its ID and existing browser recordings.

On macOS, Brave looks for Native Messaging manifests in the shared `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/` directory. The installer writes its manifest there and in Brave’s own directory, using the extension ID you supply. [Brave startup code](https://github.com/brave/brave-core/blob/v1.100.62/app/brave_main_delegate.cc#L128-L151)

Launch Brave normally, including from Finder on macOS, and open **Settings** in the recorder popup. Choose an existing absolute output folder on a local filesystem, enable native recording, and click **Test connection**. A successful recording displays its final MP4 path. Stop & save finishes the current segment and starts processing. Cancel stops the job before publication. When conversion fails after source verification, **Retry** uses the staged sources. **Clean up** deletes the native job data and leaves any published MP4 in the output folder.

Successful jobs remove their staged source tracks by default. Failed and interrupted jobs keep their data for inspection or explicit cleanup. When retained input reaches 50 GiB, clean up a native job before starting another. On macOS, job data lives in `~/Library/Application Support/Video Intercept/jobs/`. On Linux it lives in `${XDG_DATA_HOME:-~/.local/share}/video-intercept/jobs/`. Job directories contain the manifest and any retained tracks or FFmpeg diagnostics.

To unregister the host, run the following command. The executable, job data, and published recordings stay on disk. Disabling native mode in the extension settings also restores browser storage.

```sh
mp4walker/target/release/mp4walker-native uninstall
```

## Verification

Run the following commands from the repository root. The integration suites generate and use local media only.

```sh
cargo test --locked --manifest-path mp4walker/Cargo.toml
node --test extension/tests/*.cjs
python3 -B mp4walker/tests/hybrid_integration.py mp4walker/target/release
node extension/tests/brave-smoke.mjs
python3 -B mp4walker/bench/transfer.py --json mp4walker/target/hybrid-benchmark.json
```

The Python native integration and benchmark runners use Linux. The Brave smoke runner uses Node 22 or later and an isolated Linux Brave profile. Set `BRAVE` to the browser’s executable path if it differs from `brave`.

For the macOS release check, install on the target Mac and run `node extension/tests/brave-smoke.mjs --serve`. Open the printed loopback address in Brave, load each of the two test playlists, and start recording from the popup. Verify the resulting MP4s with `ffprobe` and playback. Exercise Stop & save, cancellation during upload and conversion, popup reopen, forced worker or host interruption, retry after browser restart, and fallback with the host unregistered. Confirm the temporary listener closes and source retention follows the settings. Run this check on macOS before release.
