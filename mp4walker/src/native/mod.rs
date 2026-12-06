mod config;
mod jobs;
mod processing;
mod protocol;
mod server;

use config::{Tools, data_root, extension_origin, load_tools, private_dir};
use jobs::{Create, Failure, Job, Phase, Result, Track};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io::{self, BufReader, BufWriter};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};

struct Host {
    origin: String,
    jobs: PathBuf,
    tools: Tools,
    messages: mpsc::Sender<Value>,
    active: Option<Arc<Job>>,
    ffmpeg_ready: Option<bool>,
}

#[derive(Deserialize)]
struct Request {
    #[serde(rename = "type")]
    kind: String,
    v: u32,
    job_id: Option<String>,
}

impl Host {
    fn lookup(&self, id: &str) -> Result<Arc<Job>> {
        if let Some(active) = &self.active {
            if active.snapshot()["job_id"] == id {
                return Ok(active.clone());
            }
        }
        Ok(Arc::new(Job::open(
            &self.jobs,
            id,
            &self.origin,
            self.messages.clone(),
        )?))
    }

    fn require_slot(&mut self) -> Result<()> {
        if self
            .active
            .as_ref()
            .is_some_and(|job| !job.phase().terminal())
        {
            return Err(Failure::new("JOB_BUSY", "A native job is already active"));
        }
        self.active = None;
        Ok(())
    }

    fn require_ffmpeg(&self) -> Result<()> {
        if self.ffmpeg_ready != Some(true) {
            return Err(Failure::new(
                "FFMPEG_NOT_FOUND",
                "FFmpeg is missing or could not run in Brave's native host",
            ));
        }
        Ok(())
    }

    async fn dispatch(&mut self, request: &Request, value: Value) -> Result<Value> {
        if request.v != 1 {
            return Err(Failure::new(
                "VERSION_MISMATCH",
                "This host requires protocol version 1",
            ));
        }
        if request.kind == "hello" {
            if !value["supported_versions"]
                .as_array()
                .is_some_and(|versions| versions.iter().any(|version| version == 1))
            {
                return Err(Failure::new(
                    "VERSION_MISMATCH",
                    "No compatible native protocol version",
                ));
            }
            let ffmpeg = processing::available(&self.tools.ffmpeg).await;
            let ffprobe = match &self.tools.ffprobe {
                Some(program) => processing::available(program).await,
                None => false,
            };
            if !ffprobe {
                self.tools.ffprobe = None;
            }
            self.ffmpeg_ready = Some(ffmpeg);
            return Ok(json!({
                "type": "hello", "selected_version": 1, "host_version": env!("CARGO_PKG_VERSION"),
                "capabilities": {"ffmpeg": ffmpeg, "ffprobe": ffprobe, "output_names": true}
            }));
        }
        if request.kind == "ping" {
            return Ok(json!({"type": "pong"}));
        }
        if self.ffmpeg_ready.is_none() {
            return Err(Failure::new(
                "HELLO_REQUIRED",
                "Negotiate the native protocol before using jobs",
            ));
        }
        let id = request
            .job_id
            .as_deref()
            .ok_or_else(|| Failure::new("INVALID_JOB_ID", "Missing job ID"))?;
        match request.kind.as_str() {
            "create_job" => {
                self.require_slot()?;
                self.require_ffmpeg()?;
                let create: Create = serde_json::from_value(value)
                    .map_err(|_| Failure::new("INVALID_REQUEST", "Invalid native job settings"))?;
                let endpoint = server::Endpoint::bind().await?;
                let job = Arc::new(Job::create(
                    &self.jobs,
                    id,
                    &self.origin,
                    create,
                    self.messages.clone(),
                )?);
                let response = json!({
                    "type": "job_created", "endpoint": format!("http://{}", endpoint.host),
                    "session_secret": endpoint.secret, "tracks": job.tracks(),
                    "max_chunk_bytes": server::MAX_CHUNK, "target_chunk_bytes": 1024 * 1024,
                });
                endpoint.spawn(id.into(), self.origin.clone(), job.clone());
                self.active = Some(job);
                Ok(response)
            }
            "get_status" => {
                let mut status = self.lookup(id)?.snapshot();
                status["type"] = json!("job_status");
                Ok(status)
            }
            "finalize_job" => {
                let sizes: BTreeMap<Track, u64> =
                    serde_json::from_value(value["track_bytes"].clone()).map_err(|_| {
                        Failure::new("TRACK_INCOMPLETE", "Invalid final track sizes")
                    })?;
                let job = self.lookup(id)?;
                let begin = match job.begin_finalize(&sizes) {
                    Ok(begin) => begin,
                    Err(failure) => {
                        if job.phase() == Phase::Receiving {
                            job.abort(failure.clone());
                        }
                        return Err(failure);
                    }
                };
                if begin {
                    let tools = self.tools.clone();
                    tokio::spawn(async move {
                        job.drain().await;
                        let synced = job.clone();
                        let result = tokio::task::spawn_blocking(move || synced.seal(&sizes))
                            .await
                            .unwrap_or_else(|_| {
                                Err(Failure::new(
                                    "STORAGE_ERROR",
                                    "Could not seal the recording tracks",
                                ))
                            });
                        match result {
                            Ok(()) => processing::process(job, tools).await,
                            Err(failure) => job.finish_failure(failure),
                        }
                    });
                }
                Ok(json!({"type": "finalize_accepted"}))
            }
            "cancel_job" => {
                let job = self.lookup(id)?;
                let failure = if value["failed"] == true {
                    Failure::new(
                        "RECORDING_FAILED",
                        "The browser recorder stopped before finalization",
                    )
                } else {
                    Failure::new("CANCELLED", "Recording cancelled")
                };
                job.abort(failure);
                let mut status = job.snapshot();
                status["type"] = json!("cancel_accepted");
                Ok(status)
            }
            "retry_processing" => {
                self.require_slot()?;
                self.require_ffmpeg()?;
                let job = self.lookup(id)?;
                job.prepare_retry()?;
                self.active = Some(job.clone());
                tokio::spawn(processing::process(job, self.tools.clone()));
                Ok(json!({"type": "retry_accepted"}))
            }
            "cleanup_job" => {
                let job = self.lookup(id)?;
                job.cleanup()?;
                if self
                    .active
                    .as_ref()
                    .is_some_and(|active| Arc::ptr_eq(active, &job))
                {
                    self.active = None;
                }
                Ok(json!({"type": "cleanup_confirmed"}))
            }
            _ => Err(Failure::new("UNKNOWN_REQUEST", "Unknown native request")),
        }
    }

