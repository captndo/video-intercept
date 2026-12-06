use crate::recording::Recording;
use std::collections::HashSet;
use std::ffi::OsStr;
use std::io;
use std::path::Path;
use walkdir::WalkDir;

pub fn find_recordings(root: &Path) -> io::Result<Vec<Recording>> {
    let mut mp4_files = HashSet::new();
    let mut recordings = Vec::new();
    for entry in WalkDir::new(root) {
        let entry = entry?;
        if !entry.path().is_file() {
            continue;
        }
        let path = entry.into_path();
        match path.extension().and_then(OsStr::to_str) {
            Some("mp4") => {
                mp4_files.insert(path);
            }
            Some("ts") => recordings.push(Recording::TransportStream {
                output: path.with_extension("remuxed.mp4"),
                input: path,
            }),
            _ => {}
        }
    }

    for audio in &mp4_files {
        let Some(base) = audio
            .file_stem()
            .and_then(OsStr::to_str)
            .and_then(|stem| stem.strip_suffix("-audio"))
        else {
            continue;
        };
        let video = audio.with_file_name(format!("{base}-video.mp4"));
        let legacy_video = audio.with_file_name(format!("{base}.mp4"));
        let video = mp4_files.get(&video).or_else(|| {
            // Generated outputs can share a stem with an unrelated audio export.
            if base.ends_with(".merged") || base.ends_with(".remuxed") || base.ends_with("-audio") {
                return None;
            }
            mp4_files.get(&legacy_video)
        });
        if let Some(video) = video {
            recordings.push(Recording::SplitMp4 {
                video: video.clone(),
                audio: audio.clone(),
                output: audio.with_file_name(format!("{base}.merged.mp4")),
            });
        } else {
            eprintln!(
                "Skipping audio without a matching video: {}",
                audio.display()
            );
        }
    }

    recordings.sort_unstable_by(|a, b| a.output().cmp(b.output()));
    Ok(recordings)
}
