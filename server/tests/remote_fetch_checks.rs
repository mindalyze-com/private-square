//! Remote fetch against a local HTTPS test origin: sealed records and the end record, one
//! request per transfer, membership binding, limits, blocked destinations and redirects,
//! slow and endless sources, cancellation, cleanup, and the room commands that drive it.

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use bytes::Bytes;
use futures_util::stream;
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::header::{CONTENT_DISPOSITION, CONTENT_LENGTH, LOCATION};
use hyper::service::service_fn;
use hyper::{HeaderMap, Request, Response};
use hyper_util::rt::TokioIo;
use private_square::failure::{Error, Failure};
use private_square::fetch::{END, END_AAD, Head, Network, RECORD, RemoteFetch, Settings};
use private_square::ids;
use private_square::relay::Relay;
use private_square::wire::{Caller, Field, RoomWire, Rooms, admission_json, dispatch};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use rustls::RootCertStore;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{Notify, mpsc};
use tokio_rustls::TlsAcceptor;

type OriginBody = BoxBody<Bytes, Infallible>;
const BIG: usize = 3 * RECORD + 7;

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(name)
}

fn pattern(length: usize) -> Vec<u8> {
    (0..length).map(|i| (i * 31 + i / 7) as u8).collect()
}

#[derive(Default)]
struct OriginState {
    seen: Mutex<Vec<(String, HeaderMap)>>,
    release: Notify,
    closed: AtomicBool,
}

struct Origin {
    port: u16,
    state: Arc<OriginState>,
}

impl Origin {
    fn url(&self, path: &str) -> String {
        format!("https://127.0.0.1:{}{path}", self.port)
    }

    fn hits(&self, path: &str) -> usize {
        self.state.seen.lock().unwrap().iter().filter(|(p, _)| p == path).count()
    }

    fn total(&self) -> usize {
        self.state.seen.lock().unwrap().len()
    }
}

fn full(body: impl Into<Bytes>) -> Response<OriginBody> {
    Response::new(Full::new(body.into()).boxed())
}

/// A body fed by a task, so tests control its pace.
fn streamed(
    feed: impl FnOnce(mpsc::Sender<Result<Frame<Bytes>, Infallible>>) -> tokio::task::JoinHandle<()>,
) -> Response<OriginBody> {
    let (tx, rx) = mpsc::channel(1);
    feed(tx);
    let frames = stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|item| (item, rx)) });
    Response::new(StreamBody::new(frames).boxed())
}

fn redirect(to: &str) -> Response<OriginBody> {
    let mut response = full(Bytes::new());
    *response.status_mut() = hyper::StatusCode::FOUND;
    response.headers_mut().insert(LOCATION, to.parse().unwrap());
    response
}

async fn respond(request: Request<Incoming>, state: Arc<OriginState>) -> Result<Response<OriginBody>, Infallible> {
    let path = request.uri().path().to_owned();
    state.seen.lock().unwrap().push((path.clone(), request.headers().clone()));
    Ok(match path.as_str() {
        "/small.txt" => {
            let mut response = full(&b"hello world"[..]);
            response
                .headers_mut()
                .insert(CONTENT_DISPOSITION, "attachment; filename=\"../greeting.txt\"".parse().unwrap());
            response
        }
        "/empty" => full(Bytes::new()),
        "/big" => streamed(|tx| {
            tokio::spawn(async move {
                for part in pattern(BIG).chunks(64 * 1024) {
                    if tx.send(Ok(Frame::data(Bytes::copy_from_slice(part)))).await.is_err() {
                        return;
                    }
                }
            })
        }),
        "/slow" => {
            let state = state.clone();
            streamed(move |tx| {
                tokio::spawn(async move {
                    let _ = tx.send(Ok(Frame::data(Bytes::from(vec![1u8; 10_000])))).await;
                    state.release.notified().await;
                    let _ = tx.send(Ok(Frame::data(Bytes::from(vec![2u8; 10_000])))).await;
                })
            })
        }
        "/hang" => {
            let state = state.clone();
            streamed(move |tx| {
                tokio::spawn(async move {
                    loop {
                        if tx.send(Ok(Frame::data(Bytes::from_static(b"x")))).await.is_err() {
                            state.closed.store(true, Ordering::SeqCst);
                            return;
                        }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                })
            })
        }
        "/redirect" => redirect("/small.txt"),
        "/redirect-loop" => redirect("/redirect-loop"),
        "/redirect-private" => redirect("https://192.168.1.1/secret"),
        "/redirect-http" => redirect("http://127.0.0.1/small.txt"),
        "/huge" => {
            // A streamed body keeps the announced length; hyper replaces it for a full one.
            let mut response = streamed(|tx| tokio::spawn(async move { drop(tx) }));
            response.headers_mut().insert(CONTENT_LENGTH, "1000000000000".parse().unwrap());
            response
        }
        "/short" => {
            let mut response = streamed(|tx| {
                tokio::spawn(async move {
                    let _ = tx.send(Ok(Frame::data(Bytes::from(vec![3u8; 50])))).await;
                })
            });
            response.headers_mut().insert(CONTENT_LENGTH, "100".parse().unwrap());
            response
        }
        _ => {
            let mut response = full(&b"missing"[..]);
            *response.status_mut() = hyper::StatusCode::NOT_FOUND;
            response
        }
    })
}

async fn origin() -> Origin {
    let certs = CertificateDer::pem_file_iter(fixture("remote-fetch-cert.pem"))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let key = PrivateKeyDer::from_pem_file(fixture("remote-fetch-key.pem")).unwrap();
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .unwrap();
    let acceptor = TlsAcceptor::from(Arc::new(config));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let state = Arc::new(OriginState::default());
    let shared = state.clone();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { return };
            let (acceptor, state) = (acceptor.clone(), shared.clone());
            tokio::spawn(async move {
                let Ok(tls) = acceptor.accept(stream).await else { return };
                let service = service_fn(move |request| respond(request, state.clone()));
                let _ = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(tls), service).await;
            });
        }
    });
    Origin { port, state }
}

