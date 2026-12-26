//! HTTP routing: site access, the room transports and the bundled client assets.

use crate::body::{RequestBody, header};
use crate::failure::{Error, Failure, require};
use crate::ids;
use crate::site::SiteAccess;
use crate::wire::png::PngWire;
use crate::wire::raw::RawWire;
use crate::wire::{Caller, Reply, RoomWire, Rooms, admission_json, dispatch, policy_json, retry_after, socket};
use bytes::Bytes;
use http_body::{Frame, SizeHint};
use hyper::body::Incoming;
use hyper::header::{
    ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_SECURITY_POLICY, CONTENT_TYPE, HeaderValue,
    REFERRER_POLICY, RETRY_AFTER, VARY, X_CONTENT_TYPE_OPTIONS,
};
use hyper::http::request::Parts;
use hyper::upgrade::OnUpgrade;
use hyper::{HeaderMap, Method, Request, Response, StatusCode};
use std::collections::HashMap;
use std::convert::Infallible;
use std::net::IpAddr;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::sync::Semaphore;
use tokio::time::Instant;

/// Time allowed to receive a request body.
pub const REQUEST_TIME: Duration = Duration::from_secs(40);
const CSP: &str = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; font-src 'self'; \
img-src 'self' data: blob:; connect-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const IMMUTABLE: &str = "public, max-age=31536000, immutable";
const PERMISSIONS: &str =
    "camera=(self), screen-wake-lock=(self), clipboard-read=(self), clipboard-write=(self), web-share=(self)";

pub struct App {
    pub rooms: Arc<Rooms>,
    pub site: Arc<SiteAccess>,
    pub assets: Assets,
    /// Connection permits. A WebSocket keeps one after its HTTP connection has been upgraded.
    pub connections: Arc<Semaphore>,
    /// Open room WebSockets, limited apart from connections.
    pub sockets: Arc<Semaphore>,
    /// Plain HTTP behind a TLS proxy (`PS_INTERNAL_HTTP=1`).
    pub internal_http: bool,
}

/// A complete response body. It keeps an optional transfer slot until the connection has
/// taken all of the data.
pub struct Body {
    data: Option<Bytes>,
    hold: Option<Box<dyn Send + Sync>>,
}

impl Body {
    fn new(data: Bytes, hold: Option<Box<dyn Send + Sync>>) -> Self {
        Self { data: Some(data).filter(|d| !d.is_empty()), hold }
    }
}

impl http_body::Body for Body {
    type Data = Bytes;
    type Error = Infallible;

    fn poll_frame(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        if let Some(data) = self.data.take() {
            return Poll::Ready(Some(Ok(Frame::data(data))));
        }
        self.hold = None;
        Poll::Ready(None)
    }

    fn is_end_stream(&self) -> bool {
        self.data.is_none() && self.hold.is_none()
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.data.as_ref().map_or(0, |d| d.len() as u64))
    }
}

/// The built client, loaded from `PS_WEB_DIR` at startup. A file with a `.gz` sibling, which
/// the image build writes for HTML, JavaScript and CSS, is sent gzip-compressed to browsers
/// that accept it.
#[derive(Default)]
pub struct Assets {
    files: HashMap<String, Asset>,
}

struct Asset {
    plain: Bytes,
    gzip: Option<Bytes>,
}

/// True when an `Accept-Encoding` header accepts gzip, explicitly or through `*`.
fn accepts_gzip(headers: &HeaderMap) -> bool {
    let mut gzip = None;
    let mut any = None;
    for value in headers.get_all(ACCEPT_ENCODING).iter().filter_map(|v| v.to_str().ok()) {
        for item in value.split(',') {
            let mut parts = item.split(';');
            let coding = parts.next().unwrap_or("").trim().to_ascii_lowercase();
            let q = parts
                .filter_map(|p| p.trim().strip_prefix("q=").or_else(|| p.trim().strip_prefix("Q=")))
                .find_map(|q| q.trim().parse::<f32>().ok())
                .unwrap_or(1.0);
            match coding.as_str() {
                "gzip" | "x-gzip" => gzip = Some(q > 0.0),
                "*" => any = Some(q > 0.0),
                _ => {}
            }
        }
    }
    gzip.or(any).unwrap_or(false)
}

