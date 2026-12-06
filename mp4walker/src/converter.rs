use crate::recording::Recording;
use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{self, Command};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

pub fn convert_all(recordings: &[Recording]) -> io::Result<()> {
    let max_jobs = thread::available_parallelism().map_or(1, |count| count.get());
    let mut failed = 0;
    for batch in recordings.chunks(max_jobs) {
        failed += thread::scope(|scope| {
            let jobs: Vec<_> = batch
                .iter()
                .map(|recording| scope.spawn(move || convert(recording)))
                .collect();
            jobs.into_iter()
                .zip(batch)
                .map(
                    |(job, recording)| match job.join().expect("conversion thread panicked") {
                        Ok(()) => {
                            println!("Saved {}", recording.output().display());
                            0
                        }
                        Err(error) => {
                            eprintln!("Failed to save {}: {error}", recording.output().display());
                            1
                        }
                    },
                )
                .sum::<usize>()
        });
    }
    if failed > 0 {
        return Err(io::Error::other(format!("{failed} conversion(s) failed")));
    }
    Ok(())
}

pub(crate) fn ffmpeg_command(
    program: &Path,
    recording: &Recording,
    staged: &Path,
    native: bool,
) -> Command {
    let mut ffmpeg = Command::new(program);
    ffmpeg.args(["-nostdin", "-y", "-loglevel", "error"]);
    match recording {
        Recording::SplitMp4 { video, audio, .. } => {
            for input in [video, audio] {
                if native {
                    ffmpeg.args(["-protocol_whitelist", "file", "-f", "mov"]);
                }
                ffmpeg.arg("-i").arg(input);
            }
            ffmpeg.args(["-map", "0:v:0", "-map", "1:a:0"]);
        }
        Recording::TransportStream { input, .. } => {
            if native {
                ffmpeg.args(["-protocol_whitelist", "file", "-f", "mpegts"]);
            }
            ffmpeg.arg("-i").arg(input);
            ffmpeg.args(["-map", "0:v:0", "-map", "0:a:0?"]);
        }
    }

    ffmpeg.args(["-c", "copy", "-f", "mp4"]).arg(staged);
    ffmpeg
}

pub fn convert(recording: &Recording) -> io::Result<()> {
    let output = recording.output();
    let staged = reserve_staging_file(output)?;
    let result = ffmpeg_command(Path::new("ffmpeg"), recording, &staged, false)
        .status()
        .map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                io::Error::other("FFmpeg was not found on PATH")
            } else {
                io::Error::other(format!("could not run FFmpeg: {error}"))
            }
        })
        .and_then(|status| {
            if status.success() {
                fs::rename(&staged, output)
            } else {
                Err(io::Error::other(format!("FFmpeg exited with {status}")))
            }
        });
    if result.is_err() {
        let _ = fs::remove_file(staged);
    }
    result
}

pub(crate) fn reserve_staging_file(output: &Path) -> io::Result<PathBuf> {
    static NEXT_ID: AtomicUsize = AtomicUsize::new(0);
    loop {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let path = output.with_file_name(format!(".mp4walker-{}-{id}.part", process::id()));
        match File::create_new(&path) {
            Ok(_) => return Ok(path),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
}
