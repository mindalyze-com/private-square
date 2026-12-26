//! Remote fetch: a participant asks the relay to download one HTTPS file for its own tab.
//!
//! The browser sends the address and a fresh 256-bit transfer key in a start command. The
//! relay checks the destination, sends one streaming GET and seals the file with that key
//! in records of up to 1 MiB, in the browser's chunk format. Only the membership that
//! started the transfer can read or cancel it, in order, one record at a time. A final end
//! record, sealed with a different authenticated type, carries the byte count, the number
//! of data records and the SHA-256. Nothing reaches the room: no event, offer or member.
//!
//! The relay contacts public addresses only, unless the operator allows more networks. It
//! connects to an address it has checked, verifies the hostname's certificate, and does
//! the same for every redirect. URLs, keys and file contents never appear in logs or in
//! error text. Every transfer is bounded in size, time and buffered data, and so is the
//! number of transfers per site session and in total.

use crate::failure::{Failure, Result, require};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use bytes::Bytes;
use http_body_util::{BodyExt, Empty};
use hyper::body::Incoming;
use hyper::header::{ACCEPT, ACCEPT_ENCODING, CONTENT_DISPOSITION, CONTENT_LENGTH, HOST, LOCATION, USER_AGENT};
use hyper::{HeaderMap, Request, Response, Uri};
use hyper_util::rt::TokioIo;
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use ring::digest;
use rustls::RootCertStore;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName};
use std::collections::{HashMap, VecDeque};
use std::fmt::Write;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::sync::watch;
use tokio::task::AbortHandle;
use tokio::time::Instant;
use tokio_rustls::TlsConnector;

/// File data in one record, at most.
pub const RECORD: usize = 1024 * 1024;
/// A record is a type byte, a 12-byte nonce, the sealed data and a 16-byte GCM tag.
pub const RECORD_OVERHEAD: usize = 1 + 12 + 16;
/// The type byte of a data record. Its data is authenticated with the record index.
pub const DATA: u8 = 0;
/// The type byte of the end record. It is authenticated with [`END_AAD`] and the index.
pub const END: u8 = 1;
/// Precedes the record index in the end record's associated data.
pub const END_AAD: &[u8] = b"private-square remote-fetch end";
/// The largest start command: the key and the address.
pub const START_LIMIT: usize = 8 * 1024;
const MAX_URL: usize = 4096;
const MAX_REDIRECTS: usize = 5;
/// Name resolution, TCP connection and TLS handshake of one address.
const CONNECT_TIME: Duration = Duration::from_secs(10);
/// All requests until the website answers with the file, redirects included.
const OPEN_TIME: Duration = Duration::from_secs(30);
/// The website may send nothing for this long while the download runs.
const SOURCE_IDLE: Duration = Duration::from_secs(30);
/// A transfer that its browser does not read from for this long is dropped.
const CLIENT_IDLE: Duration = Duration::from_secs(60);
/// A read waits this long for the next record before the browser asks again.
const READ_WAIT: Duration = Duration::from_secs(20);
/// Data that arrives slowly is sealed into a shorter record after this long.
const FLUSH_AFTER: Duration = Duration::from_secs(1);
/// Records sealed ahead of the browser's reads.
const READ_AHEAD: usize = 2;
const USER_AGENT_VALUE: &str = "private-square";

const NOT_ENABLED: Failure = Failure::new(403, "Remote fetch is not available on this server.");
const INVALID_START: Failure = Failure::new(400, "Invalid remote fetch request.");
const INVALID_URL: Failure = Failure::new(400, "Enter one https:// address.");
const NOT_HTTPS: Failure = Failure::new(400, "Only https:// addresses can be fetched.");
const USERINFO: Failure = Failure::new(400, "Addresses with a username or password cannot be fetched.");
const BLOCKED: Failure = Failure::new(403, "This address is not allowed.");
const REDIRECT_BLOCKED: Failure = Failure::new(403, "The website redirected to an address that is not allowed.");
const UNKNOWN: Failure = Failure::new(404, "Unknown remote download.");
const CANCELED: Failure = Failure::new(404, "The remote download was canceled.");
const TOO_LARGE: Failure = Failure::new(413, "The file is larger than this server allows.");
const BUSY: Failure = Failure::new(429, "Too many remote downloads are running. Try again later.");
const OWN_LIMIT: Failure = Failure::new(429, "You have too many remote downloads running.");
const SLOW_OPEN: Failure = Failure::new(504, "The website did not answer in time.");
const SLOW_DATA: Failure = Failure::new(504, "The website stopped sending data.");
const TOO_LONG: Failure = Failure::new(504, "The download took too long.");
const EARLY_END: Failure = Failure::new(502, "The website ended the download early.");

/// An IP network such as `192.168.0.0/16`, for addresses the operator allows besides
/// public ones.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Network {
    address: IpAddr,
    prefix: u8,
}

impl Network {
    /// Reads `address/prefix`, or one address.
    pub fn parse(text: &str) -> Option<Self> {
        let (address, prefix) = match text.split_once('/') {
            Some((address, prefix)) => (address.parse::<IpAddr>().ok()?, Some(prefix.parse::<u8>().ok()?)),
            None => (text.parse::<IpAddr>().ok()?, None),
        };
        let address = canonical(address);
        let max = if address.is_ipv4() { 32 } else { 128 };
        let prefix = prefix.unwrap_or(max);
        (prefix <= max).then_some(Self { address, prefix })
    }

