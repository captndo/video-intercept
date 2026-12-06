# Video Intercept

Video Intercept has two subprojects.

- [`extension/`](extension/README.md) contains the Brave and Chromium add-on, its tests, and recording instructions. Load `extension/src/` as the unpacked extension.
- [`mp4walker/`](mp4walker/README.md) contains the Brave native host and the standalone Rust CLI for converting local recordings with FFmpeg.

## Save recordings directly to MP4

Install the native host, enable native recording in the extension settings, and choose an output folder. Brave sends each recording to the local host, which merges or remuxes the tracks with FFmpeg. Browser storage and manual export are available when native recording is disabled or falls back at startup. [Installation and verification](mp4walker/README.md#automatic-mp4-recording-in-brave)

## Convert exported recordings

From **Saved recordings**, export both CMAF tracks to the same folder, or export the MPEG-TS recording. Install Rust with Cargo (Rust 1.85 or later) and make sure `ffmpeg` is on your PATH. From the project root, run:

```sh
cargo run --release --locked --manifest-path mp4walker/Cargo.toml -- "$HOME/Downloads"
```

Replace `"$HOME/Downloads"` with the export folder, or omit it to scan the current directory. The CLI searches subfolders and uses FFmpeg to copy the media streams without re-encoding.

| Exported files in the same folder | Output |
| --- | --- |
| `name-video.mp4` and `name-audio.mp4` | `name.merged.mp4` |
| `name.mp4` and `name-audio.mp4` (legacy naming) | `name.merged.mp4` |
| `name.ts` | `name.remuxed.mp4` |

Outputs are written alongside the exports. A successful rerun replaces the previous output and keeps the original exports. TS remuxing requires streams compatible with the MP4 container.