impl Assets {
    /// Reads the web client from `dir`. A page whose scripts, styles or fonts cannot be
    /// served is an error, so the relay does not start with a client that cannot load.
    pub fn load(dir: Option<&Path>) -> std::io::Result<Self> {
        let mut files = HashMap::new();
        let Some(dir) = dir else { return Ok(Self { files }) };
        let read = |path: &Path| -> std::io::Result<Asset> {
            let mut compressed = path.as_os_str().to_owned();
            compressed.push(".gz");
            let gzip = match std::fs::read(&compressed) {
                Ok(bytes) => Some(Bytes::from(bytes)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(e) => return Err(e),
            };
            Ok(Asset { plain: Bytes::from(std::fs::read(path)?), gzip })
        };
        let index = read(&dir.join("index.html"))?;
        let entries = match std::fs::read_dir(dir.join("assets")) {
            Ok(entries) => Some(entries),
            // A page without assets needs no directory for them.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e),
        };
        for entry in entries.into_iter().flatten() {
            let entry = entry?;
            if entry.file_type()?.is_file()
                && let Some(name) = entry.file_name().to_str()
                && !name.ends_with(".gz")
            {
                files.insert(format!("/assets/{name}"), read(&entry.path())?);
            }
        }
        // Every asset that the page names must be one this relay serves.
        let page = String::from_utf8_lossy(&index.plain);
        for (at, _) in page.match_indices("/assets/") {
            let quote = page[..at].chars().next_back().filter(|c| matches!(c, '"' | '\''));
            let Some(quote) = quote else { continue };
            let path = page[at..].split(quote).next().unwrap_or("");
            if !files.contains_key(path) || !Self::allowed(path) {
                let missing = format!("index.html refers to {path}, which is missing or not a servable asset");
                return Err(std::io::Error::new(std::io::ErrorKind::NotFound, missing));
            }
        }
        files.insert("/index.html".to_owned(), index);
        match read(&dir.join("robots.txt")) {
            Ok(robots) => {
                files.insert("/robots.txt".to_owned(), robots);
            }
            // Older client builds do not include this file.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
        Ok(Self { files })
    }

    fn allowed(path: &str) -> bool {
        if matches!(path, "/index.html" | "/robots.txt") {
            return true;
        }
        let Some(name) = path.strip_prefix("/assets/") else { return false };
        let charset = name.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'));
        charset
            && ["js", "css", "woff2", "woff", "jpg"].iter().any(|ext| {
                name.len() > ext.len() + 1 && name.ends_with(ext) && name.as_bytes()[name.len() - ext.len() - 1] == b'.'
            })
    }

    fn serve(&self, request: &Parts, https: bool, extra: &mut HeaderMap) -> Result<Reply, Failure> {
        require(request.method == Method::GET, 405, "Unsupported method.")?;
        let path = request.uri.path();
        let path = if path == "/" { "/index.html" } else { path };
        require(Self::allowed(path), 404, "Not found.")?;
        let asset = self.files.get(path).ok_or(Failure::new(404, "Not found."))?;
        let content_type = match path.rsplit_once('.').map_or("", |(_, ext)| ext) {
            "html" => "text/html; charset=utf-8",
            "txt" => "text/plain; charset=utf-8",
            "js" => "text/javascript",
            "css" => "text/css",
            "woff" => "font/woff",
            "jpg" => "image/jpeg",
            _ => "font/woff2",
        };
        let canonical = "rel=\"canonical\" href=\"/\"";
        let page_url = "property=\"og:url\" content=\"/\"";
        let image_url = "property=\"og:image\" content=\"/";
        if path == "/index.html"
            && let Some(origin) = preview_origin(request, https)
            && let Ok(page) = str::from_utf8(&asset.plain)
            && (page.contains(canonical) || page.contains(page_url))
        {
            let page = page
                .replace(canonical, &format!("rel=\"canonical\" href=\"{origin}/\""))
                .replace(page_url, &format!("property=\"og:url\" content=\"{origin}/\""))
                .replace(image_url, &format!("property=\"og:image\" content=\"{origin}/"));
            return Ok(Reply::new(200, content_type, Bytes::from(page)));
        }
        // Files under /assets/ have a content hash in their name and never change. index.html,
        // which names the current ones, stays uncached so a new version shows on the next visit.
        if path.starts_with("/assets/") {
            extra.insert(CACHE_CONTROL, HeaderValue::from_static(IMMUTABLE));
        }
        let Some(gzip) = &asset.gzip else { return Ok(Reply::new(200, content_type, asset.plain.clone())) };
        extra.insert(VARY, HeaderValue::from_static("Accept-Encoding"));
        if !accepts_gzip(&request.headers) {
            return Ok(Reply::new(200, content_type, asset.plain.clone()));
        }
        extra.insert(CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        Ok(Reply::new(200, content_type, gzip.clone()))
    }
}

fn preview_origin(request: &Parts, https: bool) -> Option<String> {
    let host = request.uri.authority().map(|value| value.as_str()).or_else(|| header(&request.headers, "Host"))?;
    // Only put hostname characters in the HTML. Keep port numbers and bracketed IPv6 addresses.
    if host.is_empty()
        || !host.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'.' | b':' | b'[' | b']'))
    {
        return None;
    }
    let scheme = if https { "https" } else { "http" };
    Some(format!("{scheme}://{host}"))
}

fn credential<'a>(headers: &'a HeaderMap, scheme: &str) -> Result<&'a str, Failure> {
    header(headers, "Authorization")
        .and_then(|auth| auth.strip_prefix(scheme)?.strip_prefix(' '))
        .ok_or(Failure::new(401, "Credential required."))
}