    async fn handle(&mut self, value: Value) {
        let request = serde_json::from_value::<Request>(value.clone());
        let Some(id) = value["request_id"]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 128)
        else {
            return;
        };
        let mut response = match request {
            Ok(request) => self.dispatch(&request, value.clone()).await,
            Err(_) => Err(Failure::new("INVALID_REQUEST", "Malformed native request")),
        }
        .unwrap_or_else(|error| {
            let phase = self.active.as_ref().map(|job| job.phase());
            json!({"type": "error", "error": error, "phase": phase})
        });
        response["v"] = json!(1);
        response["request_id"] = json!(id);
        if let Some(job_id) = value["job_id"].as_str().filter(|id| id.len() <= 36) {
            response["job_id"] = json!(job_id);
        }
        let _ = self.messages.send(response).await;
    }

    fn recover(&self) -> io::Result<()> {
        for entry in fs::read_dir(&self.jobs)? {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            if let Some(id) = entry.file_name().to_str() {
                if jobs::validate_id(id).is_ok() {
                    let _ = Job::open(&self.jobs, id, &self.origin, self.messages.clone());
                }
            }
        }
        Ok(())
    }

    async fn disconnect(&self) {
        if let Some(job) = &self.active {
            job.abort(Failure::new(
                "INTERRUPTED",
                "Brave disconnected from the native host",
            ));
            let _ = tokio::time::timeout(Duration::from_secs(5), async {
                while !job.phase().terminal() {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await;
        }
    }
}

async fn serve(origin: String) -> io::Result<()> {
    let root = data_root()?;
    private_dir(&root)?;
    let jobs = root.join("jobs");
    private_dir(&jobs)?;
    let tools = load_tools(&root)?;
    let (to_host, mut requests) = mpsc::channel(16);
    let (messages, mut outbound) = mpsc::channel(64);
    let (writer_done, written) = oneshot::channel();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(io::stdin().lock());
        loop {
            match protocol::read_frame(&mut reader) {
                Ok(Some(value)) => {
                    if to_host.blocking_send(value).is_err() {
                        break;
                    }
                }
                Ok(None) => break,
                Err(_) => {
                    eprintln!("mp4walker-native: invalid or truncated protocol frame");
                    break;
                }
            }
        }
    });
    std::thread::spawn(move || {
        let mut writer = BufWriter::new(io::stdout().lock());
        while let Some(value) = outbound.blocking_recv() {
            if protocol::write_frame(&mut writer, &value).is_err() {
                break;
            }
        }
        let _ = writer_done.send(());
    });
    let mut host = Host {
        origin,
        jobs,
        tools,
        messages,
        active: None,
        ffmpeg_ready: None,
    };
    host.recover()?;
    let output_closed = host.messages.clone();
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    loop {
        tokio::select! {
            _ = output_closed.closed() => break,
            _ = terminate.recv() => break,
            request = requests.recv() => match request {
                Some(request) => host.handle(request).await,
                None => break,
            },
        }
    }
    host.disconnect().await;
    drop(host);
    drop(output_closed);
    let _ = tokio::time::timeout(Duration::from_secs(2), written).await;
    Ok(())
}

pub fn run() -> io::Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    match args.as_slice() {
        [cmd, install @ ..] if cmd == "install" => config::install(install),
        [cmd] if cmd == "uninstall" => config::uninstall(),
        [origin] => {
            let origin = extension_origin(origin)
                .ok_or_else(|| io::Error::other("Expected a Brave extension origin"))?;
            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()?
                .block_on(serve(origin))
        }
        _ => Err(io::Error::other(
            "Usage: mp4walker-native install EXTENSION_ID [FFMPEG_PATH] | uninstall",
        )),
    }
}
