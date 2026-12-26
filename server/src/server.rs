//! Process setup: configuration, listener, optional direct TLS and the cleanup task.
//!
//! Settings: `PS_BIND` (default 127.0.0.1), `PS_PORT` (default 8787), `PS_SITE_KEY`,
//! `PS_INTERNAL_HTTP=1` for plain HTTP behind a TLS proxy, `PS_TLS_CERT` and `PS_TLS_KEY`
//! (PEM files) for direct HTTPS, and `PS_WEB_DIR` for the built client. Remote fetch reads
//! its own `PS_REMOTE_FETCH*` settings; see [`crate::fetch::Settings`].

use crate::fetch::{self, RemoteFetch};
use crate::http::{App, Assets, REQUEST_TIME, handle};
use crate::relay::{Limits, Relay};
use crate::site::SiteAccess;
use crate::wire::Rooms;
use hyper::service::service_fn;
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use hyper_util::server::conn::auto;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use std::io::{self, Write};
use std::net::{SocketAddr, ToSocketAddrs};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;
use tokio::time::Sleep;
use tokio_rustls::TlsAcceptor;

/// Open connections by default. Each idle connection costs a few KiB; see `PS_MAX_CONNECTIONS`.
const MAX_CONNECTIONS: usize = 4096;
/// Connections that may be room WebSockets by default; see `PS_MAX_SOCKETS`. The rest stay
/// free for HTTP requests, such as file chunks and joins.
const MAX_SOCKETS: usize = 3072;
/// A response write that makes no progress for this long closes the connection.
const WRITE_STALL: Duration = Duration::from_secs(45);
const CLEANUP_INTERVAL: Duration = Duration::from_secs(5);
const LOG_INTERVAL: Duration = Duration::from_secs(60);
const STOP_GRACE: Duration = Duration::from_secs(8);

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

fn tls_config(cert: &str, key: &str) -> Result<Arc<rustls::ServerConfig>, String> {
    let certs = CertificateDer::pem_file_iter(cert)
        .and_then(|certs| certs.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("Cannot read PS_TLS_CERT {cert}: {e}"))?;
    let key = PrivateKeyDer::from_pem_file(key).map_err(|e| format!("Cannot read PS_TLS_KEY {key}: {e}"))?;
    // ring offers classical key exchange only. The proxy deployment terminates TLS in Nginx.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|e| format!("Invalid TLS certificate or key: {e}"))?;
    config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
    Ok(Arc::new(config))
}