fn response(reply: Reply) -> Response<Body> {
    let mut response = Response::new(Body::new(reply.body, reply.hold));
    *response.status_mut() = StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    if let Some(content_type) = reply.content_type {
        response.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
    }
    if let Some(seconds) = reply.retry_after.or_else(|| retry_after(reply.status)) {
        response.headers_mut().insert(RETRY_AFTER, HeaderValue::from(seconds));
    }
    response
}

/// Handles one request. `Err` closes the connection without a response. `tls` is true for
/// a connection the relay terminates TLS for itself.
pub async fn handle(
    app: &App,
    request: Request<Incoming>,
    remote: IpAddr,
    tls: bool,
) -> Result<Response<Body>, &'static str> {
    let start = Instant::now();
    let deadline = start + REQUEST_TIME;
    let (mut parts, body) = request.into_parts();
    let mut body = RequestBody::new(body, deadline);
    let mut extra = HeaderMap::new();
    let path = parts.uri.path().to_owned();
    let versioned = parts.headers.contains_key("X-Room-Protocol");
    // The proxy overwrites this header on the relay's private HTTP listener.
    let https = tls || (app.internal_http && header(&parts.headers, "X-Private-Square-HTTPS") == Some("1"));
    let remote_fetch = app.rooms.fetch.enabled() && !app.site.open() && https;
    let outcome = if app.rooms.relay.stopping() {
        Err(crate::relay::SHUTTING_DOWN.into())
    } else if path == "/api/health" {
        require(parts.method == Method::GET, 405, "Unsupported method.")
            .map(|_| Reply::json("{\"status\":\"ok\"}".to_owned()))
            .map_err(Error::from)
    } else if path.starts_with("/api/access/") {
        let read = |limit: usize| async move { Ok(body.read_up_to(limit, 256).await?.freeze()) };
        let leaving = (path == "/api/access/logout").then(|| app.site.presented(&parts.headers)).flatten();
        let outcome = app.site.handle(&parts.method, &path, &parts.headers, remote, read, &mut extra).await;
        let remote_fetch = remote_fetch && extra.contains_key("X-Private-Square-Invites");
        if path == "/api/access/session" && outcome.is_ok() && remote_fetch {
            extra.insert("x-private-square-remote-fetch", HeaderValue::from_static("1"));
        }
        // The tabs of a signed-out browser can no longer leave their rooms: end their
        // memberships here, so the people in those rooms see them go at once.
        if let (Some(principal), Ok(_)) = (&leaving, &outcome) {
            app.rooms.relay.sign_out(principal);
        }
        outcome.map(|reply| {
            if path == "/api/access/session" {
                Reply::json(format!(
                    "{{\"open\":{},\"policy\":{}}}",
                    app.site.open(),
                    policy_json(app.rooms.relay.limits(), remote_fetch)
                ))
            } else {
                reply
            }
        })
    } else if path.starts_with("/api/") {
        match app.site.principal(&parts.headers, remote, &mut extra) {
            Ok(principal) => {
                let remote_fetch = remote_fetch && app.site.key_session(&principal);
                let caller = Caller { principal, remote_fetch };
                match socket_room(&parts.method, &path) {
                    Some(rid) => {
                        let upgrade = parts.extensions.remove::<OnUpgrade>();
                        let site = (app.site.clone(), caller);
                        socket::accept(
                            app.rooms.clone(),
                            site,
                            &app.connections,
                            &app.sockets,
                            &parts.headers,
                            upgrade,
                            rid,
                            &mut extra,
                        )
                        .map_err(Error::from)
                    }
                    None => api(app, &parts.method, parts.headers, body, &path, &caller).await,
                }
            }
            Err(failure) => Err(failure.into()),
        }
    } else {
        if matches!(path.as_str(), "/" | "/index.html") && !app.site.open() {
            extra.insert("x-robots-tag", HeaderValue::from_static("noindex"));
        }
        app.assets.serve(&parts, https, &mut extra).map_err(Error::from)
    };
    let reply = match outcome {
        Ok(reply) => reply,
        Err(Error::Fail(failure)) => Reply::failure_for(failure, versioned),
        Err(Error::Abort(reason)) => {
            tracing::debug!(method = %parts.method, reason, "Relay request aborted");
            return Err(reason);
        }
    };
    let mut response = response(reply);
    let headers = response.headers_mut();
    if !extra.contains_key(CACHE_CONTROL) {
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    headers.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP));
    headers.insert("cross-origin-opener-policy", HeaderValue::from_static("same-origin"));
    headers.insert("cross-origin-resource-policy", HeaderValue::from_static("same-origin"));
    headers.insert("permissions-policy", HeaderValue::from_static(PERMISSIONS));
    for (name, value) in extra.iter() {
        // A wait that the handler states replaces the one its status implies.
        if name == RETRY_AFTER {
            headers.insert(name, value.clone());
        } else {
            headers.append(name, value.clone());
        }
    }
    let status = response.status().as_u16();
    if response.status().is_server_error() {
        tracing::error!(method = %parts.method, status, "Relay returned a server error");
    }
    tracing::debug!(method = %parts.method, status, elapsed_ms = start.elapsed().as_millis() as u64, "Relay response");
    Ok(response)
}