    pub fn contains(&self, ip: IpAddr) -> bool {
        match (self.address, canonical(ip)) {
            (IpAddr::V4(net), IpAddr::V4(ip)) => {
                let mask = u32::MAX.checked_shl(32 - self.prefix as u32).unwrap_or(0);
                u32::from(net) & mask == u32::from(ip) & mask
            }
            (IpAddr::V6(net), IpAddr::V6(ip)) => {
                let mask = u128::MAX.checked_shl(128 - self.prefix as u32).unwrap_or(0);
                u128::from(net) & mask == u128::from(ip) & mask
            }
            _ => false,
        }
    }
}

/// An IPv4 address written as an IPv4-mapped IPv6 address counts as IPv4.
fn canonical(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ip, IpAddr::V4),
        v4 => v4,
    }
}

/// True for globally routable unicast addresses: not private, loopback, link-local, shared,
/// multicast, documentation, benchmarking, reserved, or a transition prefix that embeds
/// another address.
pub fn public(ip: IpAddr) -> bool {
    match canonical(ip) {
        IpAddr::V4(v4) => {
            let [a, b, c, _] = v4.octets();
            !(a == 0
                || a == 10
                || a == 127
                || a >= 224
                || (a == 100 && (64..128).contains(&b))
                || (a == 169 && b == 254)
                || (a == 172 && (16..32).contains(&b))
                || (a == 192 && b == 168)
                || (a == 192 && b == 0 && (c == 0 || c == 2))
                || (a == 192 && b == 88 && c == 99)
                || (a == 198 && (b == 18 || b == 19))
                || (a == 198 && b == 51 && c == 100)
                || (a == 203 && b == 0 && c == 113))
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            // Global unicast is 2000::/3. Within it, 2001::/23 holds Teredo and other special
            // ranges, 2001:db8::/32 and 3fff::/20 are documentation, and 2002::/16 is 6to4.
            (s[0] & 0xe000) == 0x2000
                && !(s[0] == 0x2001 && s[1] < 0x0200)
                && !(s[0] == 0x2001 && s[1] == 0x0db8)
                && s[0] != 0x2002
                && !(s[0] == 0x3fff && s[1] < 0x1000)
        }
    }
}

/// Operator settings for remote fetch.
#[derive(Clone)]
pub struct Settings {
    pub enabled: bool,
    /// The largest file, in bytes.
    pub max_size: u64,
    /// Transfers running at once on this relay.
    pub max_transfers: usize,
    /// Transfers running at once for one site session.
    pub per_user: usize,
    /// The longest a transfer may take from its start, reads included.
    pub max_duration: Duration,
    /// Networks allowed besides public addresses.
    pub allowed: Vec<Network>,
    /// Certificate authorities trusted for websites.
    pub roots: Arc<RootCertStore>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: false,
            max_size: 4 << 30,
            max_transfers: 8,
            per_user: 2,
            max_duration: Duration::from_secs(60 * 60),
            allowed: Vec::new(),
            roots: Arc::new(RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() }),
        }
    }
}

impl Settings {
    /// Reads `PS_REMOTE_FETCH`, `PS_REMOTE_FETCH_MAX_SIZE` (bytes), `PS_REMOTE_FETCH_TRANSFERS`,
    /// `PS_REMOTE_FETCH_PER_USER`, `PS_REMOTE_FETCH_MINUTES`, `PS_REMOTE_FETCH_ALLOW_NETWORKS`
    /// and `PS_REMOTE_FETCH_CA`. The demo preset supplies an off default.
    pub fn from_env(has_site_key: bool, demo_mode: bool) -> std::result::Result<Self, String> {
        Self::from_lookup(has_site_key, demo_mode, |name| std::env::var(name).ok())
    }

    pub fn from_lookup(
        has_site_key: bool,
        demo_mode: bool,
        get: impl Fn(&str) -> Option<String>,
    ) -> std::result::Result<Self, String> {
        let value = |name: &str| get(name).filter(|v| !v.is_empty());
        let number = |name: &str, default: u64| -> std::result::Result<u64, String> {
            match value(name) {
                None => Ok(default),
                Some(v) => v.parse().ok().filter(|&n| n > 0).ok_or(format!("{name} must be a positive whole number.")),
            }
        };
        let d = Self::default();
        let enabled = match value("PS_REMOTE_FETCH").as_deref() {
            None => has_site_key && !demo_mode,
            Some("0") => false,
            Some("1") if has_site_key => true,
            Some("1") => return Err("PS_REMOTE_FETCH=1 requires a site key: set PS_SITE_KEY.".into()),
            Some(_) => return Err("PS_REMOTE_FETCH must be 0 or 1.".into()),
        };
        let mut allowed = Vec::new();
        for item in value("PS_REMOTE_FETCH_ALLOW_NETWORKS").unwrap_or_default().split([' ', ',', '\n', '\t']) {
            if !item.is_empty() {
                allowed
                    .push(Network::parse(item).ok_or(
                        "PS_REMOTE_FETCH_ALLOW_NETWORKS must contain IP addresses or CIDR ranges.".to_owned(),
                    )?);
            }
        }
        let mut roots = (*d.roots).clone();
        if let Some(path) = value("PS_REMOTE_FETCH_CA") {
            let certs = CertificateDer::pem_file_iter(&path)
                .and_then(|certs| certs.collect::<std::result::Result<Vec<_>, _>>())
                .map_err(|e| format!("Cannot read PS_REMOTE_FETCH_CA {path}: {e}"))?;
            require_some(!certs.is_empty(), format!("PS_REMOTE_FETCH_CA {path} holds no certificate."))?;
            for cert in certs {
                roots.add(cert).map_err(|e| format!("Invalid certificate in PS_REMOTE_FETCH_CA: {e}"))?;
            }
        }
        let count = |name: &str, default: usize| number(name, default as u64).map(|n| n as usize);
        Ok(Self {
            enabled,
            max_size: number("PS_REMOTE_FETCH_MAX_SIZE", d.max_size)?,
            max_transfers: count("PS_REMOTE_FETCH_TRANSFERS", d.max_transfers)?,
            per_user: count("PS_REMOTE_FETCH_PER_USER", d.per_user)?,
            max_duration: Duration::from_secs(
                number("PS_REMOTE_FETCH_MINUTES", d.max_duration.as_secs() / 60)?
                    .checked_mul(60)
                    .ok_or("PS_REMOTE_FETCH_MINUTES is too large.")?,
            ),
            allowed,
            roots: Arc::new(roots),
        })
    }