pub fn main() -> Result<(), String> {
    if env("PS_KEYSTORE").is_some() {
        return Err("PS_KEYSTORE is no longer supported. Set PS_TLS_CERT and PS_TLS_KEY to PEM files.".into());
    }
    let internal_http = env("PS_INTERNAL_HTTP").as_deref() == Some("1");
    let site = SiteAccess::configured()?;
    let bind = env("PS_BIND").unwrap_or_else(|| "127.0.0.1".into());
    let port: u16 =
        env("PS_PORT").unwrap_or_else(|| "8787".into()).parse().map_err(|_| "PS_PORT must be a port number.")?;
    let address = (bind.as_str(), port)
        .to_socket_addrs()
        .ok()
        .and_then(|mut a| a.next())
        .ok_or_else(|| format!("Cannot resolve PS_BIND {bind}"))?;
    let tls = match (env("PS_TLS_CERT"), env("PS_TLS_KEY")) {
        (Some(cert), Some(key)) => Some(TlsAcceptor::from(tls_config(&cert, &key)?)),
        (None, None) => None,
        _ => return Err("Set both PS_TLS_CERT and PS_TLS_KEY for direct HTTPS.".into()),
    };
    if tls.is_none() && !address.ip().is_loopback() && !internal_http {
        return Err("Network binds require TLS or explicit PS_INTERNAL_HTTP=1 behind a TLS proxy.".into());
    }
    let web = env("PS_WEB_DIR").map(PathBuf::from);
    let assets = Assets::load(web.as_deref()).map_err(|e| format!("Cannot read PS_WEB_DIR: {e}"))?;
    let limits = Limits::from_env()?;
    let count = |name: &str, default: usize| match env(name).filter(|v| !v.is_empty()) {
        None => Ok(default),
        Some(v) => v.parse().ok().filter(|&n: &usize| n > 0).ok_or(format!("{name} must be a positive whole number.")),
    };
    let connections = Arc::new(Semaphore::new(count("PS_MAX_CONNECTIONS", MAX_CONNECTIONS)?));
    let sockets = Arc::new(Semaphore::new(count("PS_MAX_SOCKETS", MAX_SOCKETS)?));
    let fetch_settings = fetch::Settings::from_env(!site.open(), limits.demo_mode)?;
    let fetch = RemoteFetch::new(fetch_settings);
    let rooms = Arc::new(Rooms::with_fetch(Relay::new(limits), fetch));
    let site = Arc::new(match env("PS_ROOM_INVITES_ONLY").as_deref() {
        None | Some("" | "0") => site,
        Some("1") => site.with_room_invites(rooms.clone())?,
        _ => return Err("PS_ROOM_INVITES_ONLY must be 0 or 1.".into()),
    });
    let app = Arc::new(App { rooms, site, assets, connections, sockets, internal_http });

    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().map_err(|e| e.to_string())?;
    runtime.block_on(async move {
        let listener = TcpListener::bind(address).await.map_err(|e| format!("Cannot listen on {address}: {e}"))?;
        let local = listener.local_addr().map_err(|e| e.to_string())?;
        if tracing::enabled!(tracing::Level::INFO) {
            let build_info = std::env::current_exe()
                .and_then(|exe| std::fs::read_to_string(exe.with_file_name("private-square-build-info")))
                .unwrap_or_default();
            let mut fields = build_info.lines();
            let commit = fields.next().filter(|value| !value.is_empty());
            let built_at = fields.next();
            let scheme = if tls.is_some() { "https" } else { "http" };

            let _ = io::stdout().write_all(b"\n\n");
            tracing::info!("=== Private Square v{} starting ===", env!("CARGO_PKG_VERSION"));
            if commit.is_some() || built_at.is_some() {
                tracing::info!(commit, built_at, "Build details");
            }
            tracing::info!("private-square listening on {scheme}://{local}");
        }
        let reaper = app.clone();
        tokio::spawn(async move {
            let mut interval =
                tokio::time::interval_at(tokio::time::Instant::now() + CLEANUP_INTERVAL, CLEANUP_INTERVAL);
            loop {
                interval.tick().await;
                reaper.rooms.relay.cleanup();
                reaper.site.cleanup();
                let (relay, site) = (&reaper.rooms.relay, &reaper.site);
                reaper
                    .rooms
                    .fetch
                    .cleanup(|room, token, principal| relay.alive(room, token) && site.signed_in(principal));
            }
        });
        let reporting = app.clone();
        let total_sockets = reporting.sockets.available_permits();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval_at(tokio::time::Instant::now() + LOG_INTERVAL, LOG_INTERVAL);
            let mut last_usage = (0, 0, 0, 0, 0);
            loop {
                interval.tick().await;
                let relay = &reporting.rooms.relay;
                let (rooms, participants) = relay.counts();
                let sockets = total_sockets - reporting.sockets.available_permits();
                let event_bytes = relay.event_memory();
                let chunk_bytes = relay.chunk_memory();
                let usage = (rooms, participants, sockets, event_bytes, chunk_bytes);
                if usage == last_usage {
                    continue;
                }
                last_usage = usage;
                tracing::info!(rooms, participants, sockets, event_bytes, chunk_bytes, "Relay usage");
            }
        });
        if app.site.open() && (!address.ip().is_loopback() || internal_http) {
            tracing::warn!("Network relay is running with open site access (PS_SITE_KEY is empty).");
        }
        if app.rooms.fetch.enabled() {
            tracing::info!("Remote fetch is enabled for signed-in visitors on HTTPS.");
        }
        let total_connections = app.connections.available_permits();
        tokio::select! {
            () = stop_on_signal() => {}
            () = serve(listener, app.clone(), tls) => return Ok(()),
        }
        tracing::info!("Relay shutting down");
        app.rooms.relay.stop();
        let _ = tokio::time::timeout(STOP_GRACE, async {
            while app.connections.available_permits() < total_connections {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await;
        Ok(())
    })
}

async fn stop_on_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let (Ok(mut term), Ok(mut int)) = (signal(SignalKind::terminate()), signal(SignalKind::interrupt())) {
            tokio::select! {
                _ = term.recv() => {}
                _ = int.recv() => {}
            }
            return;
        }
    }
    #[cfg(not(unix))]
    if tokio::signal::ctrl_c().await.is_ok() {
        return;
    }
    std::future::pending::<()>().await;
}