/// The room of a WebSocket request: `GET /api/rooms/{id}/socket`.
fn socket_room<'a>(method: &Method, path: &'a str) -> Option<&'a str> {
    let rid = path.strip_prefix("/api/rooms/")?.strip_suffix("/socket")?;
    (method == Method::GET && !rid.contains('/')).then_some(rid)
}

async fn api(
    app: &App,
    method: &Method,
    headers: HeaderMap,
    body: RequestBody,
    path: &str,
    caller: &Caller,
) -> Result<Reply, Error> {
    if path == "/api/room.png" {
        let token = credential(&headers, "Bearer")?.to_owned();
        let session = app.rooms.relay.png_session(&token)?;
        let wire = PngWire::new(method.as_str(), headers, body, session, &token)?;
        return run(app, wire, PngWire::encode, caller).await;
    }
    let p: Vec<&str> = path.splitn(5, '/').collect();
    require(p.len() == 5 && p[2] == "rooms" && ids::valid(p[3], 16), 404, "Unknown room route.")?;
    let (rid, endpoint) = (p[3], p[4]);
    if method == Method::POST && matches!(endpoint, "create" | "join" | "open") {
        const PROTOCOL: u8 = 2;
        if header(&headers, "X-Room-Protocol") != Some("2") {
            return Err(crate::relay::UPGRADE.into());
        }
        let transport = header(&headers, "X-Room-Transport").unwrap_or("raw");
        let proof = credential(&headers, "Room")?;
        let key = header(&headers, "X-Room-Public-Key");
        let peer = header(&headers, "X-Room-Peer");
        let theme = header(&headers, "X-Room-Theme");
        let relay = &app.rooms.relay;
        let mut joined = if let Some(grant) = app.site.guest_room(&caller.principal)? {
            // Reconnect uses /open. It must never create a room for a guest.
            require(endpoint != "create", 403, "Only site key holders can start rooms.")?;
            relay.join_invited(rid, proof, &caller.principal, transport, key, peer, &grant)
        } else if endpoint == "open" {
            relay.open_as(rid, proof, &caller.principal, transport, key, peer, theme)
        } else {
            relay.enter_as(rid, proof, endpoint == "create", &caller.principal, transport, key, peer, theme)
        }?;
        let features = crate::relay::Features::declared(header(&headers, "X-Room-Capabilities").unwrap_or(""));
        relay.negotiate(rid, &joined.token, PROTOCOL, features)?;
        if features.text_replay {
            relay.resume_text(rid, &mut joined, header(&headers, "X-Room-Resume"))?;
        }
        let mut json = admission_json(&joined, relay.limits(), caller.remote_fetch);
        json.pop();
        json.push_str(&format!(",\"protocol\":{PROTOCOL},\"textLimit\":{},\"sendRetryMs\":{},\"fileAudience\":{},\"receipts\":{},\"profiles\":{}}}",
            crate::relay::TEXT_LIMIT, crate::relay::SEND_RETRY_MS, features.audience, features.receipts, features.profiles));
        return Ok(Reply::json(json));
    }
    let token = credential(&headers, "Bearer")?.to_owned();
    app.rooms.relay.authenticate(rid, &token)?;
    let wire = RawWire::new(rid, &token, method.as_str(), endpoint, headers, body);
    run(app, wire, RawWire::encode, caller).await
}