fn test_roots() -> Arc<RootCertStore> {
    let mut roots = RootCertStore::empty();
    for cert in CertificateDer::pem_file_iter(fixture("remote-fetch-ca.pem")).unwrap() {
        roots.add(cert.unwrap()).unwrap();
    }
    Arc::new(roots)
}

/// Remote fetch that may reach the loopback test origin.
fn settings() -> Settings {
    Settings {
        enabled: true,
        max_size: 8 << 20,
        max_transfers: 3,
        per_user: 2,
        allowed: vec![Network::parse("127.0.0.0/8").unwrap(), Network::parse("::1").unwrap()],
        roots: test_roots(),
        ..Settings::default()
    }
}

fn fails<T: std::fmt::Debug>(status: u16, result: Result<T, Failure>) -> Failure {
    match result {
        Err(failure) => {
            assert_eq!(failure.status, status, "{failure}");
            failure
        }
        Ok(value) => panic!("Expected failure {status}, got {value:?}"),
    }
}

struct Download {
    key: [u8; 32],
    body: Vec<u8>,
}

fn request(url: &str) -> Download {
    let key = ids::random::<32>();
    let body = format!("{}\n{url}", STANDARD.encode(key)).into_bytes();
    Download { key, body }
}

/// Opens a record: its type and plaintext.
fn open(key: &[u8; 32], index: u32, record: &[u8]) -> (u8, Vec<u8>) {
    let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, key).unwrap());
    let kind = record[0];
    let mut aad = Vec::new();
    if kind == END {
        aad.extend_from_slice(END_AAD);
    }
    aad.extend_from_slice(&index.to_be_bytes());
    let nonce = Nonce::try_assume_unique_for_key(&record[1..13]).unwrap();
    let mut sealed = record[13..].to_vec();
    let plain = key.open_in_place(nonce, Aad::from(&aad[..]), &mut sealed).expect("record authenticates");
    (kind, plain.to_vec())
}

/// Reads every record and checks the end record against the data.
async fn read_all(fetch: &RemoteFetch, room: &str, token: &str, id: &str, key: &[u8; 32]) -> (Vec<u8>, usize) {
    let mut data = Vec::new();
    for index in 0u32.. {
        let record = fetch.read(room, token, id, index).await.unwrap();
        let (kind, plain) = open(key, index, &record);
        if kind == END {
            assert_eq!(plain.len(), 44);
            assert_eq!(u64::from_be_bytes(plain[..8].try_into().unwrap()), data.len() as u64);
            assert_eq!(u32::from_be_bytes(plain[8..12].try_into().unwrap()), index);
            assert_eq!(&plain[12..], ring::digest::digest(&ring::digest::SHA256, &data).as_ref());
            return (data, index as usize);
        }
        assert!(plain.len() <= RECORD);
        data.extend_from_slice(&plain);
    }
    unreachable!()
}

