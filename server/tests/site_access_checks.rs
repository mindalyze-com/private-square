//! Site key validation, independent sign-ins, rolling and absolute expiry, and renewal of
//! persistent cookies, with a controlled clock.

use bytes::Bytes;
use hyper::header::{COOKIE, HeaderValue, SET_COOKIE};
use hyper::{HeaderMap, Method};
use private_square::failure::Error;
use private_square::site::{
    FAILED_SIGN_IN_WINDOW, MAX_FAILED_SIGN_INS, MAX_FAILED_SIGN_INS_SITE, MAX_SESSION_SECONDS, MAX_SIGN_INS,
    SESSION_SECONDS, SiteAccess, max_sign_ins,
};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};

const LOCAL: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);

/// Calls `GET /api/access/session` and returns the status and any `Set-Cookie` value.
async fn session(gate: &SiteAccess, cookie: &str) -> (u16, Option<String>) {
    let mut headers = HeaderMap::new();
    headers.insert(COOKIE, HeaderValue::from_str(cookie).unwrap());
    let mut out = HeaderMap::new();
    let no_body = |_| async { Ok::<_, Error>(Bytes::new()) };
    let status = match gate.handle(&Method::GET, "/api/access/session", &headers, LOCAL, no_body, &mut out).await {
        Ok(reply) => reply.status,
        Err(Error::Fail(failure)) => failure.status,
        Err(Error::Abort(reason)) => panic!("{reason}"),
    };
    (status, out.get(SET_COOKIE).map(|v| v.to_str().unwrap().to_owned()))
}

async fn renewal(gate: &SiteAccess, clock: &AtomicI64, owner: &str, idle: &str) {
    let mut cookie = format!("__Host-private-square={owner}");
    let half_life = SESSION_SECONDS / 2;
    let deadline = clock.load(Ordering::SeqCst) + MAX_SESSION_SECONDS;
    clock.fetch_add(half_life - 1, Ordering::SeqCst);
    assert_eq!(session(gate, &cookie).await, (200, None));
    clock.fetch_add(1, Ordering::SeqCst);
    let (status, renewed) = session(gate, &cookie).await;
    let renewed = renewed.unwrap();
    assert!(status == 200 && renewed.ends_with(&format!("Max-Age={SESSION_SECONDS}")));
    let presented = renewed.split(';').next().unwrap().to_owned();
    clock.fetch_add(1, Ordering::SeqCst);
    let (_, repeated) = session(gate, &cookie).await;
    assert!(repeated.unwrap().starts_with(&format!("{presented};")));
    cookie = presented;
    assert_eq!(session(gate, &cookie).await.1, None);
    while clock.load(Ordering::SeqCst) + half_life < deadline {
        clock.fetch_add(half_life, Ordering::SeqCst);
        assert_eq!(session(gate, &cookie).await.0, 200);
    }
    assert_eq!(session(gate, &format!("__Host-private-square={idle}")).await.0, 401);
    clock.store(deadline, Ordering::SeqCst);
    assert_eq!(session(gate, &cookie).await.0, 401);
}

