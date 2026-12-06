use super::config::random_hex;
use super::jobs::{Failure, Job, Phase, Track};
use axum::body::{Body, to_bytes};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::put;
use axum::{Json, Router};
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::service::TowerToHyperService;
use serde_json::json;
use std::io;
use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::Duration;
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::task::JoinSet;

pub const MAX_CHUNK: usize = 4 * 1024 * 1024;
const CONNECTION_LIMIT: usize = 8;
const BODY_TIMEOUT: Duration = Duration::from_secs(15);
const IDLE_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Clone)]
struct Transfer {
    job: Arc<Job>,
    id: String,
    host: String,
    origin: String,
    secret: String,
}

pub struct Endpoint {
    pub listener: TcpListener,
    pub secret: String,
    pub host: String,
}

impl Endpoint {
    pub async fn bind() -> io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let host = listener.local_addr()?.to_string();
        Ok(Self {
            listener,
            host,
            secret: random_hex::<32>()?,
        })
    }

    pub fn spawn(self, id: String, origin: String, job: Arc<Job>) {
        let transfer = Transfer {
            id,
            origin,
            host: self.host,
            secret: self.secret,
            job: job.clone(),
        };
        let handle = tokio::spawn(serve(self.listener, transfer));
        *job.listener.lock().unwrap() = Some(handle);
    }
}

async fn serve(listener: TcpListener, transfer: Transfer) {
    let shutdown = transfer.job.stop_http.subscribe();
    let mut stop_accept = shutdown.clone();
    let job = transfer.job.clone();
    let app = Router::new()
        .route(
            "/v1/jobs/{id}/tracks/{track}",
            put(upload).options(preflight),
        )
        .with_state(transfer);
    let mut connections = JoinSet::new();
    let mut ticker = tokio::time::interval(Duration::from_secs(1));
    let failure = loop {
        tokio::select! {
            biased;
            _ = stop_accept.wait_for(|stop| *stop) => break None,
            _ = ticker.tick() => {
                if job.activity.lock().unwrap().elapsed() >= IDLE_TIMEOUT && job.phase() == Phase::Receiving {
                    break Some(Failure::new("UPLOAD_IDLE", "No recording data arrived before the loopback idle timeout"));
                }
            }
            _ = connections.join_next(), if !connections.is_empty() => {}
            socket = listener.accept(), if connections.len() < CONNECTION_LIMIT => {
                let (socket, _) = match socket {
                    Ok(socket) => socket,
                    Err(error) => break Some(Failure::from(error)),
                };
                let service = TowerToHyperService::new(app.clone());
                let mut stop_connection = shutdown.clone();
                connections.spawn(async move {
                    let mut http = hyper::server::conn::http1::Builder::new();
                    http.timer(TokioTimer::new()).header_read_timeout(Duration::from_secs(10)).max_buf_size(16 * 1024);
                    let connection = http.serve_connection(TokioIo::new(socket), service);
                    tokio::pin!(connection);
                    tokio::select! {
                        _ = &mut connection => {}
                        _ = async { let _ = stop_connection.wait_for(|stop| *stop).await; } => {
                            connection.as_mut().graceful_shutdown();
                            let _ = tokio::time::timeout(BODY_TIMEOUT + Duration::from_secs(2), connection).await;
                        }
                    }
                });
            }
        }
    };
    drop(listener);
    if let Some(failure) = failure {
        job.abort(failure);
    }
    while connections.join_next().await.is_some() {}
}

fn single_header(headers: &HeaderMap, name: header::HeaderName) -> Option<&str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

fn allowed(transfer: &Transfer, headers: &HeaderMap) -> bool {
    single_header(headers, header::HOST) == Some(transfer.host.as_str())
        && (!headers.contains_key(header::ORIGIN)
            || single_header(headers, header::ORIGIN) == Some(transfer.origin.as_str()))
}

fn cors(transfer: &Transfer, headers: &HeaderMap, mut response: Response) -> Response {
    if single_header(headers, header::ORIGIN) == Some(transfer.origin.as_str()) {
        response.headers_mut().insert(
            header::ACCESS_CONTROL_ALLOW_ORIGIN,
            HeaderValue::from_str(&transfer.origin).unwrap(),
        );
        response
            .headers_mut()
            .insert(header::VARY, HeaderValue::from_static("Origin"));
    }
    response
}

