//! Process-local site credentials. Room keys and room sessions are handled by the relay.

use crate::body::header;
use crate::failure::{Error, Failure, Result, require};
use crate::ids;
use crate::relay::{Clock, RoomGrant, constant_time_eq};
use crate::wire::{Reply, Rooms};
use bytes::Bytes;
use hyper::header::{COOKIE, HeaderValue, RETRY_AFTER, SET_COOKIE};
use hyper::{HeaderMap, Method};
use ring::digest;
use std::collections::HashMap;
use std::future::Future;
use std::net::IpAddr;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::sync::watch;

pub const SESSION_SECONDS: i64 = 12 * 60 * 60;
pub const MAX_SESSION_SECONDS: i64 = 7 * 24 * 60 * 60;
const INVITE_SECONDS: i64 = 15 * 60;
const MAX_INVITES: usize = 4096;
const MAX_INVITES_PER_SESSION: usize = 32;
const INVALID_INVITE: Failure = Failure::new(401, "Site invite invalid, expired or already used.");
pub const MAX_PASSWORD_BYTES: usize = 1024;
const COOKIE_NAME: &str = "__Host-private-square";
/// Site sign-ins kept at once by default; see `PS_MAX_SIGN_INS`. Each costs a few hundred bytes.
pub const MAX_SIGN_INS: usize = 16_384;
const FAILED_SIGN_IN_DELAY: Duration = Duration::from_millis(350);
/// Failed sign-ins are counted over this many seconds.
pub const FAILED_SIGN_IN_WINDOW: i64 = 60;
/// Failed sign-ins that one client address may make in a window before it has to wait.
pub const MAX_FAILED_SIGN_INS: usize = 10;
/// Failed sign-ins from all addresses together in a window before every sign-in has to wait.
pub const MAX_FAILED_SIGN_INS_SITE: usize = 300;
const SIGN_IN: Failure = Failure::coded(401, "Sign in to private-square.", "site_sign_in_required");
const INCORRECT_KEY: Failure = Failure::coded(401, "Incorrect site key.", "site_key_incorrect");
const TOO_MANY_SIGN_INS: Failure = Failure::new(429, "Too many failed sign-ins. Try again in a minute.");

/// Failed sign-ins in the current window, in total and by client address. The window starts
/// anew when it has passed, so this holds at most [`MAX_FAILED_SIGN_INS_SITE`] addresses.
#[derive(Default)]
struct FailedSignIns {
    since: i64,
    total: usize,
    clients: HashMap<IpAddr, usize>,
}

/// The address that failed sign-ins are counted for: an IPv4 address, or the /64 network of
/// an IPv6 address, which is what one subscriber usually has.
fn client_network(address: IpAddr) -> IpAddr {
    match address.to_canonical() {
        IpAddr::V6(v6) => IpAddr::V6((u128::from(v6) & !u128::from(u64::MAX)).into()),
        v4 => v4,
    }
}

/// Reads a `PS_MAX_SIGN_INS` value: a positive whole number, or unset or empty for
/// [`MAX_SIGN_INS`]. An open site has no sign-ins, so there it has no effect.
pub fn max_sign_ins(value: Option<&str>) -> Result<usize, String> {
    match value.filter(|v| !v.is_empty()) {
        None => Ok(MAX_SIGN_INS),
        Some(v) => {
            v.parse().ok().filter(|&n: &usize| n > 0).ok_or("PS_MAX_SIGN_INS must be a positive whole number.".into())
        }
    }
}

struct Session {
    guest: bool,
    room: Option<RoomGrant>,
    remembered: bool,
    deadline: i64,
    token: String,
    cookie_value: String,
    expires: i64,
    cookie_expires: i64,
}

struct Invite {
    issuer: String,
    expires: i64,
    room: Option<RoomGrant>,
}

/// One lock makes issuing a guest session and consuming its pass atomic with sign-out and revocation.
#[derive(Default)]
struct AccessState {
    sessions: HashMap<String, Session>,
    invites: HashMap<[u8; 32], Invite>,
}