#[tokio::test]
async fn short_site_keys_still_require_sign_in() {
    for key in ["x", "old-demo-key", "123456789012345"] {
        let gate = SiteAccess::new(Some(key), Arc::new(|| 0), false).unwrap();
        assert!(!gate.open());
        assert_eq!(session(&gate, "").await.0, 401);
        assert_eq!(gate.password(b"", false).await.unwrap_err().status, 401);
        let token = gate.password(key.as_bytes(), false).await.unwrap();
        assert_eq!(session(&gate, &format!("__Host-private-square={token}")).await.0, 200);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn site_access() {
    let clock = Arc::new(AtomicI64::new(1000));
    let source = clock.clone();
    let time: private_square::relay::Clock = Arc::new(move || source.load(Ordering::SeqCst));
    let long = "m".repeat(1025);
    for invalid in [
        "mängo-lime-orange",
        " mango-lime-orange",
        "mango-lime-orange ",
        "mango-lime-\torange",
        "mango-lime-\norange",
        long.as_str(),
    ] {
        let error = SiteAccess::new(Some(invalid), time.clone(), false).err().unwrap();
        assert!(error.contains("visible ASCII"));
    }
    assert!(SiteAccess::new(Some("1234567890123456"), time.clone(), false).is_ok());
    let free = "p@ss w0rd $#&+%='\"!~";
    let gate = SiteAccess::new(Some(free), time.clone(), false).unwrap();
    assert!(gate.password(free.as_bytes(), false).await.is_ok());
    assert_eq!(gate.password(b"p@ss w0rd", false).await.unwrap_err().status, 401);
    assert!(SiteAccess::new(Some(&"~".repeat(1024)), time.clone(), false).is_ok());
    assert!(SiteAccess::new(Some(""), time.clone(), false).unwrap().open());
    assert!(SiteAccess::new(None, time.clone(), false).unwrap().open());
    let gate = Arc::new(SiteAccess::new(Some("mango-lime-orange"), time, false).unwrap());
    let failures: Vec<_> = (0..9)
        .map(|_| {
            let gate = gate.clone();
            tokio::spawn(async move { gate.password(b"", false).await })
        })
        .collect();
    let started = std::time::Instant::now();
    for failure in failures {
        assert_eq!(failure.await.unwrap().unwrap_err().status, 401);
    }
    // Failed attempts are delayed independently, not queued behind each other.
    assert!(started.elapsed() < std::time::Duration::from_secs(3));
    let owner = gate.password(b"mango-lime-orange", true).await.unwrap();
    let idle = gate.password(b"mango-lime-orange", false).await.unwrap();
    renewal(&gate, &clock, &owner, &idle).await;
    gate.cleanup();

    // A WebSocket's site session is renewed by its activity and ends on sign-out or expiry.
    let socket = gate.password(b"mango-lime-orange", false).await.unwrap();
    let other = gate.password(b"mango-lime-orange", false).await.unwrap();
    let mut sign_outs = gate.sign_outs();
    clock.fetch_add(SESSION_SECONDS - 1, Ordering::SeqCst);
    gate.renew(&socket).unwrap();
    clock.fetch_add(SESSION_SECONDS - 1, Ordering::SeqCst);
    gate.renew(&socket).unwrap();
    assert_eq!(gate.renew(&other).unwrap_err().status, 401);
    assert_eq!(gate.renew("unknown").unwrap_err().status, 401);
    assert!(!sign_outs.has_changed().unwrap());
    gate.logout(&socket);
    assert!(sign_outs.has_changed().unwrap());
    sign_outs.mark_unchanged();
    assert_eq!(gate.renew(&socket).unwrap_err().status, 401);
    let open = SiteAccess::new(None, Arc::new(|| 0), false).unwrap();
    open.renew("127.0.0.1").unwrap();
}

#[tokio::test]
async fn access_routes() {
    let start = std::time::Instant::now();
    let gate =
        SiteAccess::new(Some("mango-lime-orange"), Arc::new(move || start.elapsed().as_secs() as i64), false).unwrap();
    let call = |method: Method, path: &'static str, headers: HeaderMap, body: &'static [u8]| {
        let gate = &gate;
        async move {
            let mut out = HeaderMap::new();
            let read = move |limit: usize| async move {
                Ok::<_, Error>(Bytes::from_static(&body[..body.len().min(limit + 1)]))
            };
            let status = match gate.handle(&method, path, &headers, LOCAL, read, &mut out).await {
                Ok(reply) => reply.status,
                Err(Error::Fail(failure)) => failure.status,
                Err(Error::Abort(reason)) => panic!("{reason}"),
            };
            (status, out)
        }
    };
    let same_origin = || {
        let mut headers = HeaderMap::new();
        headers.insert("X-Private-Square", HeaderValue::from_static("1"));
        headers
    };
    let (status, out) = call(Method::GET, "/api/access/session", HeaderMap::new(), b"").await;
    assert_eq!((status, out.get("X-Site-Access").unwrap().to_str().unwrap()), (401, "required"));
    assert_eq!(call(Method::GET, "/api/access/password", same_origin(), b"mango-lime-orange").await.0, 405);
    assert_eq!(call(Method::POST, "/api/access/password", HeaderMap::new(), b"mango-lime-orange").await.0, 403);
    assert_eq!(call(Method::POST, "/api/access/check-key", same_origin(), b"mango-lime-orange").await.0, 401);
    assert_eq!(call(Method::POST, "/api/access/links", same_origin(), b"").await.0, 404);
    assert_eq!(call(Method::POST, "/api/access/password", same_origin(), &[b'1'; 1025]).await.0, 413);
    assert_eq!(call(Method::POST, "/api/access/password", same_origin(), b"wrong").await.0, 401);
    let (status, out) = call(Method::POST, "/api/access/password", same_origin(), b"mango-lime-orange").await;
    let cookie = out.get(SET_COOKIE).unwrap().to_str().unwrap().to_owned();
    assert_eq!(status, 204);
    assert!(cookie.ends_with("; Path=/; HttpOnly; Secure; SameSite=Strict"), "{cookie}");
    let mut signed_in = same_origin();
    signed_in.insert(COOKIE, HeaderValue::from_str(cookie.split(';').next().unwrap()).unwrap());
    let check = "/api/access/check-key";
    assert_eq!(call(Method::POST, check, signed_in.clone(), b"wrong").await.0, 401);
    let (status, out) = call(Method::POST, check, signed_in.clone(), b"mango-lime-orange").await;
    assert_eq!(status, 204);
    assert!(!out.contains_key(SET_COOKIE));
    assert_eq!(call(Method::POST, "/api/access/pass", signed_in.clone(), b"").await.0, 200);
    let (status, out) = call(Method::POST, "/api/access/logout", signed_in.clone(), b"").await;
    assert_eq!(status, 204);
    assert!(out.get(SET_COOKIE).unwrap().to_str().unwrap().ends_with("Max-Age=0"));
    assert_eq!(call(Method::POST, "/api/access/pass", signed_in, b"").await.0, 401);

    let open = SiteAccess::new(None, Arc::new(|| 0), false).unwrap();
    let mut out = HeaderMap::new();
    let none = |_| async { Ok::<_, Error>(Bytes::new()) };
    let reply =
        open.handle(&Method::GET, "/api/access/session", &HeaderMap::new(), LOCAL, none, &mut out).await.unwrap();
    assert_eq!(&reply.body[..], b"{\"open\":true}");
}

/// Posts a site key from `remote`, with the address a proxy reports if any, and returns the
/// status and the seconds to wait.
async fn sign_in(
    gate: &SiteAccess,
    remote: IpAddr,
    forwarded: Option<&str>,
    key: &'static [u8],
) -> (u16, Option<String>) {
    let mut headers = HeaderMap::new();
    headers.insert("X-Private-Square", HeaderValue::from_static("1"));
    if let Some(address) = forwarded {
        headers.insert("X-Real-IP", HeaderValue::from_str(address).unwrap());
    }
    let mut out = HeaderMap::new();
    let read = move |_| async move { Ok::<_, Error>(Bytes::from_static(key)) };
    let status = match gate.handle(&Method::POST, "/api/access/password", &headers, remote, read, &mut out).await {
        Ok(reply) => reply.status,
        Err(Error::Fail(failure)) => failure.status,
        Err(Error::Abort(reason)) => panic!("{reason}"),
    };
    (status, out.get("Retry-After").map(|v| v.to_str().unwrap().to_owned()))
}

/// Failed sign-ins are limited per client address and for the whole site, within a minute.
#[tokio::test(flavor = "multi_thread")]
async fn failed_sign_ins_are_limited() {
    let clock = Arc::new(AtomicI64::new(1000));
    let source = clock.clone();
    let time: private_square::relay::Clock = Arc::new(move || source.load(Ordering::SeqCst));
    let gate = Arc::new(SiteAccess::new(Some("mango-lime-orange"), time.clone(), false).unwrap());
    let v4 = |n: u32| IpAddr::V4(Ipv4Addr::from(0xC000_0200 + n));
    // Attempts made at once all count: the delay of one does not hide it from the next.
    let wrong: Vec<_> = (0..MAX_FAILED_SIGN_INS + 5)
        .map(|_| {
            let gate = gate.clone();
            tokio::spawn(async move { sign_in(&gate, v4(1), None, b"wrong").await.0 })
        })
        .collect();
    let mut statuses = Vec::new();
    for attempt in wrong {
        statuses.push(attempt.await.unwrap());
    }
    assert_eq!(statuses.iter().filter(|s| **s == 401).count(), MAX_FAILED_SIGN_INS);
    assert_eq!(statuses.iter().filter(|s| **s == 429).count(), 5);
    // The address now waits, also with the right key; other addresses sign in.
    clock.fetch_add(20, Ordering::SeqCst);
    assert_eq!(sign_in(&gate, v4(1), None, b"mango-lime-orange").await, (429, Some("40".into())));
    assert_eq!(sign_in(&gate, v4(2), None, b"mango-lime-orange").await, (204, None));
    // A forwarded address is not believed unless the relay runs behind its own proxy.
    assert_eq!(sign_in(&gate, v4(1), Some("192.0.2.77"), b"mango-lime-orange").await.0, 429);
    clock.fetch_add(FAILED_SIGN_IN_WINDOW - 20, Ordering::SeqCst);
    assert_eq!(sign_in(&gate, v4(1), None, b"mango-lime-orange").await, (204, None));

    // Behind the relay's proxy the reported address counts, and an IPv6 network counts as one.
    let proxied = Arc::new(SiteAccess::new(Some("mango-lime-orange"), time.clone(), true).unwrap());
    let home = |host: u16| IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 1, 2, 0, 0, 0, host)).to_string();
    let attempts: Vec<_> = (0..MAX_FAILED_SIGN_INS as u16)
        .map(|n| {
            let (gate, address) = (proxied.clone(), home(n));
            tokio::spawn(async move { sign_in(&gate, LOCAL, Some(&address), b"wrong").await.0 })
        })
        .collect();
    for attempt in attempts {
        assert_eq!(attempt.await.unwrap(), 401);
    }
    assert_eq!(sign_in(&proxied, LOCAL, Some(&home(999)), b"mango-lime-orange").await.0, 429);
    assert_eq!(sign_in(&proxied, LOCAL, Some("2001:db8:1:3::1"), b"mango-lime-orange").await.0, 204);

    // Many addresses together reach the limit of the site; then everyone waits for the minute.
    let site = Arc::new(SiteAccess::new(Some("mango-lime-orange"), time, false).unwrap());
    let crowd: Vec<_> = (0..MAX_FAILED_SIGN_INS_SITE as u32)
        .map(|n| {
            let gate = site.clone();
            tokio::spawn(async move { sign_in(&gate, v4(1000 + n), None, b"wrong").await.0 })
        })
        .collect();
    for attempt in crowd {
        assert_eq!(attempt.await.unwrap(), 401);
    }
    assert_eq!(sign_in(&site, v4(5), None, b"mango-lime-orange").await, (429, Some(FAILED_SIGN_IN_WINDOW.to_string())));
    clock.fetch_add(FAILED_SIGN_IN_WINDOW, Ordering::SeqCst);
    assert_eq!(sign_in(&site, v4(5), None, b"mango-lime-orange").await, (204, None));
}