fn target(transfer: &Transfer, id: &str, name: &str) -> Option<Track> {
    let track = match name {
        "input" => Track::Input,
        "video" => Track::Video,
        "audio" => Track::Audio,
        _ => return None,
    };
    (id == transfer.id && transfer.job.slots.contains_key(&track)).then_some(track)
}

async fn preflight(
    State(transfer): State<Transfer>,
    Path((id, track)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if !allowed(&transfer, &headers)
        || single_header(&headers, header::ORIGIN).is_none()
        || single_header(&headers, header::ACCESS_CONTROL_REQUEST_METHOD) != Some("PUT")
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    if target(&transfer, &id, &track).is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let mut response = cors(&transfer, &headers, StatusCode::NO_CONTENT.into_response());
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("PUT"),
    );
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Authorization, Content-Type"),
    );
    response
}

async fn upload(
    State(transfer): State<Transfer>,
    Path((id, track)): Path<(String, String)>,
    headers: HeaderMap,
    uri: Uri,
    body: Body,
) -> Response {
    if !allowed(&transfer, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let response = receive(&transfer, &id, &track, &headers, &uri, body).await;
    cors(&transfer, &headers, response)
}

async fn receive(
    transfer: &Transfer,
    id: &str,
    name: &str,
    headers: &HeaderMap,
    uri: &Uri,
    body: Body,
) -> Response {
    let Some(token) = single_header(headers, header::AUTHORIZATION)
        .and_then(|value| value.strip_prefix("Bearer "))
    else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if !bool::from(token.as_bytes().ct_eq(transfer.secret.as_bytes())) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(track) = target(transfer, id, name) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let offset = uri
        .query()
        .and_then(|query| query.strip_prefix("offset="))
        .filter(|offset| !offset.is_empty() && offset.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|offset| offset.parse::<u64>().ok());
    let Some(offset) = offset else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if single_header(headers, header::CONTENT_TYPE) != Some("application/octet-stream") {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if single_header(headers, header::CONTENT_LENGTH)
        .and_then(|length| length.parse::<u64>().ok())
        .is_some_and(|length| length > MAX_CHUNK as u64)
    {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    let Ok(permit) = transfer.job.slots[&track].clone().try_acquire_owned() else {
        return (StatusCode::CONFLICT, Json(json!({"code": "TRACK_BUSY"}))).into_response();
    };
    if transfer.job.phase() != Phase::Receiving {
        return StatusCode::CONFLICT.into_response();
    }
    let body = match tokio::time::timeout(BODY_TIMEOUT, to_bytes(body, MAX_CHUNK)).await {
        Ok(Ok(bytes)) if !bytes.is_empty() => bytes,
        Ok(Ok(_)) => return StatusCode::BAD_REQUEST.into_response(),
        Ok(Err(error)) => {
            use std::error::Error;
            if error
                .source()
                .is_some_and(|source| source.is::<http_body_util::LengthLimitError>())
            {
                return StatusCode::PAYLOAD_TOO_LARGE.into_response();
            }
            return StatusCode::BAD_REQUEST.into_response();
        }
        Err(_) => return StatusCode::REQUEST_TIMEOUT.into_response(),
    };
    let job = transfer.job.clone();
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        job.append(track, offset, &body)
    })
    .await;
    match result {
        Ok(Ok(next)) => Json(json!({"next_offset": next})).into_response(),
        Ok(Err(error)) if error.code == "OFFSET_MISMATCH" => {
            (StatusCode::CONFLICT, Json(json!({"code": error.code}))).into_response()
        }
        Ok(Err(error)) => {
            let status = if error.code == "DISK_FULL" {
                StatusCode::INSUFFICIENT_STORAGE
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            let code = error.code.clone();
            transfer.job.abort(error);
            (status, Json(json!({"code": code}))).into_response()
        }
        Err(_) => {
            transfer.job.abort(Failure::new(
                "STORAGE_ERROR",
                "Could not commit the recording data",
            ));
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}