    pub fn allows(&self, ip: IpAddr) -> bool {
        public(ip) || self.allowed.iter().any(|n| n.contains(ip))
    }
}

fn require_some(ok: bool, message: String) -> std::result::Result<(), String> {
    if ok { Ok(()) } else { Err(message) }
}

/// What the start command answers once the website has sent the file's headers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Head {
    /// A suggested filename without path separators or control characters.
    pub name: String,
    /// The length the website announced, if any. The end record has the length received.
    pub size: Option<u64>,
}

/// The start reply. The name is escaped; everything else is a number.
pub fn head_json(head: &Head) -> String {
    let mut json = String::from("{\"name\":");
    json_string(&mut json, &head.name);
    match head.size {
        Some(size) => {
            let _ = write!(json, ",\"size\":{size}}}");
        }
        None => json.push_str(",\"size\":null}"),
    }
    json
}

fn json_string(out: &mut String, value: &str) {
    out.push('"');
    for c in value.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 || c == '\u{2028}' || c == '\u{2029}' => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// A checked https:// address.
#[derive(Clone, Debug)]
struct Target {
    uri: Uri,
    /// The hostname or IP address, without brackets.
    host: String,
    port: u16,
}

impl Target {
    fn parse(text: &str) -> Result<Self> {
        require(!text.is_empty() && text.len() <= MAX_URL, INVALID_URL.status, INVALID_URL.message)?;
        let uri: Uri = text.parse().map_err(|_| INVALID_URL)?;
        require(
            uri.scheme_str().is_some_and(|s| s.eq_ignore_ascii_case("https")),
            NOT_HTTPS.status,
            NOT_HTTPS.message,
        )?;
        let authority = uri.authority().ok_or(INVALID_URL)?;
        require(!authority.as_str().contains('@'), USERINFO.status, USERINFO.message)?;
        let host = authority.host().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
        require(!host.is_empty(), INVALID_URL.status, INVALID_URL.message)?;
        let port = authority.port_u16().unwrap_or(443);
        require(port != 0, INVALID_URL.status, INVALID_URL.message)?;
        if host.parse::<IpAddr>().is_err() {
            ServerName::try_from(host.clone()).map_err(|_| INVALID_URL)?;
        }
        Ok(Self { uri, host, port })
    }

    /// The Host header: the authority as written, which holds no user information.
    fn authority(&self) -> &str {
        self.uri.authority().map_or("", |a| a.as_str())
    }

    fn path(&self) -> &str {
        self.uri.path_and_query().map_or("/", |p| p.as_str())
    }

    /// The address a redirect points to, resolved against this one as RFC 3986 section 5.2
    /// describes. The fragment is dropped. The caller checks the result like a first address.
    fn resolve(&self, location: &str) -> Option<String> {
        let location = location.split('#').next().unwrap_or("").trim();
        if location.is_empty() || location.bytes().any(|b| b.is_ascii_control() || b == b' ') {
            return None;
        }
        if has_scheme(location) {
            return Some(location.to_owned());
        }
        if let Some(rest) = location.strip_prefix("//") {
            return Some(format!("https://{rest}"));
        }
        // An address inside the query, such as `/get?next=https://…`, is part of the query.
        let (reference, query) = match location.split_once('?') {
            Some((reference, query)) => (reference, Some(query)),
            None => (location, None),
        };
        let path = if reference.is_empty() {
            self.uri.path().to_owned()
        } else if reference.starts_with('/') {
            remove_dot_segments(reference)
        } else {
            let path = self.uri.path();
            let directory = &path[..path.rfind('/').map_or(0, |i| i + 1)];
            remove_dot_segments(&format!("/{}{reference}", directory.trim_start_matches('/')))
        };
        let base = format!("https://{}", self.authority());
        Some(match query {
            Some(query) => format!("{base}{path}?{query}"),
            None => format!("{base}{path}"),
        })
    }
}

/// True for a reference that starts with a scheme, such as `https:`, and so is absolute.
fn has_scheme(reference: &str) -> bool {
    let name =
        reference.split(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))).next().unwrap_or("");
    name.starts_with(|c: char| c.is_ascii_alphabetic()) && reference[name.len()..].starts_with(':')
}

/// Removes the `.` and `..` segments of a path that starts with `/`.
fn remove_dot_segments(path: &str) -> String {
    let mut kept: Vec<&str> = Vec::new();
    let mut segments = path.split('/').skip(1).peekable();
    while let Some(segment) = segments.next() {
        let last = segments.peek().is_none();
        match segment {
            "." | ".." => {
                if segment == ".." {
                    kept.pop();
                }
                // A path that ends in a dot segment names a directory.
                if last {
                    kept.push("");
                }
            }
            segment => kept.push(segment),
        }
    }
    format!("/{}", kept.join("/"))
}

/// Aborts a spawned task when dropped, such as the connection behind a response.
struct AbortOnDrop(AbortHandle);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

struct Shared {
    settings: Settings,
    tls: TlsConnector,
}