#[tokio::test]
async fn sign_in_limit() {
    assert_eq!(max_sign_ins(None), Ok(16_384));
    assert_eq!(max_sign_ins(Some("")), Ok(MAX_SIGN_INS));
    assert_eq!(max_sign_ins(Some("3")), Ok(3));
    for bad in ["0", "-1", "x", "1.5", " 3"] {
        assert!(max_sign_ins(Some(bad)).unwrap_err().contains("PS_MAX_SIGN_INS"), "{bad:?}");
    }

    // The default holds MAX_SIGN_INS sign-ins, then refuses the next.
    let gate = SiteAccess::new(Some("mango-lime-orange"), Arc::new(|| 0), false).unwrap();
    for _ in 0..MAX_SIGN_INS {
        gate.password(b"mango-lime-orange", false).await.unwrap();
    }
    assert_eq!(gate.password(b"mango-lime-orange", false).await.unwrap_err().status, 503);

    // A custom limit is enforced. A sign-out or an expiry frees a place.
    let clock = Arc::new(AtomicI64::new(1000));
    let source = clock.clone();
    let time: private_square::relay::Clock = Arc::new(move || source.load(Ordering::SeqCst));
    let gate = SiteAccess::new(Some("mango-lime-orange"), time, false).unwrap().with_max_sign_ins(3);
    let first = gate.password(b"mango-lime-orange", false).await.unwrap();
    gate.password(b"mango-lime-orange", false).await.unwrap();
    clock.fetch_add(SESSION_SECONDS / 2, Ordering::SeqCst);
    let third = gate.password(b"mango-lime-orange", false).await.unwrap();
    let full = gate.password(b"mango-lime-orange", false).await.unwrap_err();
    assert_eq!((full.status, full.message), (503, "Site sessions are full. Try again later."));
    gate.logout(&third);
    gate.password(b"mango-lime-orange", false).await.unwrap();
    assert_eq!(gate.password(b"mango-lime-orange", false).await.unwrap_err().status, 503);
    clock.fetch_add(SESSION_SECONDS / 2, Ordering::SeqCst);
    gate.cleanup();
    assert!(!gate.signed_in(&first));
    gate.password(b"mango-lime-orange", false).await.unwrap();
    gate.password(b"mango-lime-orange", false).await.unwrap();
    assert_eq!(gate.password(b"mango-lime-orange", false).await.unwrap_err().status, 503);
}
