use super::config::Tools;
use super::jobs::{Failure, Job, Phase, Result};
use crate::converter::ffmpeg_command;
use crate::recording::Recording;
use serde_json::Value;
use std::collections::VecDeque;
use std::io;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

const LOG_LIMIT: usize = 32 * 1024;

pub async fn available(program: &Path) -> bool {
    program.is_absolute()
        && tokio::time::timeout(
            Duration::from_secs(4),
            Command::new(program)
                .arg("-version")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .status(),
        )
        .await
        .is_ok_and(|status| status.is_ok_and(|status| status.success()))
}

async fn capture(mut input: impl AsyncRead + Unpin) -> io::Result<Vec<u8>> {
    let mut result = VecDeque::new();
    let mut buffer = [0; 4096];
    loop {
        let length = input.read(&mut buffer).await?;
        if length == 0 {
            return Ok(result.into());
        }
        let overflow = (result.len() + length).saturating_sub(LOG_LIMIT);
        result.drain(..overflow);
        result.extend(&buffer[..length]);
    }
}

async fn execute(job: &Job, mut command: Command, capture_output: bool) -> Result<Vec<u8>> {
    let mut stop = job.stop_work.subscribe();
    if stop.borrow().is_some() {
        return Err(Failure::new("INTERRUPTED", "Processing was interrupted"));
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(if capture_output {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                Failure::new(
                    "FFMPEG_NOT_FOUND",
                    "The native host could not run the configured media tool",
                )
            } else {
                Failure::new(
                    "CONVERSION_FAILED",
                    format!("Could not start the media tool ({error})"),
                )
            }
        })?;
    let errors = tokio::spawn(capture(child.stderr.take().unwrap()));
    let output = child
        .stdout
        .take()
        .map(|stream| tokio::spawn(capture(stream)));
    let status = tokio::select! {
        status = child.wait() => status,
        _ = async { let _ = stop.wait_for(Option::is_some).await; } => {
            let _ = child.kill().await;
            Err(io::Error::other("Processing interrupted"))
        }
    };
    let diagnostics = errors
        .await
        .ok()
        .and_then(std::result::Result::ok)
        .unwrap_or_default();
    if !diagnostics.is_empty() {
        job.write_log(&diagnostics);
    }
    if !status.is_ok_and(|status| status.success()) {
        if diagnostics
            .windows(23)
            .any(|chunk| chunk == b"No space left on device")
        {
            return Err(Failure::new(
                "DISK_FULL",
                "Insufficient disk space for the staged MP4",
            ));
        }
        return Err(Failure::new(
            "CONVERSION_FAILED",
            "FFmpeg or MP4 validation failed. See processing.log in the native job directory.",
        ));
    }
    match output {
        Some(output) => output
            .await
            .map_err(|_| {
                Failure::new(
                    "CONVERSION_FAILED",
                    "Could not read the MP4 validation result",
                )
            })?
            .map_err(Failure::from),
        None => Ok(Vec::new()),
    }
}

async fn convert(job: &Arc<Job>, tools: &Tools) -> Result<()> {
    let recording = job.recording();
    let staged = job.reserve_stage()?;
    let command = ffmpeg_command(&tools.ffmpeg, &recording, &staged, true);
    execute(job, command.into(), false).await?;
    if tokio::fs::metadata(&staged).await?.len() == 0 {
        return Err(Failure::new(
            "CONVERSION_FAILED",
            "FFmpeg produced an empty MP4",
        ));
    }
    if let Some(probe) = &tools.ffprobe {
        let mut command = Command::new(probe);
        command
            .args([
                "-v",
                "error",
                "-protocol_whitelist",
                "file",
                "-f",
                "mov",
                "-show_entries",
                "stream=codec_type:format=duration",
                "-of",
                "json",
            ])
            .arg(&staged);
        let bytes = tokio::time::timeout(Duration::from_secs(30), execute(job, command, true))
            .await
            .map_err(|_| Failure::new("CONVERSION_FAILED", "MP4 validation timed out"))??;
        let info: Value = serde_json::from_slice(&bytes).map_err(|_| {
            Failure::new("CONVERSION_FAILED", "Could not parse MP4 validation data")
        })?;
        let tracks = info["streams"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let has_video = tracks.iter().any(|track| track["codec_type"] == "video");
        let has_audio = tracks.iter().any(|track| track["codec_type"] == "audio");
        let duration = info["format"]["duration"]
            .as_str()
            .and_then(|value| value.parse::<f64>().ok());
        if !has_video
            || (matches!(recording, Recording::SplitMp4 { .. }) && !has_audio)
            || !duration.is_some_and(|value| value.is_finite() && value > 0.0)
        {
            return Err(Failure::new(
                "CONVERSION_FAILED",
                "The staged MP4 is missing expected media",
            ));
        }
    }
    let job = job.clone();
    tokio::task::spawn_blocking(move || job.publish(&staged))
        .await
        .map_err(|_| Failure::new("STORAGE_ERROR", "Could not publish the staged MP4"))?
}

pub async fn process(job: Arc<Job>, tools: Tools) {
    if job.phase() == Phase::Processing {
        if let Err(failure) = convert(&job, &tools).await {
            job.finish_failure(failure);
        }
    } else {
        job.finish_failure(Failure::new("INTERRUPTED", "Processing was interrupted"));
    }
}