pub struct SiteAccess {
    password_hash: Option<[u8; 32]>,
    room_invites: Option<Arc<Rooms>>,
    /// Seconds on a monotonic clock.
    clock: Clock,
    /// Trust `X-Real-IP` from the proxy in front of an internal HTTP relay.
    forwarded: bool,
    state: Mutex<AccessState>,
    /// Sign-ins kept at once. A new sign-in is refused while this many are live.
    max_sessions: usize,
    failed: Mutex<FailedSignIns>,
    /// Counts sign-outs, so open WebSockets recheck their site session at once.
    signed_out: watch::Sender<u64>,
}

fn hash(value: &[u8]) -> [u8; 32] {
    let mut out = [0; 32];
    out.copy_from_slice(digest::digest(&digest::SHA256, value).as_ref());
    out
}

fn cookie(headers: &HeaderMap) -> String {
    let prefix = format!("{COOKIE_NAME}=");
    headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|line| line.to_str().ok())
        .flat_map(|line| line.split(';'))
        .map(str::trim)
        .find_map(|item| item.strip_prefix(&prefix))
        .unwrap_or("")
        .to_owned()
}

fn token_of(value: &str) -> &str {
    value.split_once('.').map_or(value, |(token, _)| token)
}

fn set_cookie(out: &mut HeaderMap, token: &str, seconds: Option<i64>) {
    let mut value = format!("{COOKIE_NAME}={token}; Path=/; HttpOnly; Secure; SameSite=Strict");
    if let Some(seconds) = seconds {
        value.push_str(&format!("; Max-Age={seconds}"));
    }
    if let Ok(value) = HeaderValue::from_str(&value) {
        out.append(SET_COOKIE, value);
    }
}

impl SiteAccess {
    /// Reads `PS_SITE_KEY`, `PS_MAX_SIGN_INS` and `PS_INTERNAL_HTTP`.
    pub fn configured() -> Result<Self, String> {
        let key = match std::env::var_os("PS_SITE_KEY") {
            None => None,
            Some(value) => Some(value.into_string().map_err(|_| Self::KEY_RULE.to_owned())?),
        };
        let start = Instant::now();
        let forwarded = std::env::var("PS_INTERNAL_HTTP").is_ok_and(|v| v == "1");
        let max = max_sign_ins(std::env::var("PS_MAX_SIGN_INS").ok().as_deref())?;
        Ok(Self::new(key.as_deref(), Arc::new(move || start.elapsed().as_secs() as i64), forwarded)?
            .with_max_sign_ins(max))
    }

    /// Keeps at most `max` site sign-ins at once instead of [`MAX_SIGN_INS`].
    pub fn with_max_sign_ins(mut self, max: usize) -> Self {
        self.max_sessions = max;
        self
    }

    const KEY_RULE: &str = "PS_SITE_KEY must contain at most 1024 visible ASCII characters, with spaces only between them, \
                            or be empty for open access.";

    /// Visible ASCII and inner spaces: the same bytes on every keyboard and device, with no
    /// Unicode normalization. The browser trims the key, so it cannot start or end with a space.
    fn valid_key(key: &str) -> bool {
        key.len() <= MAX_PASSWORD_BYTES
            && key.bytes().all(|c| (b' '..=b'~').contains(&c))
            && !key.starts_with(' ')
            && !key.ends_with(' ')
    }

    pub fn new(password: Option<&str>, clock: Clock, forwarded: bool) -> Result<Self, String> {
        let site_key = password.filter(|p| !p.is_empty());
        if let Some(key) = site_key
            && !Self::valid_key(key)
        {
            return Err(Self::KEY_RULE.to_owned());
        }
        let password_hash = site_key.map(|k| hash(k.as_bytes()));
        Ok(Self {
            password_hash,
            room_invites: None,
            clock,
            forwarded,
            state: Mutex::default(),
            max_sessions: MAX_SIGN_INS,
            failed: Mutex::default(),
            signed_out: watch::Sender::new(0),
        })
    }