async fn serve(listener: TcpListener, app: Arc<App>, tls: Option<TlsAcceptor>) {
    let mut builder = auto::Builder::new(TokioExecutor::new());
    builder.http1().timer(TokioTimer::new()).header_read_timeout(REQUEST_TIME);
    // Windows that hold a whole chunk let an upload finish without waiting for window updates.
    builder
        .http2()
        .timer(TokioTimer::new())
        .initial_stream_window_size(4 << 20)
        .initial_connection_window_size(16 << 20);
    let builder = Arc::new(builder);
    let permits = app.connections.clone();
    loop {
        let Ok(permit) = permits.clone().acquire_owned().await else { return };
        let (stream, remote) = match listener.accept().await {
            Ok(accepted) => accepted,
            Err(e) => {
                tracing::error!(error = %e, "Accept failed");
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let (app, tls, builder) = (app.clone(), tls.clone(), builder.clone());
        tokio::spawn(async move {
            let _permit = permit;
            connection(stream, remote, app, tls, &builder).await;
        });
    }
}

async fn connection(
    stream: TcpStream,
    remote: SocketAddr,
    app: Arc<App>,
    tls: Option<TlsAcceptor>,
    builder: &auto::Builder<TokioExecutor>,
) {
    let _ = stream.set_nodelay(true);
    let stream = WriteDeadline::new(stream);
    let secure = tls.is_some();
    let rooms = app.rooms.clone();
    let service = service_fn(move |request| {
        let app = app.clone();
        async move { handle(&app, request, remote.ip(), secure).await }
    });
    if let Some(acceptor) = tls {
        if let Ok(Ok(stream)) = tokio::time::timeout(REQUEST_TIME, acceptor.accept(stream)).await {
            drain_connection(stream, builder, service, &rooms).await;
        }
    } else {
        drain_connection(stream, builder, service, &rooms).await;
    }
}

async fn drain_connection<I, S>(io: I, builder: &auto::Builder<TokioExecutor>, service: S, rooms: &Rooms)
where
    I: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    S: hyper::service::Service<
            hyper::Request<hyper::body::Incoming>,
            Response = hyper::Response<crate::http::Body>,
            Error = &'static str,
        > + Send
        + 'static,
    S::Future: Send + 'static,
{
    let mut connection = std::pin::pin!(builder.serve_connection_with_upgrades(TokioIo::new(io), service));
    tokio::select! {
        _ = &mut connection => {}
        _ = rooms.relay.stopped() => {
            connection.as_mut().graceful_shutdown();
            let _ = connection.await;
        }
    }
}

/// Fails a write that stays blocked for [`WRITE_STALL`], so slow readers cannot hold
/// response buffers indefinitely.
struct WriteDeadline<T> {
    inner: T,
    stall: Option<Pin<Box<Sleep>>>,
}

impl<T> WriteDeadline<T> {
    fn new(inner: T) -> Self {
        Self { inner, stall: None }
    }

    fn watch<R>(&mut self, cx: &mut Context<'_>, poll: Poll<io::Result<R>>) -> Poll<io::Result<R>> {
        if poll.is_ready() {
            self.stall = None;
            return poll;
        }
        let stall = self.stall.get_or_insert_with(|| Box::pin(tokio::time::sleep(WRITE_STALL)));
        if stall.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Err(io::ErrorKind::TimedOut.into()));
        }
        Poll::Pending
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for WriteDeadline<T> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for WriteDeadline<T> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        let poll = Pin::new(&mut self.inner).poll_write(cx, buf);
        self.watch(cx, poll)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        let poll = Pin::new(&mut self.inner).poll_write_vectored(cx, bufs);
        self.watch(cx, poll)
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let poll = Pin::new(&mut self.inner).poll_flush(cx);
        self.watch(cx, poll)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}