/// Dispatches a room command and encodes its reply or failure in the wire's format.
async fn run<W: RoomWire>(
    app: &App,
    mut wire: W,
    encode: fn(&W, Reply) -> Reply,
    caller: &Caller,
) -> Result<Reply, Error> {
    if app.site.room_invites_only() {
        app.rooms.relay.check_principal(wire.room(), wire.token(), &caller.principal)?;
    }
    let versioned = app.rooms.relay.versioned(wire.room(), wire.token());
    let reply = match dispatch(&app.rooms, &mut wire, caller).await {
        Ok(reply) => reply,
        Err(Error::Fail(failure)) => Reply::failure_for(failure, versioned),
        Err(abort) => return Err(abort),
    };
    Ok(encode(&wire, reply))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encoding(value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT_ENCODING, HeaderValue::from_str(value).unwrap());
        headers
    }

    fn request(path: &str, headers: HeaderMap) -> Parts {
        let mut request = Request::builder().uri(path).body(()).unwrap();
        *request.headers_mut() = headers;
        request.into_parts().0
    }

    #[test]
    fn gzip_follows_accept_encoding() {
        assert!(accepts_gzip(&encoding("gzip, deflate, br, zstd")));
        assert!(accepts_gzip(&encoding("br;q=1.0, GZIP;q=0.5")));
        assert!(accepts_gzip(&encoding("*")));
        assert!(!accepts_gzip(&HeaderMap::new()));
        assert!(!accepts_gzip(&encoding("identity")));
        assert!(!accepts_gzip(&encoding("br, gzip;q=0")));
        assert!(!accepts_gzip(&encoding("gzip;q=0, *")));
    }

    #[test]
    fn a_page_whose_assets_are_missing_does_not_load() {
        let dir = std::env::temp_dir().join(format!("ps-assets-{}", ids::session()));
        std::fs::create_dir_all(&dir).unwrap();
        let page = "<script type=\"module\" src=\"/assets/app.js\"></script><link href='/assets/app.css'>";
        std::fs::write(dir.join("index.html"), page).unwrap();
        // No assets directory, then one without the files the page names.
        let missing = Assets::load(Some(&dir)).err().unwrap();
        assert!(missing.to_string().contains("/assets/app.js"), "{missing}");
        std::fs::create_dir_all(dir.join("assets")).unwrap();
        std::fs::write(dir.join("assets/app.js"), "js").unwrap();
        let missing = Assets::load(Some(&dir)).err().unwrap();
        assert!(missing.to_string().contains("/assets/app.css"), "{missing}");
        std::fs::write(dir.join("assets/app.css"), "css").unwrap();
        assert!(Assets::load(Some(&dir)).is_ok());
        // An assets path that is not a directory is an error, not an empty site.
        std::fs::remove_dir_all(dir.join("assets")).unwrap();
        std::fs::write(dir.join("assets"), "").unwrap();
        std::fs::write(dir.join("index.html"), "<!doctype html>").unwrap();
        assert!(Assets::load(Some(&dir)).is_err());
        std::fs::remove_file(dir.join("assets")).unwrap();
        assert!(Assets::load(Some(&dir)).is_ok());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn assets_with_a_gz_sibling_are_sent_compressed() {
        let dir = std::env::temp_dir().join(format!("ps-assets-{}", ids::session()));
        std::fs::create_dir_all(dir.join("assets")).unwrap();
        std::fs::write(dir.join("index.html"), "<!doctype html>").unwrap();
        std::fs::write(dir.join("index.html.gz"), "html-gz").unwrap();
        std::fs::write(dir.join("assets/app.js"), "js").unwrap();
        std::fs::write(dir.join("assets/app.js.gz"), "js-gz").unwrap();
        std::fs::write(dir.join("assets/font.woff2"), "font").unwrap();
        let assets = Assets::load(Some(&dir)).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();

        let get = |path: &str, accept: &str| {
            let mut extra = HeaderMap::new();
            let request = request(path, encoding(accept));
            let reply = assets.serve(&request, false, &mut extra).map_err(|f| f.status).unwrap();
            (reply.body, extra.get(CONTENT_ENCODING).cloned(), extra.get(VARY).cloned())
        };
        let cache = |path: &str| {
            let mut extra = HeaderMap::new();
            assets.serve(&request(path, HeaderMap::new()), false, &mut extra).map_err(|f| f.status).unwrap();
            extra.get(CACHE_CONTROL).cloned()
        };
        // Hashed files are cached for good; index.html gets the default no-store.
        assert_eq!(cache("/assets/app.js"), Some(HeaderValue::from_static(IMMUTABLE)));
        assert_eq!(cache("/assets/font.woff2"), Some(HeaderValue::from_static(IMMUTABLE)));
        assert_eq!(cache("/"), None);
        let vary = Some(HeaderValue::from_static("Accept-Encoding"));
        let gzip = Some(HeaderValue::from_static("gzip"));
        assert_eq!(get("/", "gzip"), (Bytes::from("html-gz"), gzip.clone(), vary.clone()));
        assert_eq!(get("/assets/app.js", "gzip, br"), (Bytes::from("js-gz"), gzip, vary.clone()));
        assert_eq!(get("/assets/app.js", "identity"), (Bytes::from("js"), None, vary));
        assert_eq!(get("/assets/font.woff2", "gzip"), (Bytes::from("font"), None, None));
        // The compressed copies are not files of their own.
        assert_eq!(
            assets
                .serve(&request("/assets/app.js.gz", HeaderMap::new()), false, &mut HeaderMap::new())
                .err()
                .map(|f| f.status),
            Some(404)
        );
    }
}