    fn lock(&self) -> MutexGuard<'_, AccessState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn now(&self) -> i64 {
        (self.clock)()
    }

    pub fn open(&self) -> bool {
        self.password_hash.is_none()
    }

    pub fn with_room_invites(mut self, rooms: Arc<Rooms>) -> Result<Self, String> {
        if self.open() {
            return Err("PS_ROOM_INVITES_ONLY=1 requires PS_SITE_KEY.".into());
        }
        self.room_invites = Some(rooms);
        Ok(self)
    }

    pub(crate) fn room_invites_only(&self) -> bool {
        self.room_invites.is_some()
    }

    pub(crate) fn guest_room(&self, token: &str) -> Result<Option<RoomGrant>> {
        if !self.room_invites_only() {
            return Ok(None);
        }
        let state = self.lock();
        let session = state.sessions.get(token).filter(|s| s.expires > self.now()).ok_or(SIGN_IN)?;
        if session.guest { session.room.clone().map(Some).ok_or(SIGN_IN) } else { Ok(None) }
    }

    pub fn cleanup(&self) {
        let now = self.now();
        let mut state = self.lock();
        state.sessions.retain(|_, s| s.expires > now);
        state.invites.retain(|_, pass| pass.expires > now);
    }

    fn issue(&self, remembered: bool) -> Result<String> {
        self.issue_session(&mut self.lock(), remembered, false, None)
    }

    fn issue_session(
        &self,
        state: &mut AccessState,
        remembered: bool,
        guest: bool,
        room: Option<RoomGrant>,
    ) -> Result<String> {
        require(state.sessions.len() < self.max_sessions, 503, "Site sessions are full. Try again later.")?;
        let token = ids::session();
        let now = self.now();
        let session = Session {
            guest,
            room,
            remembered,
            deadline: now + if guest { SESSION_SECONDS } else { MAX_SESSION_SECONDS },
            token: token.clone(),
            cookie_value: token.clone(),
            expires: now + SESSION_SECONDS,
            cookie_expires: now + SESSION_SECONDS,
        };
        state.sessions.insert(token.clone(), session);
        Ok(token)
    }

    /// Only a site key sign-in may invite guests or request remote downloads.
    pub fn key_session(&self, token: &str) -> bool {
        self.lock().sessions.get(token).is_some_and(|s| !s.guest && s.expires > self.now())
    }

    fn invite(&self, issuer: String, id: Option<&str>) -> Result<String> {
        let room = if let Some(rooms) = &self.room_invites {
            require(self.key_session(&issuer), 403, "Sign in with the site key to invite guests.")?;
            let id = id.filter(|id| ids::valid(id, 16)).ok_or(Failure::new(403, "Invite guests from a room."))?;
            Some(rooms.relay.grant(id, &issuer)?)
        } else {
            None
        };
        let mut state = self.lock();
        let now = self.now();
        let session = state.sessions.get(&issuer).filter(|s| s.expires > now).ok_or(SIGN_IN)?;
        require(!session.guest, 403, "Sign in with the site key to invite guests.")?;
        let expires = (now + INVITE_SECONDS).min(session.expires);
        state.invites.retain(|_, pass| pass.expires > now);
        let count = state.invites.values().filter(|pass| pass.issuer == issuer).count();
        require(
            count < MAX_INVITES_PER_SESSION && state.invites.len() < MAX_INVITES,
            429,
            "Too many pending site invites. Revoke unused invites or try later.",
        )?;
        let token = ids::session();
        state.invites.insert(hash(token.as_bytes()), Invite { issuer, expires, room });
        Ok(token)
    }

    fn redeem(&self, candidate: &[u8]) -> Result<String> {
        let mut state = self.lock();
        let now = self.now();
        let key = hash(candidate);
        let pass = state.invites.get(&key).filter(|p| p.expires > now).ok_or(INVALID_INVITE)?;
        if !state.sessions.get(&pass.issuer).is_some_and(|s| s.expires > now) {
            return Err(INVALID_INVITE);
        }
        if pass.room.as_ref().is_some_and(|room| !room.active()) {
            return Err(INVALID_INVITE);
        }
        let room = pass.room.clone();
        let token = self.issue_session(&mut state, false, true, room)?;
        state.invites.remove(&key);
        Ok(token)
    }

    fn matches(&self, candidate: &[u8]) -> bool {
        self.password_hash.is_some_and(|expected| constant_time_eq(&expected, &hash(candidate)))
    }

    /// Checks a site key and starts a session. Failures are slowed down.
    pub async fn password(&self, candidate: &[u8], remembered: bool) -> Result<String> {
        if !self.matches(candidate) {
            tokio::time::sleep(FAILED_SIGN_IN_DELAY).await;
            return Err(INCORRECT_KEY);
        }
        self.issue(remembered)
    }

    /// Checks a key from `client`, unless too many sign-ins failed
    /// in the last minute: [`MAX_FAILED_SIGN_INS`] from this address or
    /// [`MAX_FAILED_SIGN_INS_SITE`] in total. Then the key is not judged at all, so waiting
    /// is the only way on, and `Err` carries the seconds to wait. A failure counts before its
    /// delay, so attempts made at once count as well.
    async fn check_key(&self, client: IpAddr, candidate: &[u8]) -> Result<(), (Failure, i64)> {
        let client = client_network(client);
        let matches = self.matches(candidate);
        {
            let now = self.now();
            let mut failed = self.failed.lock().unwrap_or_else(|e| e.into_inner());
            if now - failed.since >= FAILED_SIGN_IN_WINDOW {
                *failed = FailedSignIns { since: now, ..FailedSignIns::default() };
            }
            let by_client = failed.clients.get(&client).copied().unwrap_or(0);
            if failed.total >= MAX_FAILED_SIGN_INS_SITE || by_client >= MAX_FAILED_SIGN_INS {
                return Err((TOO_MANY_SIGN_INS, failed.since + FAILED_SIGN_IN_WINDOW - now));
            }
            if !matches {
                failed.total += 1;
                failed.clients.insert(client, by_client + 1);
            }
        }
        if !matches {
            tokio::time::sleep(FAILED_SIGN_IN_DELAY).await;
            return Err((INCORRECT_KEY, 0));
        }
        Ok(())
    }

    /// The client address of a request: the one the proxy in front of an internal HTTP relay
    /// reports, or the connection's own.
    fn client(&self, headers: &HeaderMap, remote: IpAddr) -> IpAddr {
        header(headers, "X-Real-IP").filter(|_| self.forwarded).and_then(|f| f.trim().parse().ok()).unwrap_or(remote)
    }

    /// The live site session that a request presents, if any. It records no activity.
    pub fn presented(&self, headers: &HeaderMap) -> Option<String> {
        let presented = cookie(headers);
        let token = token_of(&presented);
        let now = self.now();
        self.lock().sessions.get(token).filter(|s| s.expires > now).map(|s| s.token.clone())
    }

    pub fn logout(&self, token: &str) {
        let mut state = self.lock();
        if state.sessions.remove(token).is_some() {
            state.invites.retain(|_, pass| pass.issuer != token);
            self.signed_out.send_modify(|n| *n += 1);
        }
    }

    /// Changes whenever a site session is signed out.
    pub fn sign_outs(&self) -> watch::Receiver<u64> {
        self.signed_out.subscribe()
    }

    /// Checks that the principal of a connection that outlives its request, such as a
    /// WebSocket, still has a live site session, and records the activity as a request would.
    /// In open mode every principal passes.
    pub fn renew(&self, principal: &str) -> Result<()> {
        if self.open() {
            return Ok(());
        }
        let now = self.now();
        let mut state = self.lock();
        let s = state.sessions.get_mut(principal).filter(|s| s.expires > now).ok_or(SIGN_IN)?;
        s.expires = (now + SESSION_SECONDS).min(s.deadline);
        Ok(())
    }

    /// True while `principal` has a live site session, and always in open mode. Unlike
    /// [`SiteAccess::renew`], it records no activity.
    pub fn signed_in(&self, principal: &str) -> bool {
        let now = self.now();
        self.open() || self.lock().sessions.get(principal).is_some_and(|s| s.expires > now)
    }

    /// The identity that room creation and transfer limits apply to: the site session,
    /// or in open mode the client address.
    pub fn principal(&self, headers: &HeaderMap, remote: IpAddr, out: &mut HeaderMap) -> Result<String> {
        if !self.open() {
            return self.require_session(headers, out);
        }
        if let Some(forwarded) = header(headers, "X-Real-IP").filter(|f| self.forwarded && !f.trim().is_empty()) {
            return Ok(forwarded.to_owned());
        }
        Ok(remote.to_string())
    }

    /// Returns the session token. Activity extends a session, and a persistent cookie is
    /// renewed when half its lifetime remains.
    fn require_session(&self, headers: &HeaderMap, out: &mut HeaderMap) -> Result<String> {
        let presented = cookie(headers);
        let now = self.now();
        let mut state = self.lock();
        let Some(s) = state.sessions.get_mut(token_of(&presented)).filter(|s| s.expires > now) else {
            out.insert("X-Site-Access", HeaderValue::from_static("required"));
            return Err(SIGN_IN);
        };
        s.expires = (now + SESSION_SECONDS).min(s.deadline);
        if s.remembered && s.cookie_expires - now <= SESSION_SECONDS / 2 && s.cookie_expires < s.deadline {
            s.cookie_expires = s.expires;
            s.cookie_value = format!("{}.{}", s.token, s.cookie_expires);
        }
        // Reissue until the browser presents the renewal, including after a lost response.
        if s.remembered && presented != s.cookie_value {
            set_cookie(out, &s.cookie_value, Some(s.cookie_expires - now));
        }
        Ok(s.token.clone())
    }

    /// Handles `/api/access/...` for the connection from `remote`. `body` reads up to the
    /// given number of bytes plus one.
    pub async fn handle<F, B>(
        &self,
        method: &Method,
        path: &str,
        headers: &HeaderMap,
        remote: IpAddr,
        body: F,
        out: &mut HeaderMap,
    ) -> Result<Reply, Error>
    where
        F: FnOnce(usize) -> B,
        B: Future<Output = Result<Bytes, Error>>,
    {
        if path == "/api/access/session" && method == Method::GET {
            if self.room_invites_only() {
                out.insert("X-Private-Square-Room-Invites", HeaderValue::from_static("1"));
            }
            if !self.open() {
                let token = self.require_session(headers, out)?;
                if self.key_session(&token) {
                    out.insert("X-Private-Square-Invites", HeaderValue::from_static("1"));
                }
            }
            return Ok(Reply::json(format!("{{\"open\":{}}}", self.open())));
        }
        require(!self.open(), 404, "Site access is open.")?;
        require(method == Method::POST, 405, "Use POST.")?;
        // A cross-origin form cannot set this header. The server grants no cross-origin API access.
        require(header(headers, "X-Private-Square") == Some("1"), 403, "Same-origin request required.")?;
        match path {
            "/api/access/password" | "/api/access/check-key" => {
                // Check a retyped key for a reusable link without replacing the browser's session.
                let check_only = path == "/api/access/check-key";
                if check_only {
                    let issuer = self.require_session(headers, out)?;
                    require(self.key_session(&issuer), 403, "Sign in with the site key to invite guests.")?;
                }
                let mut candidate = body(MAX_PASSWORD_BYTES).await?.to_vec();
                require(candidate.len() <= MAX_PASSWORD_BYTES, 413, "Site key is too long.")?;
                let checked = self.check_key(self.client(headers, remote), &candidate).await;
                candidate.fill(0);
                checked.map_err(|(failure, wait)| {
                    if wait > 0 {
                        out.insert(RETRY_AFTER, HeaderValue::from(wait));
                    }
                    failure
                })?;
                if !check_only {
                    let remembered = header(headers, "X-Remember-Device") == Some("1");
                    let token = self.issue(remembered)?;
                    set_cookie(out, &token, remembered.then_some(SESSION_SECONDS));
                }
            }
            "/api/access/pass" => {
                let issuer = self.require_session(headers, out)?;
                let pass = self.invite(issuer, header(headers, "X-Invite-Room"))?;
                return Ok(Reply::new(200, "text/plain", pass));
            }
            "/api/access/redeem" => {
                let candidate = body(44).await?;
                let token = self.redeem(&candidate)?;
                set_cookie(out, &token, None);
            }
            "/api/access/revoke" => {
                let issuer = self.require_session(headers, out)?;
                self.lock().invites.retain(|_, pass| pass.issuer != issuer);
            }
            "/api/access/logout" => {
                self.logout(token_of(&cookie(headers)));
                set_cookie(out, "", Some(0));
            }
            _ => return Err(Failure::new(404, "Unknown access route.").into()),
        }
        Ok(Reply::no_content())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::relay::{Limits, Relay};
    use std::sync::atomic::{AtomicI64, Ordering};

    #[test]
    fn room_pass_is_bound_to_one_live_room_and_one_sign_in() {
        let rooms = Arc::new(Rooms::new(Relay::new(Limits::default())));
        let open = SiteAccess::new(None, Arc::new(|| 0), false).unwrap();
        assert!(open.with_room_invites(rooms.clone()).is_err());
        let site =
            SiteAccess::new(Some("test"), Arc::new(|| 0), false).unwrap().with_room_invites(rooms.clone()).unwrap();
        let host = site.issue(false).unwrap();
        let other = site.issue(false).unwrap();
        let id = ids::participant();
        let second = ids::participant();
        let proof = ids::session();
        let relay = &rooms.relay;
        let owner = relay.enter(&id, &proof, true, &host, "raw", None).unwrap();
        relay.enter(&second, &proof, true, &other, "raw", None).unwrap();
        assert!(site.invite(host.clone(), None).is_err());
        assert!(site.invite(other, Some(&id)).is_err());
        let pass = site.invite(host.clone(), Some(&id)).unwrap();
        let pending = site.invite(host.clone(), Some(&id)).unwrap();
        let guest = site.redeem(pass.as_bytes()).unwrap();
        assert!(site.redeem(pass.as_bytes()).is_err());
        assert!(!site.key_session(&guest));
        let grant = site.guest_room(&guest).unwrap().unwrap();
        let join = |room: &str| relay.join_invited(room, &proof, &guest, "raw", None, None, &grant);
        assert!(join(&second).is_err());
        let joined = join(&id).unwrap();
        assert!(site.invite(guest.clone(), Some(&id)).is_err());
        assert!(relay.check_principal(&id, &owner.token, &guest).is_err());
        relay.check_principal(&id, &joined.token, &guest).unwrap();
        relay.leave(&id, &joined.token).unwrap();
        relay.leave(&id, &owner.token).unwrap();
        relay.enter(&id, &proof, true, &host, "raw", None).unwrap();
        assert!(join(&id).is_err());
        assert!(site.redeem(pending.as_bytes()).is_err());
    }

    #[test]
    fn one_use_site_invites() {
        let clock = Arc::new(AtomicI64::new(0));
        let source = clock.clone();
        let site =
            SiteAccess::new(Some("mango-lime-orange"), Arc::new(move || source.load(Ordering::SeqCst)), false).unwrap();
        let owner = site.issue(false).unwrap();
        let pass = site.invite(owner.clone(), None).unwrap();
        assert!(ids::valid(&pass, 32));
        assert!(!site.matches(pass.as_bytes()));
        let guest = site.redeem(pass.as_bytes()).unwrap();
        assert!(site.signed_in(&guest));
        assert!(!site.key_session(&guest));
        assert!(site.invite(guest.clone(), None).is_err());
        assert!(site.redeem(pass.as_bytes()).is_err());
        let expired = site.invite(owner.clone(), None).unwrap();
        clock.store(INVITE_SECONDS, Ordering::SeqCst);
        assert!(site.redeem(expired.as_bytes()).is_err());
        site.renew(&guest).unwrap();
        let revoked = site.invite(owner.clone(), None).unwrap();
        site.logout(&owner);
        assert!(site.redeem(revoked.as_bytes()).is_err());
        clock.store(SESSION_SECONDS, Ordering::SeqCst);
        assert!(!site.signed_in(&guest));
    }

    #[test]
    fn pending_invites_are_bounded_and_retryable_when_sessions_are_full() {
        let site = SiteAccess::new(Some("mango-lime-orange"), Arc::new(|| 0), false).unwrap().with_max_sign_ins(2);
        let owner = site.issue(false).unwrap();
        let other = site.issue(false).unwrap();
        let pass = site.invite(owner.clone(), None).unwrap();
        for _ in 1..MAX_INVITES_PER_SESSION {
            site.invite(owner.clone(), None).unwrap();
        }
        assert_eq!(site.invite(owner, None).unwrap_err().status, 429);
        assert_eq!(site.redeem(pass.as_bytes()).unwrap_err().status, 503);
        site.logout(&other);
        site.redeem(pass.as_bytes()).unwrap();
    }
}