impl Shared {
    /// Resolves the target, checks every address and opens a TLS connection to one of them.
    async fn connect(&self, target: &Target) -> Result<tokio_rustls::client::TlsStream<TcpStream>> {
        let literal = target.host.parse::<IpAddr>().ok();
        let addresses: Vec<SocketAddr> = match literal {
            Some(ip) => vec![SocketAddr::new(ip, target.port)],
            None => tokio::net::lookup_host((target.host.as_str(), target.port))
                .await
                .map_err(|_| Failure::new(502, "The website's name could not be resolved."))?
                .collect(),
        };
        require(!addresses.is_empty(), 502, "The website's name could not be resolved.")?;
        // A name with any address that is not allowed is refused as a whole.
        require(addresses.iter().all(|a| self.settings.allows(a.ip())), BLOCKED.status, BLOCKED.message)?;
        let name = match literal {
            Some(ip) => ServerName::IpAddress(ip.into()),
            None => ServerName::try_from(target.host.clone()).map_err(|_| INVALID_URL)?,
        };
        for address in addresses {
            let Ok(stream) = TcpStream::connect(address).await else { continue };
            let _ = stream.set_nodelay(true);
            return self
                .tls
                .connect(name, stream)
                .await
                .map_err(|_| Failure::new(502, "The website's certificate could not be verified."));
        }
        Err(Failure::new(502, "Could not connect to the website."))
    }

    /// Sends one GET without cookies, credentials, referrer or forwarding headers.
    async fn request(&self, target: &Target) -> Result<(Response<Incoming>, AbortOnDrop)> {
        let stream = tokio::time::timeout(CONNECT_TIME, self.connect(target)).await.map_err(|_| SLOW_OPEN)??;
        let (mut sender, connection) = hyper::client::conn::http1::Builder::new()
            .handshake(TokioIo::new(stream))
            .await
            .map_err(|_| Failure::new(502, "Could not connect to the website."))?;
        let driver = AbortOnDrop(tokio::spawn(async move { drop(connection.await) }).abort_handle());
        let request = Request::get(target.path())
            .header(HOST, target.authority())
            .header(USER_AGENT, USER_AGENT_VALUE)
            .header(ACCEPT, "*/*")
            .header(ACCEPT_ENCODING, "identity")
            .body(Empty::<Bytes>::new())
            .map_err(|_| INVALID_URL)?;
        let response =
            sender.send_request(request).await.map_err(|_| Failure::new(502, "The website closed the connection."))?;
        Ok((response, driver))
    }

