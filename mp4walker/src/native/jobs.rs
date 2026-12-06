use super::config::{private_dir, private_file, random_hex, sync_dir, write_json};
use crate::recording::Recording;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{Semaphore, mpsc, watch};
use tokio::task::JoinHandle;
use uuid::Uuid;

const RETAINED_BUDGET: u64 = 50 * 1024 * 1024 * 1024;
type Offsets = BTreeMap<Track, u64>;
pub type Result<T> = std::result::Result<T, Failure>;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Failure {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

impl Failure {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            retryable: false,
        }
    }
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        if matches!(error.raw_os_error(), Some(libc::ENOSPC | libc::EDQUOT)) {
            return Self::new("DISK_FULL", "Insufficient disk space for the recording");
        }
        Self::new("STORAGE_ERROR", format!("Native storage error ({error})"))
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum Track {
    Input,
    Video,
    Audio,
}

impl Track {
    fn file_name(self) -> &'static str {
        match self {
            Self::Input => "input.ts",
            Self::Video => "video.mp4",
            Self::Audio => "audio.mp4",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Format {
    Ts,
    Cmaf,
}

impl Format {
    fn tracks(self) -> &'static [Track] {
        match self {
            Self::Ts => &[Track::Input],
            Self::Cmaf => &[Track::Video, Track::Audio],
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Receiving,
    Finalizing,
    Processing,
    Cancelling,
    Completed,
    Cancelled,
    Failed,
}

impl Phase {
    pub fn terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Cancelled | Self::Failed)
    }
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
pub struct Identity {
    device: u64,
    inode: u64,
    bytes: u64,
}

impl From<Metadata> for Identity {
    fn from(value: Metadata) -> Self {
        Self {
            device: value.dev(),
            inode: value.ino(),
            bytes: value.len(),
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct Manifest {
    job_id: String,
    origin: String,
    title: String,
    format: Format,
    phase: Phase,
    committed: Offsets,
    verified: bool,
    keep_sources: bool,
    output_path: PathBuf,
    #[serde(default)]
    output_stem: Option<String>,
    output: Option<Identity>,
    staged: Option<PathBuf>,
    last_error: Option<Failure>,
    created_at: u64,
    updated_at: u64,
    event_seq: u64,
}

impl Manifest {
    fn snapshot(&self) -> Value {
        let completed = self.phase == Phase::Completed;
        json!({
            "job_id": self.job_id, "phase": self.phase, "event_seq": self.event_seq,
            "committed": self.committed, "format": self.format, "title": self.title,
            "created_at": self.created_at, "updated_at": self.updated_at, "error": self.last_error,
            "output_path": completed.then_some(&self.output_path),
            "output_bytes": self.output.as_ref().filter(|_| completed).map(|file| file.bytes),
            "can_retry": self.phase == Phase::Failed && self.verified,
        })
    }

    fn set_phase(&mut self, phase: Phase) {
        self.phase = phase;
        self.updated_at = now();
        self.event_seq += 1;
    }
}

pub struct Job {
    dir: PathBuf,
    _lock: File,
    manifest: Mutex<Manifest>,
    pub slots: BTreeMap<Track, Arc<Semaphore>>,
    pub activity: Mutex<Instant>,
    pub listener: Mutex<Option<JoinHandle<()>>>,
    pub stop_http: watch::Sender<bool>,
    pub stop_work: watch::Sender<Option<Failure>>,
    messages: mpsc::Sender<Value>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn validate_id(id: &str) -> Result<()> {
    Uuid::parse_str(id)
        .ok()
        .filter(|uuid| uuid.hyphenated().to_string() == id && !uuid.is_nil())
        .map(|_| ())
        .ok_or_else(|| Failure::new("INVALID_JOB_ID", "Expected a canonical UUID"))
}

fn lock(dir: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(dir.join("lock"))?;
    // The descriptor owns the advisory lock until the job's final reference is dropped.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(file)
}

pub fn under_budget(root: &Path) -> io::Result<bool> {
    let mut bytes = 0u64;
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        for track in [Track::Input, Track::Video, Track::Audio] {
            match entry.path().join(track.file_name()).symlink_metadata() {
                Ok(info) => bytes = bytes.saturating_add(info.len()),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
        if bytes >= RETAINED_BUDGET {
            return Ok(false);
        }
    }
    Ok(true)
}

impl Job {
    fn new(dir: PathBuf, lock: File, manifest: Manifest, messages: mpsc::Sender<Value>) -> Self {
        let slots = manifest
            .format
            .tracks()
            .iter()
            .map(|track| (*track, Arc::new(Semaphore::new(1))))
            .collect();
        Self {
            dir,
            _lock: lock,
            slots,
            manifest: Mutex::new(manifest),
            messages,
            activity: Mutex::new(Instant::now()),
            listener: Mutex::new(None),
            stop_http: watch::channel(false).0,
            stop_work: watch::channel(None).0,
        }
    }

    pub fn create(
        root: &Path,
        id: &str,
        origin: &str,
        request: Create,
        messages: mpsc::Sender<Value>,
    ) -> Result<Self> {
        validate_id(id)?;
        let output_stem = request
            .output_name
            .as_deref()
            .map(validate_output_name)
            .transpose()?;
        if request.destination.mode != "configured_directory"
            || !request.destination.directory.is_absolute()
        {
            return Err(Failure::new(
                "INVALID_DESTINATION",
                "Choose an absolute output directory",
            ));
        }
        let destination = request.destination.directory.canonicalize().map_err(|_| {
            Failure::new(
                "INVALID_DESTINATION",
                "The output directory could not be opened",
            )
        })?;
        if !destination.is_dir() || destination.to_str().is_none() {
            return Err(Failure::new(
                "INVALID_DESTINATION",
                "Choose an existing, accessible output directory",
            ));
        }
        let probe = destination.join(format!(
            ".video-intercept-{}.part",
            super::config::random_hex::<12>()?
        ));
        private_file(&probe).map_err(|error| {
            let failure = Failure::from(error);
            if failure.code == "DISK_FULL" {
                failure
            } else {
                Failure::new(
                    "INVALID_DESTINATION",
                    "The output directory is not writable by Brave's native host",
                )
            }
        })?;
        let link = probe.with_extension("probe");
        let probe_result = publish_no_replace(&probe, &link);
        fs::remove_file(&probe)?;
        probe_result?;
        fs::remove_file(link)?;
        if !under_budget(root)? {
            return Err(Failure::new(
                "RETENTION_LIMIT",
                "Clean up retained source tracks before starting a new native job",
            ));
        }

        let dir = root.join(id);
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|error| {
                if error.kind() == io::ErrorKind::AlreadyExists {
                    Failure::new("JOB_EXISTS", "This recording already has a native job")
                } else {
                    error.into()
                }
            })?;
        let result = (|| {
            let locked = lock(&dir)?;
            let title: String = request
                .title
                .chars()
                .take(44)
                .map(|c| {
                    if c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.') {
                        c
                    } else {
                        '_'
                    }
                })
                .collect();
            let title = title.trim_matches([' ', '.']);
            let title = if title.is_empty() { "Recording" } else { title };
            let output_stem = output_stem.unwrap_or_else(|| {
                let stem = without_mp4_extension(title).trim_end_matches([' ', '.']);
                if stem.is_empty() { "Recording" } else { stem }
            });
            let output_path = destination.join(format!("{output_stem}.mp4"));
            let mut committed = BTreeMap::new();
            for track in request.format.tracks() {
                private_file(&dir.join(track.file_name()))?;
                committed.insert(*track, 0);
            }
            let timestamp = now();
            let manifest = Manifest {
                job_id: id.into(),
                origin: origin.into(),
                title: title.into(),
                format: request.format,
                keep_sources: request.keep_sources,
                phase: Phase::Receiving,
                committed,
                verified: false,
                output_path,
                output_stem: Some(output_stem.into()),
                output: None,
                staged: None,
                last_error: None,
                created_at: timestamp,
                updated_at: timestamp,
                event_seq: 0,
            };
            write_json(&dir.join("job.json"), &manifest)?;
            sync_dir(root)?;
            Ok(Self::new(dir.clone(), locked, manifest, messages))
        })();
        if result.is_err() {
            let _ = fs::remove_dir_all(&dir);
        }
        result
    }

    pub fn open(
        root: &Path,
        id: &str,
        origin: &str,
        messages: mpsc::Sender<Value>,
    ) -> Result<Self> {
        validate_id(id)?;
        let dir = root.join(id);
        if !dir.symlink_metadata().is_ok_and(|info| info.is_dir()) {
            return Err(Failure::new("JOB_NOT_FOUND", "Native job was not found"));
        }
        private_dir(&dir)?;
        let locked = lock(&dir).map_err(|error| {
            if error.kind() == io::ErrorKind::WouldBlock {
                Failure::new("JOB_BUSY", "The native job is owned by an active host")
            } else {
                error.into()
            }
        })?;
        let mut manifest: Manifest = serde_json::from_slice(&fs::read(dir.join("job.json"))?)
            .map_err(|_| Failure::new("STORAGE_ERROR", "Could not read the native job manifest"))?;
        if manifest.job_id != id || manifest.origin != origin {
            return Err(Failure::new("JOB_NOT_FOUND", "Native job was not found"));
        }
        if !manifest.phase.terminal() {
            let published = manifest.output.as_ref().is_some_and(|expected| {
                manifest
                    .output_path
                    .symlink_metadata()
                    .is_ok_and(|info| info.is_file() && &Identity::from(info) == expected)
            });
            if published {
                sync_dir(manifest.output_path.parent().unwrap())?;
                manifest.set_phase(Phase::Completed);
                manifest.last_error = None;
            } else {
                if !manifest.verified {
                    for (track, bytes) in &mut manifest.committed {
                        *bytes = dir
                            .join(track.file_name())
                            .metadata()
                            .map_or(0, |info| info.len());
                    }
                }
                manifest.set_phase(Phase::Failed);
                manifest.output = None;
                let mut error = Failure::new(
                    "INTERRUPTED",
                    "The native host stopped before this job finished",
                );
                error.retryable = manifest.verified;
                manifest.last_error = Some(error);
            }
            write_json(&dir.join("job.json"), &manifest)?;
        }
        let job = Self::new(dir, locked, manifest, messages);
        job.remove_unused_files();
        Ok(job)
    }

    pub fn phase(&self) -> Phase {
        self.manifest.lock().unwrap().phase
    }

    pub fn snapshot(&self) -> Value {
        self.manifest.lock().unwrap().snapshot()
    }

    pub fn tracks(&self) -> &'static [Track] {
        self.manifest.lock().unwrap().format.tracks()
    }

    fn persist(&self, manifest: &Manifest) -> io::Result<()> {
        write_json(&self.dir.join("job.json"), manifest)
    }

    fn event(&self, manifest: &Manifest) {
        let mut message = manifest.snapshot();
        message["v"] = json!(1);
        message["type"] = json!(match manifest.phase {
            Phase::Completed => "job_completed",
            Phase::Failed => "job_failed",
            _ => "job_status",
        });
        // Intermediate states can be queried. Keep the terminal event for clients without a popup open.
        if let Err(mpsc::error::TrySendError::Full(message)) = self.messages.try_send(message) {
            if manifest.phase.terminal() {
                let messages = self.messages.clone();
                tokio::spawn(async move {
                    let _ = messages.send(message).await;
                });
            }
        }
    }

    pub fn append(&self, track: Track, offset: u64, body: &[u8]) -> Result<u64> {
        let committed = self.manifest.lock().unwrap().committed[&track];
        let end = offset
            .checked_add(body.len() as u64)
            .ok_or_else(|| Failure::new("OFFSET_MISMATCH", "Chunk range overflows"))?;
        if offset > committed || (offset < committed && end > committed) {
            return Err(Failure::new("OFFSET_MISMATCH", "Unexpected track offset"));
        }
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .open(self.dir.join(track.file_name()))?;
        if offset < committed {
            file.seek(SeekFrom::Start(offset))?;
            let mut comparison = [0; 8192];
            for part in body.chunks(comparison.len()) {
                file.read_exact(&mut comparison[..part.len()])?;
                if part != &comparison[..part.len()] {
                    return Err(Failure::new(
                        "OFFSET_MISMATCH",
                        "Retry bytes differ from committed bytes",
                    ));
                }
            }
            return Ok(committed);
        }
        if file.metadata()?.len() != committed {
            return Err(Failure::new(
                "STORAGE_ERROR",
                "The source track size changed unexpectedly",
            ));
        }
        file.seek(SeekFrom::Start(offset))?;
        if let Err(error) = file.write_all(body) {
            if file.set_len(committed).is_err() {
                return Err(Failure::new(
                    "STORAGE_ERROR",
                    "Could not restore a partially written track",
                ));
            }
            return Err(error.into());
        }
        self.manifest.lock().unwrap().committed.insert(track, end);
        *self.activity.lock().unwrap() = Instant::now();
        Ok(end)
    }

    pub fn begin_finalize(&self, expected: &Offsets) -> Result<bool> {
        let mut manifest = self.manifest.lock().unwrap();
        if manifest.phase != Phase::Receiving {
            if matches!(
                manifest.phase,
                Phase::Finalizing | Phase::Processing | Phase::Completed
            ) {
                return Ok(false);
            }
            return Err(Failure::new(
                "INVALID_PHASE",
                "This job cannot be finalized",
            ));
        }
        if expected.keys().ne(manifest.committed.keys())
            || expected.values().any(|length| *length == 0)
        {
            return Err(Failure::new(
                "TRACK_INCOMPLETE",
                "Every required track must have a positive final size",
            ));
        }
        manifest.set_phase(Phase::Finalizing);
        self.stop_http.send_replace(true);
        self.event(&manifest);
        Ok(true)
    }

    pub async fn drain(&self) {
        let listener = self.listener.lock().unwrap().take();
        if let Some(listener) = listener {
            let _ = listener.await;
        }
        for slot in self.slots.values() {
            let _permit = slot.acquire().await;
        }
    }

    pub fn seal(&self, expected: &Offsets) -> Result<()> {
        {
            let manifest = self.manifest.lock().unwrap();
            if manifest.phase != Phase::Finalizing {
                return Err(Failure::new(
                    "INVALID_PHASE",
                    "Finalization was interrupted",
                ));
            }
            if &manifest.committed != expected {
                return Err(Failure::new(
                    "TRACK_INCOMPLETE",
                    "Committed track sizes differ from the final sizes",
                ));
            }
        }
        self.verify_tracks(expected)?;
        let mut manifest = self.manifest.lock().unwrap();
        if manifest.phase != Phase::Finalizing {
            return Err(Failure::new(
                "INVALID_PHASE",
                "Finalization was interrupted",
            ));
        }
        let mut next = manifest.clone();
        next.verified = true;
        next.set_phase(Phase::Processing);
        self.persist(&next)?;
        *manifest = next;
        self.event(&manifest);
        Ok(())
    }

    fn verify_tracks(&self, expected: &Offsets) -> Result<()> {
        for (track, bytes) in expected {
            let file = File::open(self.dir.join(track.file_name()))?;
            if *bytes == 0 || file.metadata()?.len() != *bytes {
                return Err(Failure::new(
                    "TRACK_INCOMPLETE",
                    "A source file is missing data",
                ));
            }
            file.sync_all()?;
        }
        Ok(())
    }

    pub fn prepare_retry(&self) -> Result<()> {
        let mut manifest = self.manifest.lock().unwrap();
        if manifest.phase != Phase::Failed || !manifest.verified {
            return Err(Failure::new(
                "TRACK_INCOMPLETE",
                "This job has no verified sources to retry",
            ));
        }
        self.verify_tracks(&manifest.committed)?;
        let mut next = manifest.clone();
        next.set_phase(Phase::Processing);
        next.last_error = None;
        self.persist(&next)?;
        *manifest = next;
        self.event(&manifest);
        Ok(())
    }

    pub fn recording(&self) -> Recording {
        let manifest = self.manifest.lock().unwrap();
        let output = manifest.output_path.clone();
        match manifest.format {
            Format::Ts => Recording::TransportStream {
                input: self.dir.join(Track::Input.file_name()),
                output,
            },
            Format::Cmaf => Recording::SplitMp4 {
                video: self.dir.join(Track::Video.file_name()),
                audio: self.dir.join(Track::Audio.file_name()),
                output,
            },
        }
    }

    pub fn reserve_stage(&self) -> Result<PathBuf> {
        let mut manifest = self.manifest.lock().unwrap();
        if manifest.phase != Phase::Processing {
            return Err(Failure::new("INVALID_PHASE", "Processing was interrupted"));
        }
        let staged = manifest.output_path.with_file_name(format!(
            ".video-intercept-{}-{}.part",
            manifest.job_id,
            random_hex::<8>()?
        ));
        private_file(&staged)?;
        manifest.staged = Some(staged.clone());
        if let Err(error) = self.persist(&manifest) {
            let _ = fs::remove_file(&staged);
            manifest.staged = None;
            return Err(error.into());
        }
        Ok(staged)
    }

    pub fn write_log(&self, diagnostics: &[u8]) {
        let text = String::from_utf8_lossy(diagnostics);
        let mut log = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(self.dir.join("processing.log"));
        if let Ok(log) = &mut log {
            for line in text.lines() {
                if !line.contains("://") && !line.to_ascii_lowercase().contains("bearer") {
                    let _ = writeln!(log, "{line}");
                }
            }
        }
    }

    pub fn publish(&self, staged: &Path) -> Result<()> {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(staged)?;
        if !file.metadata()?.is_file() {
            return Err(Failure::new(
                "STORAGE_ERROR",
                "The staged output is not a regular file",
            ));
        }
        file.sync_all()?;
        let identity = Identity::from(file.metadata()?);
        let mut manifest = self.manifest.lock().unwrap();
        if manifest.phase != Phase::Processing {
            return Err(Failure::new("INVALID_PHASE", "Processing was interrupted"));
        }
        manifest.output = Some(identity);
        self.publish_link(staged, &mut manifest)?;
        let mut completed = manifest.clone();
        completed.set_phase(Phase::Completed);
        // Keep the staging link and source tracks if the publication checkpoint cannot be made durable.
        if sync_dir(manifest.output_path.parent().unwrap())
            .and_then(|_| self.persist(&completed))
            .is_err()
        {
            *manifest = completed;
            self.event(&manifest);
            return Ok(());
        }
        *manifest = completed;
        self.event(&manifest);
        drop(manifest);
        self.remove_unused_files();
        Ok(())
    }

    fn publish_link(&self, staged: &Path, manifest: &mut Manifest) -> Result<()> {
        let Some(stem) = &manifest.output_stem else {
            // Older jobs already have a durable output name.
            self.persist(manifest)?;
            return publish_no_replace(staged, &manifest.output_path);
        };
        let stem = stem.clone();
        for number in 1..=9999 {
            let filename = if number == 1 {
                format!("{stem}.mp4")
            } else {
                format!("{stem} ({number}).mp4")
            };
            let candidate = manifest.output_path.with_file_name(filename);
            match candidate.symlink_metadata() {
                Ok(_) => continue,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
            manifest.output_path = candidate;
            // Store the exact path and staged file identity before linking so recovery can find it.
            self.persist(manifest)?;
            match publish_no_replace(staged, &manifest.output_path) {
                Err(error) if error.code == "OUTPUT_EXISTS" => continue,
                result => return result,
            }
        }
        Err(Failure::new(
            "OUTPUT_EXISTS",
            "There are no available numbers for this MP4 filename",
        ))
    }

    pub fn abort(self: &Arc<Self>, failure: Failure) {
        let mut manifest = self.manifest.lock().unwrap();
        if manifest.phase.terminal() || manifest.phase == Phase::Cancelling {
            return;
        }
        let receiving = manifest.phase == Phase::Receiving;
        manifest.set_phase(Phase::Cancelling);
        self.stop_http.send_replace(true);
        self.stop_work.send_replace(Some(failure));
        self.event(&manifest);
        drop(manifest);
        if receiving {
            let job = self.clone();
            tokio::spawn(async move {
                job.drain().await;
                job.finish_failure(Failure::new("INTERRUPTED", "Recording interrupted"));
            });
        }
    }

    pub fn finish_failure(&self, failure: Failure) {
        let mut manifest = self.manifest.lock().unwrap();
        if manifest.phase.terminal() {
            return;
        }
        let mut failure = self.stop_work.borrow().clone().unwrap_or(failure);
        failure.retryable = failure.code != "CANCELLED" && manifest.verified;
        manifest.set_phase(if failure.code == "CANCELLED" {
            Phase::Cancelled
        } else {
            Phase::Failed
        });
        manifest.last_error = Some(failure);
        manifest.output = None;
        let _ = self.persist(&manifest);
        self.event(&manifest);
        drop(manifest);
        self.remove_unused_files();
    }

    fn remove_unused_files(&self) {
        let mut manifest = self.manifest.lock().unwrap();
        if manifest.phase.terminal() {
            if let Some(staged) = &manifest.staged {
                if fs::remove_file(staged).is_ok() || !staged.exists() {
                    manifest.staged = None;
                    let _ = self.persist(&manifest);
                }
            }
        }
        if manifest.phase == Phase::Completed && !manifest.keep_sources {
            for track in manifest.format.tracks() {
                let _ = fs::remove_file(self.dir.join(track.file_name()));
            }
        }
    }

    pub fn cleanup(&self) -> Result<()> {
        if !self.phase().terminal() {
            return Err(Failure::new(
                "INVALID_PHASE",
                "Wait for the native job to finish before cleanup",
            ));
        }
        self.remove_unused_files();
        fs::remove_dir_all(&self.dir)?;
        sync_dir(self.dir.parent().unwrap())?;
        Ok(())
    }
}

fn publish_no_replace(staged: &Path, output: &Path) -> Result<()> {
    fs::hard_link(staged, output).map_err(|error| {
        if error.kind() == io::ErrorKind::AlreadyExists {
            Failure::new("OUTPUT_EXISTS", "An output with this name already exists")
        } else if matches!(error.raw_os_error(), Some(libc::ENOTSUP | libc::EPERM)) {
            Failure::new(
                "INVALID_DESTINATION",
                "The destination does not support no-overwrite publication",
            )
        } else {
            error.into()
        }
    })
}

fn without_mp4_extension(name: &str) -> &str {
    match name.rsplit_once('.') {
        Some((stem, extension)) if extension.eq_ignore_ascii_case("mp4") => stem,
        _ => name,
    }
}

fn validate_output_name(name: &str) -> Result<&str> {
    let stem = without_mp4_extension(name.trim()).trim_end();
    if stem.is_empty()
        || stem.len() > 200
        || stem.starts_with('.')
        || stem.ends_with('.')
        || stem.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
        || stem.chars().any(char::is_control)
    {
        return Err(Failure::new(
            "INVALID_OUTPUT_NAME",
            "Enter a plain filename of up to 200 bytes without path separators, reserved characters, or leading or trailing dots",
        ));
    }
    Ok(stem)
}

#[derive(Deserialize)]
pub struct Destination {
    mode: String,
    directory: PathBuf,
}

#[derive(Deserialize)]
pub struct Create {
    pub format: Format,
    title: String,
    destination: Destination,
    #[serde(default)]
    output_name: Option<String>,
    #[serde(default)]
    keep_sources: bool,
}