#[tokio::test(flavor = "multi_thread")]
async fn delivers_sealed_records_with_one_clean_request() {
    let origin = origin().await;
    let fetch = RemoteFetch::new(settings());
    let id = ids::participant();
    let small = request(&origin.url("/small.txt?token=a"));
    let head = fetch.start("room", "member", "site", &id, &small.body).await.unwrap();
    assert_eq!(head, Head { name: "_greeting.txt".into(), size: Some(11) });
    let first = fetch.read("room", "member", &id, 0).await.unwrap();
    // A repeated read returns the same ciphertext and asks the website for nothing.
    assert_eq!(fetch.read("room", "member", &id, 0).await.unwrap(), first);
    assert_eq!(open(&small.key, 0, &first), (0, b"hello world".to_vec()));
    let end = fetch.read("room", "member", &id, 1).await.unwrap();
    assert_eq!(open(&small.key, 1, &end).0, END);
    fails(404, fetch.read("room", "member", &id, 2).await);
    fails(409, fetch.read("room", "member", &id, 0).await);
    // A record sealed for one index does not open as another, or as the end record.
    let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &small.key).unwrap());
    let mut moved = first[13..].to_vec();
    let nonce = Nonce::try_assume_unique_for_key(&first[1..13]).unwrap();
    assert!(key.open_in_place(nonce, Aad::from(1u32.to_be_bytes()), &mut moved).is_err());
    fetch.cancel("room", "member", &id).unwrap();
    assert_eq!(fetch.active(), 0);
    assert_eq!(origin.hits("/small.txt"), 1);
    let (_, headers) = origin.state.seen.lock().unwrap()[0].clone();
    for name in ["cookie", "authorization", "referer", "x-forwarded-for", "x-forwarded-proto", "forwarded", "x-real-ip"]
    {
        assert!(headers.get(name).is_none(), "{name}");
    }
    assert_eq!(headers["user-agent"], "private-square");
    assert_eq!(headers["accept-encoding"], "identity");

    let empty = request(&origin.url("/empty"));
    let id = ids::participant();
    assert_eq!(fetch.start("room", "member", "site", &id, &empty.body).await.unwrap().size, Some(0));
    assert_eq!(read_all(&fetch, "room", "member", &id, &empty.key).await, (Vec::new(), 0));
    fetch.cancel("room", "member", &id).unwrap();

    let big = request(&origin.url("/big"));
    let id = ids::participant();
    assert_eq!(
        fetch.start("room", "member", "site", &id, &big.body).await.unwrap(),
        Head { name: "big".into(), size: None }
    );
    let (data, records) = read_all(&fetch, "room", "member", &id, &big.key).await;
    assert!(data == pattern(BIG) && records >= 4);
    fetch.cancel("room", "member", &id).unwrap();

    let redirected = request(&origin.url("/redirect"));
    let id = ids::participant();
    assert_eq!(fetch.start("room", "member", "site", &id, &redirected.body).await.unwrap().size, Some(11));
    assert_eq!(read_all(&fetch, "room", "member", &id, &redirected.key).await.0, b"hello world");
    fetch.cancel("room", "member", &id).unwrap();
    assert_eq!(fetch.active(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn binds_transfers_and_reserves_ids() {
    let origin = origin().await;
    let fetch = Arc::new(RemoteFetch::new(settings()));
    let id = ids::participant();
    let small = request(&origin.url("/small.txt"));
    // Two starts at once, as after a double click or a retry, share one website request.
    let (a, b) = tokio::join!(
        fetch.start("room", "member", "site", &id, &small.body),
        fetch.start("room", "member", "site", &id, &small.body)
    );
    assert_eq!(a.unwrap(), b.unwrap());
    assert_eq!(origin.hits("/small.txt"), 1);
    fails(409, fetch.start("room", "member", "site", &id, &request(&origin.url("/small.txt")).body).await);
    fails(409, fetch.start("room", "observer", "site", &id, &small.body).await);
    // The transfer ID alone grants nothing to another membership or room.
    fails(404, fetch.read("room", "observer", &id, 0).await);
    fails(404, fetch.read("other", "member", &id, 0).await);
    fails(404, fetch.cancel("room", "observer", &id));
    assert_eq!(read_all(&fetch, "room", "member", &id, &small.key).await.0, b"hello world");
    assert_eq!(origin.hits("/small.txt"), 1);

    // A membership or site session that ends takes its transfers with it.
    let hang = request(&origin.url("/hang"));
    let id = ids::participant();
    fetch.start("room", "member", "site", &id, &hang.body).await.unwrap();
    fetch.cleanup(|_, token, _| token != "member");
    fails(404, fetch.read("room", "member", &id, 0).await);
    assert_eq!(fetch.active(), 0);
    tokio::time::timeout(Duration::from_secs(5), async {
        while !origin.state.closed.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the website connection closes");
}

#[tokio::test(flavor = "multi_thread")]
async fn limits_transfers_and_releases_slots() {
    let origin = origin().await;
    let fetch = RemoteFetch::new(settings());
    let hang = |_: ()| request(&origin.url("/hang"));
    let ids: Vec<String> = (0..5).map(|_| ids::participant()).collect();
    fetch.start("room", "a", "first", &ids[0], &hang(()).body).await.unwrap();
    fetch.start("room", "a", "first", &ids[1], &hang(()).body).await.unwrap();
    let own = fails(429, fetch.start("room", "a", "first", &ids[2], &hang(()).body).await);
    assert!(own.message.contains("You have"));
    fetch.start("room", "b", "second", &ids[2], &hang(()).body).await.unwrap();
    let busy = fails(429, fetch.start("room", "c", "third", &ids[3], &hang(()).body).await);
    assert!(busy.message.contains("Try again"));
    let before = origin.total();
    fetch.cancel("room", "a", &ids[0]).unwrap();
    fetch.start("room", "c", "third", &ids[3], &hang(()).body).await.unwrap();
    assert_eq!(origin.total(), before + 1);
    // A refused start reaches nobody.
    fails(429, fetch.start("room", "d", "fourth", &ids[4], &hang(()).body).await);
    assert_eq!(origin.total(), before + 1);
    for (token, id) in [("a", &ids[1]), ("b", &ids[2]), ("c", &ids[3])] {
        fetch.cancel("room", token, id).unwrap();
    }
    assert_eq!(fetch.active(), 0);

    // Size limits apply to the announced length and to the bytes received.
    fails(413, fetch.start("room", "a", "first", &ids::participant(), &request(&origin.url("/huge")).body).await);
    let limited = RemoteFetch::new(Settings { max_size: 2 * RECORD as u64, ..settings() });
    let big = request(&origin.url("/big"));
    let id = ids::participant();
    limited.start("room", "a", "first", &id, &big.body).await.unwrap();
    let mut outcome = Ok(Bytes::new());
    for index in 0..4 {
        outcome = limited.read("room", "a", &id, index).await;
        if outcome.is_err() {
            break;
        }
    }
    fails(413, outcome);
    // A body shorter than its announced length never ends with an end record.
    let short = request(&origin.url("/short"));
    let id = ids::participant();
    fetch.start("room", "a", "first", &id, &short.body).await.unwrap();
    let mut result = fetch.read("room", "a", &id, 0).await;
    if let Ok(record) = &result {
        assert_eq!(open(&short.key, 0, record).0, 0);
        result = fetch.read("room", "a", &id, 1).await;
    }
    fails(502, result);
}

async fn start(fetch: &RemoteFetch, url: String) -> Result<Head, Failure> {
    fetch.start("room", "member", "site", &ids::participant(), &request(&url).body).await
}

#[tokio::test(flavor = "multi_thread")]
async fn refuses_blocked_destinations_without_connecting() {
    let origin = origin().await;
    let public_only = RemoteFetch::new(Settings { allowed: Vec::new(), ..settings() });
    fails(403, start(&public_only, origin.url("/small.txt")).await);
    fails(403, start(&public_only, format!("https://localhost:{}/small.txt", origin.port)).await);
    fails(403, start(&public_only, format!("https://[::ffff:127.0.0.1]:{}/small.txt", origin.port)).await);
    assert_eq!(origin.total(), 0);

    let fetch = RemoteFetch::new(settings());
    fails(403, start(&fetch, origin.url("/redirect-private")).await);
    fails(403, start(&fetch, origin.url("/redirect-http")).await);
    assert_eq!((origin.hits("/redirect-private"), origin.hits("/redirect-http"), origin.total()), (1, 1, 2));
    fails(502, start(&fetch, origin.url("/redirect-loop")).await);
    assert_eq!(origin.hits("/redirect-loop"), 6);
    for url in
        ["http://example.com/a", "https://user:pw@example.com/", "https://", "not a url", "https://exa mple.com/"]
    {
        fails(400, start(&fetch, url.to_owned()).await);
    }
    // Error text never repeats the address or a token in it.
    let missing = fails(502, start(&fetch, origin.url("/missing?token=SECRET-TOKEN")).await);
    assert!(!missing.message.contains("SECRET") && !missing.message.contains("127.0.0.1"));
    let disabled = RemoteFetch::new(Settings { enabled: false, ..settings() });
    let before = origin.total();
    fails(403, start(&disabled, origin.url("/small.txt")).await);
    fails(400, fetch.start("room", "member", "site", &ids::participant(), b"no key here").await);
    assert_eq!(origin.total(), before);
    assert_eq!(fetch.active(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn streams_slow_sources_and_cancels() {
    let origin = origin().await;
    let fetch = RemoteFetch::new(settings());
    let slow = request(&origin.url("/slow"));
    let id = ids::participant();
    fetch.start("room", "member", "site", &id, &slow.body).await.unwrap();
    // The first data arrives while the website still holds back the rest.
    let first =
        tokio::time::timeout(Duration::from_secs(10), fetch.read("room", "member", &id, 0)).await.unwrap().unwrap();
    assert_eq!(open(&slow.key, 0, &first).1, vec![1u8; 10_000]);
    origin.state.release.notify_one();
    let second = fetch.read("room", "member", &id, 1).await.unwrap();
    assert_eq!(open(&slow.key, 1, &second).1, vec![2u8; 10_000]);
    let end = fetch.read("room", "member", &id, 2).await.unwrap();
    let (kind, plain) = open(&slow.key, 2, &end);
    assert_eq!((kind, u64::from_be_bytes(plain[..8].try_into().unwrap())), (END, 20_000));
    fetch.cancel("room", "member", &id).unwrap();

    let hang = request(&origin.url("/hang"));
    let id = ids::participant();
    fetch.start("room", "member", "site", &id, &hang.body).await.unwrap();
    fetch.cancel("room", "member", &id).unwrap();
    fails(404, fetch.read("room", "member", &id, 0).await);
    tokio::time::timeout(Duration::from_secs(5), async {
        while !origin.state.closed.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("canceling closes the website connection");
    assert_eq!(fetch.active(), 0);
}

/// A website that is slow is asked again; a download that failed says so once and ends.
#[tokio::test(flavor = "multi_thread")]
async fn tells_a_slow_website_from_a_failed_download() {
    let origin = origin().await;
    let rooms = Rooms::with_fetch(Relay::default(), RemoteFetch::new(settings()));
    let (room, proof) = (ids::participant(), ids::session());
    let host = rooms.relay.enter(&room, &proof, true, "site-a", "raw", None).unwrap();
    let get = |endpoint: String| {
        let mut wire =
            TestWire { room: room.clone(), token: host.token.clone(), method: "GET", endpoint, body: Bytes::new() };
        let caller = Caller { principal: "site-a".into(), remote_fetch: true };
        let rooms = &rooms;
        async move {
            match dispatch(rooms, &mut wire, &caller).await {
                Ok(reply) => (reply.status, reply.body),
                Err(Error::Fail(f)) => (f.status, Bytes::from_static(f.message.as_bytes())),
                Err(Error::Abort(_)) => (0, Bytes::new()),
            }
        }
    };
    let slow = request(&origin.url("/slow"));
    let id = ids::participant();
    rooms.fetch.start(&room, &host.token, "site-a", &id, &slow.body).await.unwrap();
    let path = format!("remote-fetch/{id}/records");
    assert_eq!(get(format!("{path}/0")).await.0, 200);
    // The website holds back the rest for longer than a read waits: no record, and no failure.
    let asked = std::time::Instant::now();
    assert_eq!(get(format!("{path}/1")).await, (204, Bytes::new()));
    assert!(asked.elapsed() >= Duration::from_secs(19));
    assert_eq!(rooms.fetch.active(), 1);
    origin.state.release.notify_one();
    let (status, record) = get(format!("{path}/1")).await;
    assert_eq!((status, open(&slow.key, 1, &record).1), (200, vec![2u8; 10_000]));
    rooms.fetch.cancel(&room, &host.token, &id).unwrap();

    // A download that ran out of time answers its failure and gives up its slot with it.
    let limited = RemoteFetch::new(Settings { max_duration: Duration::from_secs(2), ..settings() });
    let hang = request(&origin.url("/hang"));
    let id = ids::participant();
    limited.start("room", "member", "site", &id, &hang.body).await.unwrap();
    let mut index = 0;
    let failure = loop {
        match limited.read("room", "member", &id, index).await {
            Ok(record) if record.is_empty() => {}
            Ok(_) => index += 1,
            Err(failure) => break failure,
        }
    };
    assert_eq!((failure.status, failure.message), (504, "The download took too long."));
    assert_eq!(limited.active(), 0);
    fails(404, limited.read("room", "member", &id, index).await);
}

struct TestWire {
    room: String,
    token: String,
    method: &'static str,
    endpoint: String,
    body: Bytes,
}

impl RoomWire for TestWire {
    fn room(&self) -> &str {
        &self.room
    }

    fn token(&self) -> &str {
        &self.token
    }

    fn method(&self) -> &str {
        self.method
    }

    fn endpoint(&self) -> &str {
        &self.endpoint
    }

    fn field(&self, _: Field) -> Option<&str> {
        None
    }

    async fn body(&mut self, limit: usize) -> Result<Bytes, Error> {
        assert!(self.body.len() <= limit);
        Ok(std::mem::take(&mut self.body))
    }

    async fn empty_body(&mut self) -> Result<(), Error> {
        Ok(())
    }

    async fn discard(&mut self, _: usize) {}
}

#[tokio::test(flavor = "multi_thread")]
async fn room_commands_stay_private_to_the_requester() {
    let origin = origin().await;
    let rooms = Rooms::with_fetch(Relay::default(), RemoteFetch::new(settings()));
    let (room, proof) = (ids::participant(), ids::session());
    let host = rooms.relay.enter(&room, &proof, true, "site-a", "raw", None).unwrap();
    let observer = rooms.relay.enter(&room, &proof, false, "site-b", "raw", None).unwrap();
    let call = |token: &str, method: &'static str, endpoint: String, body: Vec<u8>, allowed: bool| {
        let mut wire = TestWire { room: room.clone(), token: token.to_owned(), method, endpoint, body: body.into() };
        let caller = Caller { principal: "site-a".into(), remote_fetch: allowed };
        let rooms = &rooms;
        async move {
            match dispatch(rooms, &mut wire, &caller).await {
                Ok(reply) => (reply.status, reply.body),
                Err(Error::Fail(f)) => (f.status, Bytes::from_static(f.message.as_bytes())),
                Err(Error::Abort(_)) => (0, Bytes::new()),
            }
        }
    };
    let quiet = rooms.relay.poll(&room, &observer.token, observer.cursor, -1, -1, 0).await.unwrap();
    let small = request(&origin.url("/small.txt"));
    let id = ids::participant();
    let path = format!("remote-fetch/{id}");
    // Without a secure, signed-in connection the start is refused before any request.
    assert_eq!(call(&host.token, "PUT", path.clone(), small.body.clone(), false).await.0, 403);
    assert_eq!(origin.total(), 0);
    let (status, head) = call(&host.token, "PUT", path.clone(), small.body.clone(), true).await;
    assert_eq!((status, &head[..]), (200, &b"{\"name\":\"_greeting.txt\",\"size\":11}"[..]));
    assert_eq!(call(&observer.token, "GET", format!("{path}/records/0"), Vec::new(), true).await.0, 404);
    assert_eq!(call(&observer.token, "DELETE", path.clone(), Vec::new(), true).await.0, 404);
    let (status, record) = call(&host.token, "GET", format!("{path}/records/0"), Vec::new(), true).await;
    assert_eq!((status, open(&small.key, 0, &record).1), (200, b"hello world".to_vec()));
    assert_eq!(call(&host.token, "GET", format!("{path}/records/1"), Vec::new(), true).await.0, 200);
    assert_eq!(call(&host.token, "DELETE", path.clone(), Vec::new(), true).await.0, 204);
    assert_eq!(rooms.fetch.active(), 0);
    // The room saw nothing: no event and no change of presence.
    let after = rooms.relay.poll(&room, &observer.token, observer.cursor, quiet.presence, -1, 0).await.unwrap();
    assert!(after.events.is_empty() && after.cursor == quiet.cursor && !after.roster);
    let limits = rooms.relay.limits();
    assert!(admission_json(&host, limits, true).ends_with(",\"remoteFetch\":true}"));
    assert!(admission_json(&host, limits, false).ends_with(",\"remoteFetch\":false}}"));
}