    /// Requests the target and follows redirects to the response with the file.
    async fn open(&self, mut target: Target) -> Result<(Response<Incoming>, AbortOnDrop, Target)> {
        for hop in 0..=MAX_REDIRECTS {
            let (response, driver) = self.request(&target).await?;
            let status = response.status().as_u16();
            if matches!(status, 301 | 302 | 303 | 307 | 308) {
                require(hop < MAX_REDIRECTS, 502, "The website redirected too many times.")?;
                let invalid = Failure::new(502, "The website sent an invalid redirect.");
                let location = response.headers().get(LOCATION).and_then(|v| v.to_str().ok()).ok_or(invalid)?;
                let next = target.resolve(location).ok_or(invalid)?;
                target = Target::parse(&next).map_err(|f| if f.status == 400 { REDIRECT_BLOCKED } else { f })?;
                continue;
            }
            return match status {
                200 => Ok((response, driver, target)),
                401 | 403 => Err(Failure::new(502, "The website refused the request.")),
                404 | 410 => Err(Failure::new(502, "The website does not have this file.")),
                429 | 500..=599 => Err(Failure::new(502, "The website is unavailable. Try again later.")),
                _ => Err(Failure::new(502, "The website did not send the file.")),
            };
        }
        Err(Failure::new(502, "The website redirected too many times."))
    }
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |b: u8| (b as char).to_digit(16);
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(h), Some(l)) = (hex(bytes[i + 1]), hex(bytes[i + 2]))
        {
            out.push((h * 16 + l) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The filename of a `Content-Disposition` header, preferring the UTF-8 `filename*` form.
fn disposition_name(value: &str) -> Option<String> {
    let mut plain = None;
    for part in value.split(';').skip(1) {
        let Some((key, raw)) = part.split_once('=') else { continue };
        let (key, raw) = (key.trim().to_ascii_lowercase(), raw.trim());
        if key == "filename*" {
            let mut fields = raw.splitn(3, '\'');
            if let (Some(charset), Some(_), Some(encoded)) = (fields.next(), fields.next(), fields.next())
                && charset.eq_ignore_ascii_case("utf-8")
            {
                return Some(percent_decode(encoded));
            }
        } else if key == "filename" {
            plain = Some(raw.trim_matches('"').replace("\\\"", "\""));
        }
    }
    plain
}

/// Keeps a filename to one plain path component that common file systems accept.
pub fn sanitize_name(name: &str) -> String {
    let cleaned: String =
        name.chars()
            .map(|c| {
                if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                    '_'
                } else {
                    c
                }
            })
            .collect();
    let trimmed = cleaned.trim_matches(|c: char| c == '.' || c.is_whitespace());
    let name: String = trimmed.chars().take(200).collect();
    if name.is_empty() { "download".to_owned() } else { name }
}

fn head(headers: &HeaderMap, target: &Target, max_size: u64) -> Result<Head> {
    let size = match headers.get(CONTENT_LENGTH) {
        None => None,
        Some(v) => Some(
            v.to_str()
                .ok()
                .and_then(|v| v.trim().parse::<u64>().ok())
                .ok_or(Failure::new(502, "The website sent an invalid file length."))?,
        ),
    };
    require(size.is_none_or(|s| s <= max_size), TOO_LARGE.status, TOO_LARGE.message)?;
    let from_header = headers
        .get(CONTENT_DISPOSITION)
        .and_then(|v| std::str::from_utf8(v.as_bytes()).ok())
        .and_then(disposition_name);
    let from_path = || target.uri.path().rsplit('/').find(|s| !s.is_empty()).map(percent_decode);
    let name = from_header.filter(|n| !n.trim().is_empty()).or_else(from_path).unwrap_or_default();
    Ok(Head { name: sanitize_name(&name), size })
}

struct State {
    /// The start reply, once the website answered or the transfer failed before that.
    head: Option<Result<Head>>,
    /// Sealed records not yet read; the first has index `base`.
    records: VecDeque<Bytes>,
    base: u32,
    /// The record read last, kept so a repeated read gets the same bytes.
    last: Option<(u32, Bytes)>,
    /// The end record has been sealed.
    ended: bool,
    failure: Option<Failure>,
    touched: Instant,
}

struct Transfer {
    room: String,
    token: String,
    principal: String,
    /// SHA-256 of the start command, so a repeated start joins this transfer.
    request: [u8; 32],
    started: Instant,
    state: Mutex<State>,
    /// Counts changes of the state, for waiting readers and the producer.
    changed: watch::Sender<u64>,
    task: Mutex<Option<AbortHandle>>,
}

impl Transfer {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn update(&self, change: impl FnOnce(&mut State)) {
        change(&mut self.lock());
        self.changed.send_modify(|v| *v = v.wrapping_add(1));
    }

    /// Ends the transfer: stops the website request and drops its records and key.
    fn stop(&self, failure: Failure) {
        if let Some(task) = self.task.lock().unwrap_or_else(|e| e.into_inner()).take() {
            task.abort();
        }
        self.update(|s| {
            s.records.clear();
            s.last = None;
            s.failure.get_or_insert(failure);
            s.head.get_or_insert(Err(failure));
        });
    }

    /// Waits for the start reply.
    async fn head(&self) -> Result<Head> {
        let mut changes = self.changed.subscribe();
        loop {
            if let Some(head) = self.lock().head.clone() {
                return head;
            }
            changes.changed().await.map_err(|_| CANCELED)?;
        }
    }

    /// Queues a sealed record, waiting while the browser is [`READ_AHEAD`] records behind.
    async fn push(&self, record: Bytes, deadline: Instant, end: bool) -> Result<()> {
        let mut changes = self.changed.subscribe();
        let mut record = Some(record);
        loop {
            {
                let mut s = self.lock();
                if let Some(failure) = s.failure {
                    return Err(failure);
                }
                if s.records.len() < READ_AHEAD {
                    s.records.extend(record.take());
                    s.ended = end;
                    drop(s);
                    self.changed.send_modify(|v| *v = v.wrapping_add(1));
                    return Ok(());
                }
            }
            tokio::time::timeout_at(deadline, changes.changed()).await.map_err(|_| TOO_LONG)?.map_err(|_| CANCELED)?;
        }
    }
}

/// Seals data or the end record in place: `type || nonce || ciphertext || tag`.
fn seal(key: &LessSafeKey, kind: u8, index: u32, plain: &[u8]) -> Bytes {
    let nonce = crate::ids::random::<12>();
    let mut record = Vec::with_capacity(plain.len() + RECORD_OVERHEAD);
    record.push(kind);
    record.extend_from_slice(&nonce);
    record.extend_from_slice(plain);
    let mut aad = Vec::with_capacity(END_AAD.len() + 4);
    if kind == END {
        aad.extend_from_slice(END_AAD);
    }
    aad.extend_from_slice(&index.to_be_bytes());
    let tag = key
        .seal_in_place_separate_tag(Nonce::assume_unique_for_key(nonce), Aad::from(&aad[..]), &mut record[13..])
        .expect("record fits AES-GCM");
    record.extend_from_slice(tag.as_ref());
    Bytes::from(record)
}

/// Streams the website's body into sealed records and finishes with the end record.
async fn stream(
    transfer: &Transfer,
    mut body: Incoming,
    declared: Option<u64>,
    key: &LessSafeKey,
    settings: &Settings,
) -> Result<()> {
    let deadline = transfer.started + settings.max_duration;
    let mut hash = digest::Context::new(&digest::SHA256);
    let (mut total, mut index) = (0u64, 0u32);
    let mut pending: Vec<u8> = Vec::with_capacity(RECORD);
    let mut flush_at: Option<Instant> = None;
    // Time spent waiting for the website since its last data. Waiting for reads is not counted.
    let mut quiet = Duration::ZERO;
    loop {
        let begun = Instant::now();
        let idle_at = begun + SOURCE_IDLE.saturating_sub(quiet);
        let wake = flush_at.map_or(idle_at, |f| f.min(idle_at)).min(deadline);
        let frame = match tokio::time::timeout_at(wake, body.frame()).await {
            Ok(frame) => frame,
            Err(_) => {
                let now = Instant::now();
                quiet += now.duration_since(begun);
                require(now < deadline, TOO_LONG.status, TOO_LONG.message)?;
                require(quiet < SOURCE_IDLE, SLOW_DATA.status, SLOW_DATA.message)?;
                // Slow data: seal what arrived so the browser sees progress.
                if !pending.is_empty() {
                    transfer.push(seal(key, DATA, index, &pending), deadline, false).await?;
                    index += 1;
                    pending.clear();
                }
                flush_at = None;
                continue;
            }
        };
        let data = match frame {
            None => break,
            Some(Err(_)) => return Err(EARLY_END),
            Some(Ok(frame)) => match frame.into_data() {
                Ok(data) => data,
                Err(_) => continue, // Trailers carry no file data.
            },
        };
        quiet = Duration::ZERO;
        total += data.len() as u64;
        require(total <= settings.max_size, TOO_LARGE.status, TOO_LARGE.message)?;
        require(declared.is_none_or(|d| total <= d), 502, "The website sent more data than it announced.")?;
        hash.update(&data);
        let mut rest = &data[..];
        while !rest.is_empty() {
            let take = (RECORD - pending.len()).min(rest.len());
            pending.extend_from_slice(&rest[..take]);
            rest = &rest[take..];
            if pending.len() == RECORD {
                transfer.push(seal(key, DATA, index, &pending), deadline, false).await?;
                index += 1;
                pending.clear();
                flush_at = None;
            }
        }
        if !pending.is_empty() && flush_at.is_none() {
            flush_at = Some(Instant::now() + FLUSH_AFTER);
        }
    }
    require(declared.is_none_or(|d| total == d), EARLY_END.status, EARLY_END.message)?;
    if !pending.is_empty() {
        transfer.push(seal(key, DATA, index, &pending), deadline, false).await?;
        index += 1;
    }
    let mut end = Vec::with_capacity(44);
    end.extend_from_slice(&total.to_be_bytes());
    end.extend_from_slice(&index.to_be_bytes());
    end.extend_from_slice(hash.finish().as_ref());
    transfer.push(seal(key, END, index, &end), deadline, true).await
}

/// Runs one transfer: opens the website and streams its file. The website connection ends
/// with this task: at the end of the file, on a failure or when the transfer is stopped.
async fn produce(transfer: Arc<Transfer>, target: Target, key: LessSafeKey, shared: Arc<Shared>) {
    let outcome = async {
        let (response, driver, target) =
            tokio::time::timeout(OPEN_TIME, shared.open(target)).await.map_err(|_| SLOW_OPEN)??;
        let found = head(response.headers(), &target, shared.settings.max_size)?;
        let declared = found.size;
        transfer.update(|s| s.head = Some(Ok(found)));
        let result = stream(&transfer, response.into_body(), declared, &key, &shared.settings).await;
        drop(driver);
        result
    }
    .await;
    if let Err(failure) = outcome {
        transfer.update(|s| {
            s.head.get_or_insert(Err(failure));
            s.failure.get_or_insert(failure);
        });
    }
}

/// Running remote downloads, each bound to the room membership that started it.
pub struct RemoteFetch {
    shared: Arc<Shared>,
    transfers: Mutex<HashMap<String, Arc<Transfer>>>,
}

impl RemoteFetch {
    pub fn new(settings: Settings) -> Self {
        // ring offers classical key exchange only, as in the relay's own TLS.
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut config = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("default TLS versions")
            .with_root_certificates(settings.roots.clone())
            .with_no_client_auth();
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        let tls = TlsConnector::from(Arc::new(config));
        Self { shared: Arc::new(Shared { settings, tls }), transfers: Mutex::default() }
    }

    pub fn enabled(&self) -> bool {
        self.shared.settings.enabled
    }

    pub fn settings(&self) -> &Settings {
        &self.shared.settings
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Arc<Transfer>>> {
        self.transfers.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The transfer `id` of this membership. Another membership's transfer is unknown to it.
    fn find(&self, room: &str, token: &str, id: &str) -> Result<Arc<Transfer>> {
        let transfer = self.lock().get(id).cloned().ok_or(UNKNOWN)?;
        require(transfer.room == room && transfer.token == token, UNKNOWN.status, UNKNOWN.message)?;
        Ok(transfer)
    }

    /// Starts transfer `id` for the membership `token` of `room` and returns the file's name
    /// and announced size once the website answers. `body` is the Base64 transfer key, a
    /// line break and the address. A repeated start with the same body joins the transfer,
    /// so it never sends a second request to the website.
    pub async fn start(&self, room: &str, token: &str, principal: &str, id: &str, body: &[u8]) -> Result<Head> {
        require(self.enabled(), NOT_ENABLED.status, NOT_ENABLED.message)?;
        require(body.len() <= START_LIMIT, 413, "Payload too large.")?;
        let text = std::str::from_utf8(body).map_err(|_| INVALID_START)?;
        let (key_text, url) = text.split_once('\n').ok_or(INVALID_START)?;
        let mut raw = STANDARD.decode(key_text.trim()).map_err(|_| INVALID_START)?;
        let unbound = UnboundKey::new(&AES_256_GCM, &raw).map_err(|_| INVALID_START);
        raw.fill(0);
        let key = LessSafeKey::new(unbound?);
        let target = Target::parse(url)?;
        let mut request = [0; 32];
        request.copy_from_slice(digest::digest(&digest::SHA256, body).as_ref());
        let (transfer, fresh) = {
            let mut transfers = self.lock();
            match transfers.get(id) {
                Some(existing) => {
                    let same = existing.room == room && existing.token == token && existing.request == request;
                    require(same, 409, "Remote download ID already used.")?;
                    (existing.clone(), false)
                }
                None => {
                    let settings = &self.shared.settings;
                    require(transfers.len() < settings.max_transfers, BUSY.status, BUSY.message)?;
                    let own = transfers.values().filter(|t| t.principal == principal).count();
                    require(own < settings.per_user, OWN_LIMIT.status, OWN_LIMIT.message)?;
                    let now = Instant::now();
                    let transfer = Arc::new(Transfer {
                        room: room.to_owned(),
                        token: token.to_owned(),
                        principal: principal.to_owned(),
                        request,
                        started: now,
                        state: Mutex::new(State {
                            head: None,
                            records: VecDeque::new(),
                            base: 0,
                            last: None,
                            ended: false,
                            failure: None,
                            touched: now,
                        }),
                        changed: watch::Sender::new(0),
                        task: Mutex::new(None),
                    });
                    transfers.insert(id.to_owned(), transfer.clone());
                    (transfer, true)
                }
            }
        };
        if fresh {
            let task = tokio::spawn(produce(transfer.clone(), target, key, self.shared.clone()));
            *transfer.task.lock().unwrap_or_else(|e| e.into_inner()) = Some(task.abort_handle());
            if transfer.lock().failure.is_some() {
                task.abort();
            }
        }
        let head = match tokio::time::timeout(OPEN_TIME + Duration::from_secs(5), transfer.head()).await {
            Ok(head) => head,
            Err(_) => Err(SLOW_OPEN),
        };
        if let Err(failure) = head {
            self.remove(id, &transfer, failure);
        }
        head
    }

    /// Record `index` of a transfer. Records are read in order; the last one read can be read
    /// again and returns the same bytes. Waits up to 20 seconds for the next record and then
    /// answers with no bytes, which a record never has: the browser asks again. A failure of
    /// the download is its last answer and ends the transfer.
    pub async fn read(&self, room: &str, token: &str, id: &str, index: u32) -> Result<Bytes> {
        let transfer = self.find(room, token, id)?;
        let mut changes = transfer.changed.subscribe();
        let deadline = Instant::now() + READ_WAIT;
        loop {
            let failure = {
                let mut s = transfer.lock();
                s.touched = Instant::now();
                if let Some((last, record)) = &s.last
                    && *last == index
                {
                    return Ok(record.clone());
                }
                require(index == s.base, 409, "Read the records of a remote download in order.")?;
                if let Some(record) = s.records.pop_front() {
                    s.last = Some((index, record.clone()));
                    s.base += 1;
                    drop(s);
                    transfer.changed.send_modify(|v| *v = v.wrapping_add(1));
                    return Ok(record);
                }
                if s.failure.is_none() && s.ended {
                    return Err(Failure::new(404, "The remote download has no more records."));
                }
                s.failure
            };
            if let Some(failure) = failure {
                // Nothing more can be read: the transfer gives up its slot now.
                self.remove(id, &transfer, failure);
                return Err(failure);
            }
            match tokio::time::timeout_at(deadline, changes.changed()).await {
                Ok(Ok(())) => {}
                Ok(Err(_)) => return Err(CANCELED),
                Err(_) => return Ok(Bytes::new()),
            }
        }
    }

    /// Cancels a transfer, or releases a finished one once its browser has verified it.
    pub fn cancel(&self, room: &str, token: &str, id: &str) -> Result<()> {
        let transfer = self.find(room, token, id)?;
        self.remove(id, &transfer, CANCELED);
        Ok(())
    }

    fn remove(&self, id: &str, transfer: &Arc<Transfer>, failure: Failure) {
        {
            let mut transfers = self.lock();
            if transfers.get(id).is_some_and(|t| Arc::ptr_eq(t, transfer)) {
                transfers.remove(id);
            }
        }
        transfer.stop(failure);
    }

    /// Drops transfers whose membership or site session ended, that their browser stopped
    /// reading, or that ran out of time. `live(room, token, principal)` tells whether the
    /// membership and the site session still exist.
    pub fn cleanup(&self, live: impl Fn(&str, &str, &str) -> bool) {
        let now = Instant::now();
        let limit = self.shared.settings.max_duration + CLIENT_IDLE;
        let running: Vec<(String, Arc<Transfer>)> = self.lock().iter().map(|(id, t)| (id.clone(), t.clone())).collect();
        for (id, transfer) in running {
            let idle = now.duration_since(transfer.lock().touched) >= CLIENT_IDLE;
            let expired = now.duration_since(transfer.started) >= limit;
            if idle || expired || !live(&transfer.room, &transfer.token, &transfer.principal) {
                self.remove(&id, &transfer, CANCELED);
            }
        }
    }

    /// Transfers that hold a slot. For tests.
    #[doc(hidden)]
    pub fn active(&self) -> usize {
        self.lock().len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_addresses() {
        for ip in ["8.8.8.8", "1.1.1.1", "2606:4700::1111", "2a00:1450:4001::200e", "::ffff:8.8.8.8"] {
            assert!(public(ip.parse().unwrap()), "{ip}");
        }
        for ip in [
            "0.0.0.0",
            "10.1.2.3",
            "127.0.0.1",
            "100.64.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "192.0.0.8",
            "192.0.2.1",
            "198.18.0.1",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "64:ff9b::a00:1",
            "fc00::1",
            "fd12::1",
            "fe80::1",
            "fec0::1",
            "ff02::1",
            "2001::1",
            "2001:db8::1",
            "2002:a00:1::1",
            "3fff::1",
            "100::1",
        ] {
            assert!(!public(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn networks() {
        let net = Network::parse("192.168.0.0/16").unwrap();
        assert!(net.contains("192.168.4.5".parse().unwrap()));
        assert!(net.contains("::ffff:192.168.4.5".parse().unwrap()));
        assert!(!net.contains("192.169.0.1".parse().unwrap()));
        assert!(Network::parse("0.0.0.0/0").unwrap().contains("10.0.0.1".parse().unwrap()));
        assert!(Network::parse("::1").unwrap().contains("::1".parse().unwrap()));
        assert!(Network::parse("10.0.0.0/33").is_none() && Network::parse("example").is_none());
    }

    #[test]
    fn targets_and_redirects() {
        let t = Target::parse("https://Example.com/a/b.txt?x=1").unwrap();
        assert_eq!((t.host.as_str(), t.port, t.path()), ("example.com", 443, "/a/b.txt?x=1"));
        assert_eq!(Target::parse("https://[2001:4860::1]:8443/").unwrap().host, "2001:4860::1");
        assert_eq!(Target::parse("http://example.com/").unwrap_err(), NOT_HTTPS);
        assert_eq!(Target::parse("https://user:pw@example.com/").unwrap_err(), USERINFO);
        assert_eq!(Target::parse("ftp://example.com/").unwrap_err(), NOT_HTTPS);
        assert!(Target::parse("not a url").is_err() && Target::parse("").is_err());
        assert_eq!(t.resolve("/c?d#e").unwrap(), "https://Example.com/c?d");
        assert_eq!(t.resolve("c.txt").unwrap(), "https://Example.com/a/c.txt");
        assert_eq!(t.resolve("?y=2").unwrap(), "https://Example.com/a/b.txt?y=2");
        assert_eq!(t.resolve("//other.example/x").unwrap(), "https://other.example/x");
        assert_eq!(t.resolve("http://other.example/x").unwrap(), "http://other.example/x");
        assert!(t.resolve("").is_none() && t.resolve("a b").is_none());
        // An address in the query does not make a relative redirect absolute.
        assert_eq!(
            t.resolve("/get?next=https://other.example/x").unwrap(),
            "https://Example.com/get?next=https://other.example/x"
        );
        assert_eq!(t.resolve("c?u=http://other.example/").unwrap(), "https://Example.com/a/c?u=http://other.example/");
        assert_eq!(t.resolve("HTTPS://other.example/x").unwrap(), "HTTPS://other.example/x");
        assert_eq!(t.resolve("ftp://other.example/x").unwrap(), "ftp://other.example/x");
        // Dot segments are resolved, and never lead above the root.
        assert_eq!(t.resolve("../c.txt").unwrap(), "https://Example.com/c.txt");
        assert_eq!(t.resolve("./d/../e").unwrap(), "https://Example.com/a/e");
        assert_eq!(t.resolve("/x/./y/../z?q=../k").unwrap(), "https://Example.com/x/z?q=../k");
        assert_eq!(t.resolve("../../..").unwrap(), "https://Example.com/");
        assert_eq!(t.resolve(".").unwrap(), "https://Example.com/a/");
        assert_eq!(Target::parse("https://example.com").unwrap().resolve("x").unwrap(), "https://example.com/x");
    }

    #[test]
    fn names() {
        assert_eq!(disposition_name("attachment; filename=\"report.pdf\"").unwrap(), "report.pdf");
        assert_eq!(
            disposition_name("attachment; filename=a.txt; filename*=UTF-8''%C3%A9t%C3%A9.txt").unwrap(),
            "été.txt"
        );
        assert_eq!(sanitize_name("../../etc/passwd"), "_.._etc_passwd");
        assert_eq!(sanitize_name(" .. "), "download");
        assert_eq!(sanitize_name("a\u{0}b\nc:d"), "a_b_c_d");
        assert_eq!(sanitize_name(&"x".repeat(300)).len(), 200);
        assert_eq!(percent_decode("a%20b%2"), "a b%2");
        let json = head_json(&Head { name: "a\"b\\c\u{1}".into(), size: None });
        assert_eq!(json, "{\"name\":\"a\\\"b\\\\c\\u0001\",\"size\":null}");
        assert_eq!(head_json(&Head { name: "x".into(), size: Some(5) }), "{\"name\":\"x\",\"size\":5}");
    }

    #[test]
    fn settings() {
        let configured = |has_site_key, demo_mode, setting: Option<&str>| {
            Settings::from_lookup(has_site_key, demo_mode, |name| {
                if name == "PS_REMOTE_FETCH" { setting.map(str::to_owned) } else { None }
            })
        };
        for setting in [None, Some("")] {
            let protected = configured(true, false, setting).unwrap();
            assert!(protected.enabled && protected.max_size == 4 << 30);
            assert!(!configured(false, false, setting).unwrap().enabled);
            assert!(!configured(true, true, setting).unwrap().enabled);
        }
        assert!(!configured(true, false, Some("0")).unwrap().enabled);
        assert!(!configured(false, false, Some("0")).unwrap().enabled);
        assert!(configured(true, true, Some("1")).unwrap().enabled);
        assert!(configured(false, true, Some("1")).is_err());
        assert!(configured(true, true, Some("yes")).is_err());
        let s = Settings::from_lookup(true, false, |n| match n {
            "PS_REMOTE_FETCH" => Some("1".into()),
            "PS_REMOTE_FETCH_ALLOW_NETWORKS" => Some("10.0.0.0/8, 127.0.0.1".into()),
            "PS_REMOTE_FETCH_MINUTES" => Some("5".into()),
            _ => None,
        })
        .unwrap();
        assert!(s.enabled && s.allows("10.2.3.4".parse().unwrap()) && s.allows("127.0.0.1".parse().unwrap()));
        assert!(!s.allows("192.168.0.1".parse().unwrap()));
        assert_eq!(s.max_duration, Duration::from_secs(300));
        assert!(
            Settings::from_lookup(true, false, |n| (n == "PS_REMOTE_FETCH_TRANSFERS").then(|| "0".into())).is_err()
        );
        assert!(
            Settings::from_lookup(true, false, |n| (n == "PS_REMOTE_FETCH_ALLOW_NETWORKS").then(|| "x".into()))
                .is_err()
        );
    }
}
