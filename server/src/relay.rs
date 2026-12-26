//! The room core: rooms, members, bounded event buffers, long polls and the
//! demand-driven chunk exchange. It knows nothing about HTTP or wire formats;
//! every transport drives it through the same calls.
//!
//! Each room has its own lock. A shared index maps room IDs and session tokens to rooms,
//! so no request scans all rooms. Lock order: the index first, then one room; code that
//! holds a room lock never takes the index lock. Buffered events and chunk data are
//! charged to relay-wide memory budgets.

use crate::failure::{Failure, Result, require};
use crate::ids;
use crate::png::PngChannel;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bytes::Bytes;
use ring::hmac;
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::sync::atomic::{AtomicI64, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard, Weak};
use std::time::{Duration, Instant};
use tokio::sync::{oneshot, watch};

pub const CHUNK: i64 = 1024 * 1024;
pub const TEXT_LIMIT: usize = 64 * 1024;
/// The largest encrypted chat message. Clients allow 64 KiB of UTF-8 text; this also fits it
/// when JSON escapes every character as two bytes, plus the envelope's nonce, tag and field name.
pub const MESSAGE_LIMIT: usize = 132 * 1024;
const MINUTE_MS: i64 = 60_000;
const HOUR_MS: i64 = 60 * MINUTE_MS;
/// Total successful creations tracked in a rolling hour, across all creators.
const CREATION_HISTORY_LIMIT: usize = 65_536;
/// Keep recent expiry reasons for requests already in flight or clients reconnecting.
const EXPIRATION_HISTORY_LIMIT: usize = 16_384;
/// The largest encrypted file offer: a name, a size and, for an image, a preview of up to 12 KiB.
pub const OFFER_LIMIT: usize = 32 * 1024;
pub const FILE_TTL: i64 = 6 * 60 * 60 * 1000;
pub const SESSION_TTL: i64 = 90_000;
pub const EVENT_TTL: i64 = 120_000;
pub const SEND_RETRY_MS: i64 = 60_000;
const ACK_TTL: i64 = EVENT_TTL;
const ACK_BYTES: usize = 256;
const MAX_ACKS: usize = 2048;
const MAX_AUDIENCE: usize = 4096;
const MAX_SHARE_OPERATIONS: usize = 128;
const SHARE_OPERATION_BYTES: usize = 160;
pub const RECEIPT_LIMIT: usize = 256;
pub const PROFILE_LIMIT: usize = 512;
const MAX_PROFILES: usize = 1024;
/// XChaCha20-Poly1305 and AES-GCM carry two nonces and two tags.
pub const CHUNK_OVERHEAD: i64 = 24 + 16 + 12 + 16;
/// Chunk indices are 32-bit, which bounds a file at 2 PiB.
pub const MAX_CHUNKS: i64 = i32::MAX as i64 + 1;
const MAX_EVENTS: usize = 128;
const MAX_ROOM_EVENT_BYTES: usize = 2 * 1024 * 1024;
const BATCH_EVENTS: usize = 24;
/// A batch holds events up to this size, and always at least one event.
const BATCH_BYTES: usize = 256 * 1024;
const CHUNK_WAIT: Duration = Duration::from_secs(25);
/// A delivered chunk stays available this long for recipients that are close behind.
const CACHE_TTL: i64 = 15_000;
/// Offers outlive their sender's membership this long, so a sender that reconnects or reloads
/// its page can continue. A sender that leaves the room on purpose withdraws them at once.
pub const FILE_GRACE: i64 = 5 * 60 * 1000;
/// The largest encrypted checksum event. Its budget is set aside when the file is offered.
pub const DIGEST_LIMIT: usize = 256;
/// What one peer in a file's recipient list counts as in the event budget: its key of
/// 44 characters, its room member ID and the map entry.
pub const RECIPIENT_BYTES: usize = 160;

const SESSION_ENDED: Failure = Failure::coded(410, "Session ended. Join the room again.", "session_ended");
pub const ROOM_EXPIRED: Failure = Failure::coded(410, "This room has expired.", "room_expired");
const ROOM_FULL: Failure = Failure::coded(429, "The room is full.", "room_full");
const SITE_FULL: Failure = Failure::coded(429, "The relay is full.", "site_full");
const CREATOR_ACTIVE_LIMIT: Failure = Failure::coded(
    429,
    "You have reached the limit of open rooms you started. Leave one of them, or enter a room that someone else opened.",
    "creator_active_limit",
);
const CREATOR_HOURLY_LIMIT: Failure =
    Failure::coded(429, "You have reached the hourly limit for starting rooms.", "creator_hourly_limit");
const MESSAGE_QUOTA: Failure = Failure::coded(409, "This room has used all its messages.", "message_quota_reached");
/// The least time in milliseconds between two sweeps of all rooms that refused requests cause.
const LIMIT_SWEEP_INTERVAL: i64 = 1000;
pub const INCORRECT: Failure = Failure::new(403, "Room ID or secret is incorrect.");
pub const ROOM_NOT_OPEN: Failure = Failure::coded(404, "This room is not open.", "room_not_open");
const SECRET_MISMATCH: Failure =
    Failure::coded(403, "This room is open, but the secret does not match.", "secret_mismatch");
const WITHDRAWN: Failure = Failure::coded(404, "The file is no longer offered.", "offer_ended");
const SENDER_AWAY: Failure = Failure::coded(503, "Waiting for the sender to reconnect.", "sender_away");
const BUSY: Failure = Failure::coded(429, "Transfer slots are busy.", "transfer_busy");
pub const UPGRADE: Failure = Failure::coded(426, "Reload to use this version of Private Square.", "upgrade_required");
pub const SHUTTING_DOWN: Failure = Failure::coded(503, "The relay is shutting down.", "relay_shutting_down");
const FILE_TOO_LARGE: Failure = Failure::coded(413, "The file is larger than this relay allows.", "file_too_large");

/// Milliseconds on a monotonic clock. Tests substitute a controlled clock.
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// Capacity settings. The defaults are high; memory budgets bound the actual use.
#[derive(Clone, Debug)]
pub struct Limits {
    pub demo_mode: bool,
    pub max_rooms: usize,
    pub max_participants: usize,
    pub max_room_members: usize,
    /// Live rooms one site session, or one address in open mode, may have created.
    pub max_created_rooms: usize,
    pub max_created_rooms_per_hour: Option<usize>,
    pub room_lifetime_minutes: Option<i64>,
    pub max_room_messages: Option<i64>,
    pub max_message_bytes: usize,
    pub file_sharing: bool,
    pub max_room_files: usize,
    /// None for no limit beyond the 2 PiB chunk index range.
    pub max_file_size: Option<i64>,
    /// Buffered chat messages and file offers across all rooms.
    pub event_memory: usize,
    /// Chunk data held for delivery across all rooms. One room may use half.
    pub chunk_memory: usize,
    /// Chunk requests one member may have open at once. Advertised to clients.
    pub reader_window: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            demo_mode: false,
            max_rooms: 10_000,
            max_participants: 100_000,
            max_room_members: 1_024,
            max_created_rooms: 2,
            max_created_rooms_per_hour: None,
            room_lifetime_minutes: None,
            max_room_messages: None,
            max_message_bytes: MESSAGE_LIMIT,
            file_sharing: true,
            max_room_files: 1_024,
            max_file_size: None,
            event_memory: 64 << 20,
            chunk_memory: 160 << 20,
            reader_window: 16,
        }
    }
}

impl Limits {
    /// Reads the relay limits, with the demo preset supplying defaults when enabled.
    pub fn from_env() -> std::result::Result<Self, String> {
        Self::from_lookup(|name| std::env::var(name).ok())
    }

    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> std::result::Result<Self, String> {
        let value = |name: &str| get(name).filter(|v| !v.is_empty());
        let boolean = |name: &str, default: bool| match value(name).as_deref() {
            None => Ok(default),
            Some("0") => Ok(false),
            Some("1") => Ok(true),
            Some(_) => Err(format!("{name} must be 0 or 1.")),
        };
        let setting = |name: &str, default: usize| -> std::result::Result<usize, String> {
            match value(name) {
                None => Ok(default),
                Some(v) => v.parse().ok().filter(|&n| n > 0).ok_or(format!("{name} must be a positive whole number.")),
            }
        };
        let optional = |name: &str, default: Option<i64>, max: i64| match value(name).as_deref() {
            None => Ok(default),
            Some("unlimited") => Ok(None),
            Some(v) => v
                .parse::<i64>()
                .ok()
                .filter(|&n| (1..=max).contains(&n))
                .map(Some)
                .ok_or(format!("{name} must be a whole number from 1 to {max}, or unlimited.")),
        };
        let d = Self::default();
        let demo_mode = boolean("PS_DEMO_MODE", d.demo_mode)?;
        let max_message_bytes =
            setting("PS_MAX_MESSAGE_BYTES", if demo_mode { 10 * 1024 } else { d.max_message_bytes })?;
        if max_message_bytes > CHUNK as usize {
            return Err("PS_MAX_MESSAGE_BYTES must be at most 1048576.".into());
        }
        let mib = |name: &str, default: usize| -> std::result::Result<usize, String> {
            setting(name, default >> 20)?.checked_mul(1 << 20).ok_or(format!("{name} is too large."))
        };
        let max_file_size = match get("PS_MAX_FILE_SIZE").filter(|v| !v.is_empty()) {
            None => None,
            Some(v) => Some(
                v.parse::<i64>()
                    .ok()
                    .filter(|&n| n > 0)
                    .ok_or("PS_MAX_FILE_SIZE must be a positive number of bytes.")?,
            ),
        };
        let limits = Self {
            demo_mode,
            max_rooms: setting("PS_MAX_ROOMS", if demo_mode { 20 } else { d.max_rooms })?,
            max_participants: setting("PS_MAX_PARTICIPANTS", d.max_participants)?,
            max_room_members: setting("PS_MAX_ROOM_MEMBERS", if demo_mode { 3 } else { d.max_room_members })?,
            max_created_rooms: setting("PS_MAX_CREATED_ROOMS", if demo_mode { 5 } else { d.max_created_rooms })?,
            max_created_rooms_per_hour: optional(
                "PS_MAX_CREATED_ROOMS_PER_HOUR",
                demo_mode.then_some(5),
                CREATION_HISTORY_LIMIT as i64,
            )?
            .map(|n| n as usize),
            room_lifetime_minutes: optional("PS_ROOM_LIFETIME_MINUTES", demo_mode.then_some(15), i64::MAX / MINUTE_MS)?,
            max_room_messages: optional("PS_MAX_ROOM_MESSAGES", demo_mode.then_some(30), (1_i64 << 53) - 1)?,
            max_message_bytes,
            file_sharing: boolean("PS_FILE_SHARING", !demo_mode)?,
            max_room_files: setting("PS_MAX_ROOM_FILES", d.max_room_files)?,
            max_file_size,
            event_memory: mib("PS_EVENT_MEMORY_MIB", d.event_memory)?,
            chunk_memory: mib("PS_CHUNK_MEMORY_MIB", d.chunk_memory)?,
            reader_window: setting("PS_CHUNK_WINDOW", d.reader_window)?,
        };
        if limits.chunk_memory < 4 * (CHUNK + CHUNK_OVERHEAD) as usize {
            return Err("PS_CHUNK_MEMORY_MIB must be at least 5.".into());
        }
        Ok(limits)
    }

    /// The largest file this relay accepts.
    pub fn file_size_limit(&self) -> i64 {
        self.max_file_size.unwrap_or(i64::MAX).min(MAX_CHUNKS * CHUNK)
    }

    fn keep_room_acks(&self) -> bool {
        self.max_room_messages.is_some_and(|limit| limit <= MAX_ACKS as i64)
    }
}

/// How one participant's requests are encoded. Members of one room may use different
/// transports; the relay stores events and chunks in plain form and each member's transport
/// encodes them. A Raw membership may also use the WebSocket channel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Transport {
    Raw,
    Png,
}

impl Transport {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "raw" => Some(Self::Raw),
            "png" => Some(Self::Png),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Raw => "raw",
            Self::Png => "png",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Event {
    pub sequence: i64,
    pub sender: String,
    pub id: String,
    pub kind: &'static str,
    pub body: Bytes,
    at: i64,
    charge: Arc<Charge>,
    audience: Option<Arc<Recipients>>,
    target: Option<String>,
}

pub struct Joined {
    pub token: String,
    pub member: String,
    /// Where a new reader starts: the room's latest event.
    pub cursor: i64,
    pub text_count: i64,
    pub lifetime_remaining_ms: Option<i64>,
    pub messages_remaining: Option<i64>,
    pub resume_ticket: Option<String>,
    /// The oldest cursor this membership may poll from. A tab that replaces its live
    /// membership keeps the old one's, so it can continue from the last event it received.
    pub floor: i64,
    pub transport: Transport,
    pub channel: Option<Arc<PngChannel>>,
    /// The request created the room; nobody else was in it.
    pub created: bool,
    pub theme: Option<String>,
}

pub struct PngSession {
    pub room: String,
    pub channel: Arc<PngChannel>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Demand {
    pub file: String,
    pub index: i32,
    /// Identifies this request for the chunk. A sender that has delivered a demand skips it
    /// when a poll from before the delivery lists it again; a later request has a new serial.
    pub serial: u64,
}

#[derive(Debug)]
pub struct Batch {
    pub events: Vec<Event>,
    /// The member list, when presence changed since the poller's last batch. Otherwise empty,
    /// so a poll in a large room does not repeat a list the client already has.
    pub members: Vec<String>,
    pub roster: bool,
    pub profiles: Option<Vec<Arc<Profile>>>,
    pub presence: i64,
    pub cursor: i64,
    /// Total accepted texts through this batch's cursor, including expired texts.
    pub text_count: Option<i64>,
    /// The allowance at the time of this batch, even if more events are still queued.
    pub messages_remaining: Option<i64>,
    pub gap: bool,
    pub work: i64,
    pub demands: Vec<Demand>,
}

#[derive(Clone, Copy, Default)]
pub struct Features {
    pub audience: bool,
    pub receipts: bool,
    pub profiles: bool,
    pub text_replay: bool,
}

impl Features {
    pub const ALL: Self = Self { audience: true, receipts: true, profiles: true, text_replay: true };

    pub fn declared(header: &str) -> Self {
        let mut features = Self::default();
        for name in header.split(',').map(str::trim) {
            match name {
                "file-audience" => features.audience = true,
                "receipts" => features.receipts = true,
                "profiles" => features.profiles = true,
                "text-replay" => features.text_replay = true,
                _ => {}
            }
        }
        features
    }
}

#[derive(Debug)]
pub struct Profile {
    pub from: String,
    pub body: Bytes,
    _charge: Charge,
}

/// Relay-wide memory accounting.
#[derive(Debug, Default)]
struct Budget {
    events: AtomicUsize,
    chunks: AtomicUsize,
}

/// An event body charged to the relay-wide event budget. A file's offer and checksum are
/// held by their event and by the file; they stay charged until the last holder drops them.
#[derive(Debug)]
struct Charge {
    budget: Arc<Budget>,
    bytes: usize,
}

impl Charge {
    /// Charges `bytes` only if they fit `limit`, in one atomic step shared by all rooms.
    fn reserve(budget: &Arc<Budget>, bytes: usize, limit: usize) -> Option<Self> {
        let fits = |n: usize| (n + bytes <= limit).then_some(n + bytes);
        budget.events.try_update(Ordering::AcqRel, Ordering::Acquire, fits).ok()?;
        Some(Self { budget: budget.clone(), bytes })
    }
}

impl Drop for Charge {
    fn drop(&mut self) {
        self.budget.events.fetch_sub(self.bytes, Ordering::AcqRel);
    }
}

/// Chunk memory held for one upload, released when the last holder drops it: the
/// pending chunk, its short-lived cache entry and the responses still sending it.
pub struct Reservation {
    budget: Arc<Budget>,
    room: Arc<AtomicUsize>,
    bytes: usize,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.budget.chunks.fetch_sub(self.bytes, Ordering::Relaxed);
        self.room.fetch_sub(self.bytes, Ordering::Relaxed);
    }
}

/// An accepted chunk upload: the exact encrypted length and its memory reservation.
pub struct Upload {
    pub length: usize,
    reservation: Reservation,
}

/// A delivered chunk and the memory reservation it is counted against.
pub struct Delivery {
    pub bytes: Bytes,
    pub memory: Arc<Reservation>,
}

/// A guest may return to this instance only. A pass never keeps an empty room alive.
#[derive(Clone)]
pub(crate) struct RoomGrant(Weak<Mutex<Room>>);

impl RoomGrant {
    pub(crate) fn active(&self) -> bool {
        self.0.strong_count() != 0
    }
}

struct Room {
    proof: Vec<u8>,
    creator: String,
    theme: Option<String>,
    deadline: Option<i64>,
    max_messages: Option<i64>,
    /// Derives stable member IDs from peer identities, differently in every room.
    salt: [u8; 16],
    resume_key: hmac::Key,
    /// The live membership of each peer identity.
    peers: HashMap<String, String>,
    closed: bool,
    cursor: i64,
    text_count: i64,
    presence: i64,
    event_bytes: usize,
    chunk_bytes: Arc<AtomicUsize>,
    budget: Arc<Budget>,
    members: HashMap<String, Member>,
    events: VecDeque<Event>,
    message_acks: HashMap<String, MessageAck>,
    files: HashMap<String, Attachment>,
    /// The recipient list of the latest offer and the presence it was made at, while a file
    /// still holds it.
    offered_to: Option<(i64, Weak<Recipients>)>,
}

struct MessageAck {
    sender: String,
    digest: ring::digest::Digest,
    at: i64,
    _charge: Charge,
}

impl Room {
    fn expired(&self, now: i64) -> bool {
        self.deadline.is_some_and(|deadline| deadline <= now)
    }

    fn messages_remaining(&self) -> Option<i64> {
        self.max_messages.map(|max| max - self.text_count)
    }

    fn signal(&mut self) {
        self.members.values_mut().for_each(Member::signal);
    }

    fn fail_transfers(&mut self) {
        for f in self.files.values() {
            f.pending.values().for_each(|p| {
                p.settle(Slot::Failed);
            });
        }
    }
}

struct Member {
    protocol: u8,
    features: Features,
    profile: Option<Arc<Profile>>,
    id: String,
    /// The browser tab behind this membership. Offers and download rights belong to it, so
    /// they survive a new membership of the same tab after an expiry, rejoin or reload.
    peer: String,
    /// The site session, or in open mode the client address, that holds the membership.
    principal: String,
    joined: i64,
    /// A returning tab may read texts back to its original admission.
    text_floor: i64,
    channel: Option<Arc<PngChannel>>,
    seen: i64,
    downloads: usize,
    work: i64,
    parked: Option<(u64, oneshot::Sender<()>)>,
}

impl Member {
    /// Wakes the member's parked long poll, if any.
    fn signal(&mut self) {
        if let Some((_, wake)) = self.parked.take() {
            let _ = wake.send(());
        }
    }
}

#[derive(Clone)]
enum Slot {
    Waiting,
    Ready(Bytes, Arc<Reservation>),
    Failed,
}

/// One requested chunk, shared by every reader that asks for it before it arrives, and
/// kept briefly after delivery for readers that are close behind.
struct Pending {
    id: u64,
    slot: watch::Sender<Slot>,
    readers: usize,
    cached_until: Option<i64>,
}

impl Pending {
    fn waiting(&self) -> bool {
        matches!(*self.slot.borrow(), Slot::Waiting)
    }

    /// The first outcome wins, as with a future that completes once.
    fn settle(&self, outcome: Slot) -> bool {
        self.slot.send_if_modified(|slot| {
            let open = matches!(slot, Slot::Waiting);
            if open {
                *slot = outcome;
            }
            open
        })
    }
}

/// The peers that may read a file: the members present when it was offered. Offers made while
/// nobody joined or left share one list, and the list counts against the event budget for as
/// long as a file holds it.
#[derive(Debug)]
struct Recipients {
    peers: HashMap<String, String>,
    _charge: Charge,
}

struct ShareOperation {
    added: usize,
    total: usize,
    _charge: Charge,
}

pub struct FileStatus {
    pub size: i64,
    pub sender: bool,
    pub audience: Option<Vec<String>>,
}

struct Attachment {
    /// The sender's peer identity.
    owner: String,
    /// When the sender's last membership ended, while it has none.
    away_since: Option<i64>,
    size: i64,
    pending: HashMap<i32, Pending>,
    recipients: Option<Arc<Recipients>>,
    initial_recipients: Option<Arc<Recipients>>,
    /// The offer and checksum events, charged to the event budget while the file lives.
    offer: Option<(Bytes, Arc<Charge>)>,
    digest: Option<(Bytes, Arc<Charge>)>,
    /// Budget set aside with the offer for its checksum, so the checksum always fits.
    digest_space: Option<Charge>,
    share_operations: HashMap<String, ShareOperation>,
    expires: i64,
}

fn audience_ids(recipients: Option<&Arc<Recipients>>, owner: &str) -> Option<Vec<String>> {
    let recipients = recipients?;
    let mut ids: Vec<_> =
        recipients.peers.iter().filter(|(peer, _)| *peer != owner).map(|(_, id)| id.clone()).collect();
    ids.sort_unstable();
    Some(ids)
}

impl Attachment {
    /// Drops expired cached chunks, and the oldest ones beyond `keep`.
    fn evict_cache(&mut self, now: i64, keep: usize) {
        self.pending.retain(|_, p| p.cached_until.is_none_or(|until| until > now));
        let mut cached: Vec<(i64, i32)> =
            self.pending.iter().filter_map(|(&i, p)| p.cached_until.map(|until| (until, i))).collect();
        if cached.len() > keep {
            cached.sort_unstable();
            for (_, index) in &cached[..cached.len() - keep] {
                self.pending.remove(index);
            }
        }
    }
}

#[derive(Default)]
struct Index {
    rooms: HashMap<String, Arc<Mutex<Room>>>,
    creators: HashMap<String, usize>,
    sessions: HashMap<String, String>,
    deadlines: BTreeSet<(i64, String)>,
    expirations: Expirations,
    creations: Creations,
}

impl Index {
    fn remove_room(&mut self, id: &str, room: &mut Room) {
        room.closed = true;
        room.fail_transfers();
        room.signal();
        self.rooms.remove(id);
        if let Some(deadline) = room.deadline {
            self.deadlines.remove(&(deadline, id.to_owned()));
        }
        if let Some(count) = self.creators.get_mut(&room.creator) {
            *count -= 1;
            if *count == 0 {
                self.creators.remove(&room.creator);
            }
        }
    }
}

#[derive(Default)]
struct Expirations {
    // IDs of expired rooms and tokens of their PNG memberships have different lengths.
    by_id: HashMap<String, i64>,
    ordered: VecDeque<(String, i64)>,
}

impl Expirations {
    fn prune(&mut self, now: i64) {
        while self.ordered.front().is_some_and(|(_, time)| now - time >= SESSION_TTL)
            || self.ordered.len() > EXPIRATION_HISTORY_LIMIT
        {
            let (id, time) = self.ordered.pop_front().expect("an old expiration");
            if self.by_id.get(&id) == Some(&time) {
                self.by_id.remove(&id);
            }
        }
    }

    fn record(&mut self, id: String, now: i64) {
        self.by_id.insert(id.clone(), now);
        self.ordered.push_back((id, now));
        self.prune(now);
    }

    fn contains(&self, id: &str, now: i64) -> bool {
        self.by_id.get(id).is_some_and(|time| now - time < SESSION_TTL)
    }
}

#[derive(Default)]
struct Creations {
    ordered: VecDeque<(i64, Arc<str>)>,
    by_creator: HashMap<Arc<str>, VecDeque<i64>>,
}

impl Creations {
    fn prune(&mut self, now: i64) {
        while self.ordered.front().is_some_and(|(at, _)| now - at >= HOUR_MS) {
            let (_, creator) = self.ordered.pop_front().expect("an old creation");
            if let Some(times) = self.by_creator.get_mut(&creator) {
                times.pop_front();
                if times.is_empty() {
                    self.by_creator.remove(&creator);
                }
            }
        }
    }

    fn check(&self, principal: &str, limit: usize, now: i64) -> Result<()> {
        let retry = |at| ((HOUR_MS - (now - at) + 999) / 1000) as u32;
        if let Some(times) = self.by_creator.get(principal)
            && times.len() >= limit
        {
            return Err(CREATOR_HOURLY_LIMIT.retry_after(retry(times[0])));
        }
        if self.ordered.len() >= CREATION_HISTORY_LIMIT {
            return Err(Failure::coded(429, "The relay is handling too many new rooms. Try again later.", "site_full")
                .retry_after(retry(self.ordered[0].0)));
        }
        Ok(())
    }

    fn record(&mut self, principal: &str, now: i64) {
        let creator = self
            .by_creator
            .get_key_value(principal)
            .map_or_else(|| Arc::from(principal), |(creator, _)| creator.clone());
        self.by_creator.entry(creator.clone()).or_default().push_back(now);
        self.ordered.push_back((now, creator));
    }
}

pub struct Relay {
    limits: Limits,
    clock: Clock,
    index: RwLock<Index>,
    participants: AtomicUsize,
    budget: Arc<Budget>,
    serial: AtomicU64,
    /// When a refused request last swept all rooms.
    swept: AtomicI64,
    shutdown: watch::Sender<bool>,
}

impl Default for Relay {
    fn default() -> Self {
        Self::new(Limits::default())
    }
}

fn lock(room: &Mutex<Room>) -> MutexGuard<'_, Room> {
    room.lock().unwrap_or_else(|e| e.into_inner())
}

/// Checks that `token` is a live member of an open room.
fn member<'a>(room: &'a mut Room, token: &str, now: i64) -> Result<&'a mut Member> {
    if room.expired(now) {
        return Err(ROOM_EXPIRED);
    }
    if room.closed {
        return Err(SESSION_ENDED);
    }
    room.members.get_mut(token).filter(|m| now - m.seen < SESSION_TTL).ok_or(SESSION_ENDED)
}

/// Like [`member`], and records the member's activity.
fn touch(room: &mut Room, token: &str, now: i64) -> Result<()> {
    member(room, token, now)?.seen = now;
    Ok(())
}

/// The peer identity behind a live membership.
fn peer_of(room: &mut Room, token: &str, now: i64) -> Result<String> {
    Ok(member(room, token, now)?.peer.clone())
}

/// Removes a membership and wakes its parked poll.
fn remove_member(room: &mut Room, token: &str) -> Option<Member> {
    let mut member = room.members.remove(token)?;
    if room.peers.get(&member.peer).is_some_and(|t| t == token) {
        room.peers.remove(&member.peer);
    }
    member.signal();
    Some(member)
}

/// The session token of a peer's live membership.
fn online(room: &Room, peer: &str, now: i64) -> Option<String> {
    let token = room.peers.get(peer)?;
    room.members.get(token).filter(|m| now - m.seen < SESSION_TTL).map(|_| token.clone())
}

/// Stores only a hash of a tab's peer secret.
fn peer_key(secret: &str) -> String {
    ids::encode(ring::digest::digest(&ring::digest::SHA256, secret.as_bytes()).as_ref())
}

/// A peer's member ID in one room: stable across its memberships, unlinkable across rooms.
fn member_id(salt: &[u8], peer: &str) -> String {
    let mut context = ring::digest::Context::new(&ring::digest::SHA256);
    context.update(salt);
    context.update(peer.as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&context.finish().as_ref()[..16]);
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    ids::encode(&bytes)
}

fn fail_pending(f: &Attachment) {
    f.pending.values().for_each(|p| {
        p.settle(Slot::Failed);
    });
}

fn end_file(room: &mut Room, id: &str, now: i64) {
    let Some(file) = room.files.remove(id) else { return };
    fail_pending(&file);
    let (Some(audience), Some((_, charge))) = (file.recipients, file.offer) else { return };
    if !room.members.values().any(|m| m.features.audience && audience.peers.contains_key(&m.peer)) {
        return;
    }
    let Some(sender) = audience.peers.get(&file.owner).cloned() else { return };
    push_event(
        room,
        Event {
            sequence: 0,
            sender,
            id: id.to_owned(),
            kind: "withdraw",
            body: Bytes::new(),
            at: now,
            charge,
            audience: Some(audience),
            target: None,
        },
    );
}

fn end_offers(room: &mut Room, peer: &str, now: i64) {
    let ended: Vec<_> = room.files.iter().filter(|(_, file)| file.owner == peer).map(|(id, _)| id.clone()).collect();
    for id in ended {
        end_file(room, &id, now);
    }
}

/// Drops events beyond the room's count, size and age limits. The relay-wide budget is
/// kept when events are admitted, in [`reserve_events`].
fn trim(room: &mut Room, time: i64) {
    while let Some(first) = room.events.front() {
        if room.events.len() <= MAX_EVENTS && room.event_bytes <= MAX_ROOM_EVENT_BYTES && time - first.at < EVENT_TTL {
            break;
        }
        // The budget is released with the event's charge, unless its file still holds it.
        if let Some(event) = room.events.pop_front() {
            room.event_bytes -= event.body.len();
        }
    }
}

fn file<'a>(files: &'a mut HashMap<String, Attachment>, id: &str, now: i64) -> Result<&'a mut Attachment> {
    match files.get_mut(id) {
        Some(f) if f.expires > now => Ok(f),
        _ => Err(Failure::coded(404, "File has expired or is unavailable.", "offer_ended")),
    }
}

fn chunk_length(f: &Attachment, index: i32) -> Result<i64> {
    let offset = index as i64 * CHUNK;
    require(index >= 0 && offset < f.size.max(1), 404, "Chunk is unavailable.")?;
    Ok(CHUNK.min(f.size - offset) + CHUNK_OVERHEAD)
}

/// Buffers an event charged with `charge` and returns the event's charge. An idempotent
/// retry returns the first event's charge and releases the new one.
#[allow(clippy::too_many_arguments)]
fn append(
    room: &mut Room,
    token: &str,
    id: &str,
    kind: &'static str,
    body: Bytes,
    charge: Charge,
    time: i64,
    audience: Option<Arc<Recipients>>,
) -> Result<Arc<Charge>> {
    let member = room.members.get(token).map(|m| m.id.clone()).ok_or(SESSION_ENDED)?;
    if let Some(event) = room.events.iter().find(|e| e.id == id && e.kind == kind) {
        // An idempotent retry of the same event is accepted once.
        require(event.sender == member && event.body == body, 409, "Event ID already used.")?;
        return Ok(event.charge.clone());
    }
    // A file's offer and checksum share its ID; other senders cannot reuse it.
    require(room.events.iter().all(|e| e.id != id || e.sender == member), 409, "Event ID already used.")?;
    let charge = Arc::new(charge);
    let event = Event {
        sequence: 0,
        sender: member,
        id: id.to_owned(),
        kind,
        body,
        at: time,
        charge: charge.clone(),
        audience,
        target: None,
    };
    push_event(room, event);
    Ok(charge)
}

fn push_event(room: &mut Room, mut event: Event) {
    room.cursor += 1;
    if event.kind == "text" {
        room.text_count += 1;
    }
    room.event_bytes += event.body.len();
    event.sequence = room.cursor;
    let time = event.at;
    room.events.push_back(event);
    trim(room, time);
    room.signal();
}

/// Reserves event budget for a new event, which keeps every buffered event, offer and
/// checksum within it. The room's older events make way if needed; those of other rooms and
/// live files' offers and checksums do not.
fn reserve_events(room: &mut Room, bytes: usize, time: i64, limits: &Limits) -> Result<Charge> {
    trim(room, time);
    loop {
        if let Some(charge) = Charge::reserve(&room.budget, bytes, limits.event_memory) {
            return Ok(charge);
        }
        let Some(event) = room.events.pop_front() else {
            return Err(Failure::new(429, "The relay's message memory is full. Try again later."));
        };
        room.event_bytes -= event.body.len();
    }
}

/// The recipient list for a file offered now: the one of the room's latest offer if nobody
/// joined or left since, or a new one charged to the event budget.
fn recipients(room: &mut Room, time: i64, limits: &Limits) -> Result<Arc<Recipients>> {
    let shared = room
        .offered_to
        .as_ref()
        .filter(|(presence, _)| *presence == room.presence)
        .and_then(|(_, list)| list.upgrade())
        .filter(|_| room.members.values().all(|m| time - m.seen < SESSION_TTL));
    if let Some(list) = shared {
        return Ok(list);
    }
    let peers: HashMap<_, _> =
        room.members.values().filter(|m| time - m.seen < SESSION_TTL).map(|m| (m.peer.clone(), m.id.clone())).collect();
    require(peers.len() <= MAX_AUDIENCE, 429, "Too many people in this file's audience.")?;
    let charge = reserve_events(room, peers.len() * RECIPIENT_BYTES, time, limits)?;
    let list = Arc::new(Recipients { peers, _charge: charge });
    room.offered_to = Some((room.presence, Arc::downgrade(&list)));
    Ok(list)
}

fn batch(room: &mut Room, token: &str, after: i64, presence: i64, now: i64) -> Batch {
    trim(room, now);
    let floor = room.events.front().map_or(room.cursor, |e| e.sequence - 1);
    let mut events = Vec::new();
    let mut bytes = 0;
    let mut cursor = after;
    let viewer = room.members.get(token);
    let peer = viewer.map(|m| m.peer.clone()).unwrap_or_default();
    let features = viewer.map_or_else(Features::default, |m| m.features);
    let joined = viewer.map_or(room.cursor, |m| m.joined);
    for event in room.events.iter().filter(|e| e.sequence > after) {
        let capable = match event.kind {
            "receipt" => features.receipts,
            "withdraw" => features.audience,
            _ => true,
        };
        let visible = capable
            && (event.sequence > joined || event.kind == "text")
            && event.audience.as_ref().is_none_or(|audience| audience.peers.contains_key(&peer))
            && event.target.as_ref().is_none_or(|target| target == &peer);
        if !visible {
            cursor = event.sequence;
            continue;
        }
        if events.len() == BATCH_EVENTS || (!events.is_empty() && bytes + event.body.len() > BATCH_BYTES) {
            break;
        }
        bytes += event.body.len();
        cursor = event.sequence;
        events.push(event.clone());
    }
    let cursor = cursor.max(floor);
    let text_count = features.text_replay.then(|| {
        let later = room.events.iter().rev().take_while(|e| e.sequence > cursor);
        room.text_count - later.filter(|e| e.kind == "text").count() as i64
    });
    let mut demands: Vec<Demand> = room
        .files
        .iter()
        .filter(|(_, f)| f.owner == peer)
        .flat_map(|(id, f)| {
            f.pending.iter().filter(|(_, p)| p.waiting()).map(|(&index, p)| Demand {
                file: id.clone(),
                index,
                serial: p.id,
            })
        })
        .collect();
    // Senders upload in this order, oldest data first.
    demands.sort_unstable_by(|a, b| (&a.file, a.index).cmp(&(&b.file, b.index)));
    let roster = presence != room.presence;
    let mut members: Vec<String> = Vec::new();
    if roster {
        members = room.members.values().map(|m| m.id.clone()).collect();
        members.sort_unstable();
    }
    let profiles =
        (roster && features.profiles).then(|| room.members.values().filter_map(|m| m.profile.clone()).collect());
    Batch {
        events,
        members,
        roster,
        profiles,
        presence: room.presence,
        cursor,
        text_count,
        messages_remaining: room.messages_remaining(),
        gap: after < floor,
        work: room.members.get(token).map_or(0, |m| m.work),
        demands,
    }
}

/// Removes expired members, offers, cached chunks and events. Returns the removed tokens.
fn expire(room: &mut Room, time: i64, limits: &Limits) -> Vec<String> {
    let removed: Vec<String> =
        room.members.iter().filter(|(_, m)| time - m.seen >= SESSION_TTL).map(|(t, _)| t.clone()).collect();
    for token in &removed {
        remove_member(room, token);
    }
    if !removed.is_empty() {
        room.presence += 1;
        room.signal();
    }
    let mut ended = Vec::new();
    for (id, f) in &mut room.files {
        let peers = &room.peers;
        if peers.contains_key(&f.owner) {
            f.away_since = None;
        } else {
            f.away_since.get_or_insert(time);
        }
        let live = f.expires > time && f.away_since.is_none_or(|since| time - since < FILE_GRACE);
        if live {
            f.evict_cache(time, limits.reader_window * 2);
        } else {
            ended.push(id.clone());
        }
    }
    for id in ended {
        end_file(room, &id, time);
    }
    trim(room, time);
    if !limits.keep_room_acks() {
        room.message_acks.retain(|_, ack| time - ack.at < ACK_TTL);
    }
    removed
}

impl Relay {
    pub fn new(limits: Limits) -> Self {
        let start = Instant::now();
        Self::with_clock(limits, Arc::new(move || start.elapsed().as_millis() as i64))
    }

    pub fn with_clock(limits: Limits, clock: Clock) -> Self {
        Self {
            limits,
            clock,
            index: RwLock::default(),
            participants: AtomicUsize::new(0),
            budget: Arc::default(),
            serial: AtomicU64::new(0),
            swept: AtomicI64::new(i64::MIN),
            shutdown: watch::channel(false).0,
        }
    }

    pub fn limits(&self) -> &Limits {
        &self.limits
    }

    pub fn stop(&self) {
        self.shutdown.send_replace(true);
    }

    pub fn stopping(&self) -> bool {
        *self.shutdown.borrow()
    }

    pub async fn stopped(&self) {
        let mut shutdown = self.shutdown.subscribe();
        let _ = shutdown.wait_for(|stopped| *stopped).await;
    }

    fn now(&self) -> i64 {
        (self.clock)()
    }

    fn next(&self) -> u64 {
        self.serial.fetch_add(1, Ordering::Relaxed) + 1
    }

    fn read_index(&self) -> RwLockReadGuard<'_, Index> {
        self.index.read().unwrap_or_else(|e| e.into_inner())
    }

    fn write_index(&self) -> RwLockWriteGuard<'_, Index> {
        self.index.write().unwrap_or_else(|e| e.into_inner())
    }

    fn session_room(&self, id: &str) -> Result<Arc<Mutex<Room>>> {
        let index = self.read_index();
        index
            .rooms
            .get(id)
            .cloned()
            .ok_or_else(|| if index.expirations.contains(id, self.now()) { ROOM_EXPIRED } else { SESSION_ENDED })
    }

    fn expire_rooms(&self, index: &mut Index, now: i64) {
        index.expirations.prune(now);
        while let Some((_, id)) = index.deadlines.first().filter(|(deadline, _)| *deadline <= now) {
            let id = id.clone();
            let cell = index.rooms[&id].clone();
            let mut room = lock(&cell);
            index.remove_room(&id, &mut room);
            self.participants.fetch_sub(room.members.len(), Ordering::AcqRel);
            for (token, member) in room.members.drain() {
                index.sessions.remove(&token);
                if member.channel.is_some() {
                    index.expirations.record(token, now);
                }
            }
            index.expirations.record(id, now);
        }
    }

    /// Counts one more participant if the relay has room for one.
    fn admit_participant(&self) -> Result<()> {
        let max = self.limits.max_participants;
        self.participants
            .try_update(Ordering::AcqRel, Ordering::Acquire, |n| (n < max).then_some(n + 1))
            .map(drop)
            .map_err(|_| Failure::new(429, "The relay participant limit has been reached."))
    }

    /// Forgets the sessions of members that left or expired.
    fn forget(&self, tokens: &[String]) {
        if tokens.is_empty() {
            return;
        }
        self.participants.fetch_sub(tokens.len(), Ordering::AcqRel);
        let mut index = self.write_index();
        for token in tokens {
            index.sessions.remove(token);
        }
    }

    /// Removes the room if it has no members left.
    fn close_if_empty(&self, id: &str) {
        let mut index = self.write_index();
        let Some(cell) = index.rooms.get(id).cloned() else { return };
        let mut room = lock(&cell);
        if !room.members.is_empty() {
            return;
        }
        index.remove_room(id, &mut room);
    }

    fn channel(transport: Transport, client_key: Option<&str>) -> Result<Option<Arc<PngChannel>>> {
        Ok(match transport {
            Transport::Png => Some(Arc::new(PngChannel::negotiate(client_key)?)),
            Transport::Raw => None,
        })
    }

    /// Adds a membership. A peer's previous membership in the room, such as one from before a
    /// page reload, is replaced; its token is returned for the caller to forget.
    fn admit(
        room: &mut Room,
        token: &str,
        channel: Option<Arc<PngChannel>>,
        now: i64,
        peer: Option<&str>,
        principal: &str,
    ) -> (Joined, Option<String>) {
        let (peer, id) = match peer {
            Some(secret) => {
                let key = peer_key(secret);
                let id = member_id(&room.salt, &key);
                (key, id)
            }
            None => (token.to_owned(), ids::participant()),
        };
        let replaced = room.peers.get(&peer).cloned();
        let old = replaced.as_ref().and_then(|token| remove_member(room, token));
        let floor = old.as_ref().map_or(room.cursor, |m| m.joined);
        let text_floor = old.as_ref().map_or(floor, |m| m.text_floor);
        room.peers.insert(peer.clone(), token.to_owned());
        let member = Member {
            protocol: 0,
            features: Features::default(),
            profile: old.and_then(|m| m.profile),
            id,
            peer,
            principal: principal.to_owned(),
            joined: floor,
            text_floor,
            channel: channel.clone(),
            seen: now,
            downloads: 0,
            work: 0,
            parked: None,
        };
        let joined = Joined {
            token: token.to_owned(),
            member: member.id.clone(),
            cursor: room.cursor,
            text_count: room.text_count,
            lifetime_remaining_ms: room.deadline.map(|deadline| deadline - now),
            messages_remaining: room.messages_remaining(),
            resume_ticket: None,
            floor: member.joined,
            transport: if channel.is_some() { Transport::Png } else { Transport::Raw },
            channel,
            created: false,
            theme: room.theme.clone(),
        };
        room.members.insert(token.to_owned(), member);
        room.presence += 1;
        room.signal();
        (joined, replaced)
    }

    /// Creates or joins a room and returns a new membership with the requested transport.
    /// When a limit or a taken room ID stands in the way, expired members are removed first
    /// and the request is tried again, so a normal request never scans all rooms. A full room
    /// has just had its own expired members removed and needs no sweep of the others.
    pub fn enter(
        &self,
        id: &str,
        proof: &str,
        create: bool,
        principal: &str,
        transport: &str,
        client_key: Option<&str>,
    ) -> Result<Joined> {
        self.enter_as(id, proof, create, principal, transport, client_key, None, None)
    }

    /// Like [`Relay::enter`] for the browser tab identified by `peer`, a secret of 32 bytes.
    /// The tab keeps its member ID, offers and download rights across its memberships.
    #[allow(clippy::too_many_arguments)]
    pub fn enter_as(
        &self,
        id: &str,
        proof: &str,
        create: bool,
        principal: &str,
        transport: &str,
        client_key: Option<&str>,
        peer: Option<&str>,
        theme: Option<&str>,
    ) -> Result<Joined> {
        require(ids::valid(proof, 32), INCORRECT.status, INCORRECT.message)?;
        require(peer.is_none_or(|p| ids::valid(p, 32)), 400, "Invalid peer identity.")?;
        let transport = Transport::parse(transport).ok_or(Failure::new(400, "Unknown room transport."))?;
        let attempt = || {
            if create {
                self.create(id, proof, principal, transport, client_key, peer, theme)
            } else {
                self.join(id, proof, principal, transport, client_key, peer, None)
            }
        };
        match attempt() {
            Err(f) if f.status == 409 && create => self.purge(id),
            Err(f) if f.status == 429 && f != ROOM_FULL && f.retry_after.is_none() => self.sweep_for_limit(),
            done => return done,
        }
        attempt()
    }

    /// Joins room `id` if it is open, and creates it with `proof` otherwise. The same room ID
    /// and secret therefore always lead to the same room, also after it ended or the relay
    /// restarted. [`Joined::created`] tells which happened. A wrong secret for an open room
    /// fails with [`SECRET_MISMATCH`]; the creation limit applies only when a room is created.
    #[allow(clippy::too_many_arguments)]
    pub fn open_as(
        &self,
        id: &str,
        proof: &str,
        principal: &str,
        transport: &str,
        client_key: Option<&str>,
        peer: Option<&str>,
        theme: Option<&str>,
    ) -> Result<Joined> {
        // Older clients also use /open for automatic reconnect. A timed room can only be
        // started by an explicit /create.
        if self.limits.room_lifetime_minutes.is_some() {
            return self.enter_as(id, proof, false, principal, transport, client_key, peer, theme);
        }
        require(ids::valid(proof, 32), INCORRECT.status, INCORRECT.message)?;
        require(peer.is_none_or(|p| ids::valid(p, 32)), 400, "Invalid peer identity.")?;
        let transport = Transport::parse(transport).ok_or(Failure::new(400, "Unknown room transport."))?;
        // Another request may create or close the room between the two steps; the retry
        // below then takes the other path.
        let attempt = || match self.create(id, proof, principal, transport, client_key, peer, theme) {
            Err(f) if f.status == 409 => self.join(id, proof, principal, transport, client_key, peer, None),
            done => done,
        };
        match attempt() {
            // A room whose members all expired, or one that is closing, makes way for a new one.
            Err(ROOM_NOT_OPEN) => self.purge(id),
            Err(f) if f.status == 429 && f != ROOM_FULL && f.retry_after.is_none() => self.sweep_for_limit(),
            done => return done,
        }
        attempt()
    }

    #[allow(clippy::too_many_arguments)]
    fn create(
        &self,
        id: &str,
        proof: &str,
        principal: &str,
        transport: Transport,
        key: Option<&str>,
        peer: Option<&str>,
        theme: Option<&str>,
    ) -> Result<Joined> {
        let token = ids::session();
        let mut index = self.write_index();
        let now = self.now();
        if self.limits.room_lifetime_minutes.is_some() {
            self.expire_rooms(&mut index, now);
        }
        require(!index.rooms.contains_key(id), 409, "Room ID already in use.")?;
        SITE_FULL.check(index.rooms.len() < self.limits.max_rooms)?;
        let created = index.creators.get(principal).copied().unwrap_or(0);
        CREATOR_ACTIVE_LIMIT.check(created < self.limits.max_created_rooms)?;
        if let Some(limit) = self.limits.max_created_rooms_per_hour {
            index.creations.prune(now);
            index.creations.check(principal, limit, now)?;
        }
        let channel = Self::channel(transport, key)?;
        self.admit_participant()?;
        let theme = theme
            .filter(|id| {
                !id.is_empty()
                    && id.len() <= 32
                    && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            })
            .map(str::to_owned);
        let mut room = Room {
            proof: proof.as_bytes().to_vec(),
            creator: principal.to_owned(),
            theme,
            deadline: self.limits.room_lifetime_minutes.map(|minutes| now.saturating_add(minutes * MINUTE_MS)),
            max_messages: self.limits.max_room_messages,
            salt: ids::random(),
            resume_key: hmac::Key::new(hmac::HMAC_SHA256, &ids::random::<32>()),
            peers: HashMap::new(),
            closed: false,
            cursor: 0,
            text_count: 0,
            presence: 0,
            event_bytes: 0,
            chunk_bytes: Arc::default(),
            budget: self.budget.clone(),
            members: HashMap::new(),
            events: VecDeque::new(),
            message_acks: HashMap::new(),
            files: HashMap::new(),
            offered_to: None,
        };
        let (mut joined, _) = Self::admit(&mut room, &token, channel, now, peer, principal);
        joined.created = true;
        if let Some(deadline) = room.deadline {
            index.expirations.by_id.remove(id);
            index.deadlines.insert((deadline, id.to_owned()));
        }
        if self.limits.max_created_rooms_per_hour.is_some() {
            index.creations.record(principal, now);
        }
        index.rooms.insert(id.to_owned(), Arc::new(Mutex::new(room)));
        *index.creators.entry(principal.to_owned()).or_default() += 1;
        index.sessions.insert(token, id.to_owned());
        Ok(joined)
    }

    pub(crate) fn grant(&self, id: &str, issuer: &str) -> Result<RoomGrant> {
        let cell = self.session_room(id)?;
        let room = lock(&cell);
        let now = self.now();
        let present = room.members.values().any(|m| m.principal == issuer && now - m.seen < SESSION_TTL);
        require(present && !room.closed && !room.expired(now), 403, "Join this room before inviting guests.")?;
        Ok(RoomGrant(Arc::downgrade(&cell)))
    }

    /// Bind room tokens to the sign-in that obtained them on invite-only sites.
    pub(crate) fn check_principal(&self, id: &str, token: &str, principal: &str) -> Result<()> {
        let cell = self.session_room(id)?;
        let mut room = lock(&cell);
        let m = member(&mut room, token, self.now())?;
        require(m.principal == principal, 403, "This membership belongs to another sign-in.")
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn join_invited(
        &self,
        id: &str,
        proof: &str,
        principal: &str,
        transport: &str,
        key: Option<&str>,
        peer: Option<&str>,
        grant: &RoomGrant,
    ) -> Result<Joined> {
        require(ids::valid(proof, 32), INCORRECT.status, INCORRECT.message)?;
        require(peer.is_none_or(|p| ids::valid(p, 32)), 400, "Invalid peer identity.")?;
        let transport = Transport::parse(transport).ok_or(Failure::new(400, "Unknown room transport."))?;
        self.join(id, proof, principal, transport, key, peer, Some(grant))
    }

    #[allow(clippy::too_many_arguments)]
    fn join(
        &self,
        id: &str,
        proof: &str,
        principal: &str,
        transport: Transport,
        key: Option<&str>,
        peer: Option<&str>,
        grant: Option<&RoomGrant>,
    ) -> Result<Joined> {
        let cell =
            self.session_room(id).map_err(|failure| if failure == SESSION_ENDED { ROOM_NOT_OPEN } else { failure })?;
        if let Some(grant) = grant {
            require(grant.0.ptr_eq(&Arc::downgrade(&cell)), 403, "This pass only works in the invited room.")?;
        }
        let token = ids::session();
        let (joined, expired, empty) = {
            let mut room = lock(&cell);
            let now = self.now();
            if room.expired(now) {
                drop(room);
                self.expire_rooms(&mut self.write_index(), now);
                return Err(ROOM_EXPIRED);
            }
            let expired = expire(&mut room, now, &self.limits);
            // A returning tab's live membership is replaced: the new one takes over its room
            // and relay slots, so a full relay or room does not turn the tab away.
            let returning = peer.is_some_and(|p| room.peers.contains_key(&peer_key(p)));
            let joined = ROOM_NOT_OPEN
                .check(!room.closed && !room.members.is_empty())
                .and_then(|_| SECRET_MISMATCH.check(constant_time_eq(&room.proof, proof.as_bytes())))
                .and_then(|_| ROOM_FULL.check(returning || room.members.len() < self.limits.max_room_members))
                .and_then(|_| Self::channel(transport, key))
                .and_then(|channel| if returning { Ok(channel) } else { self.admit_participant().map(|_| channel) })
                .map(|channel| Self::admit(&mut room, &token, channel, now, peer, principal));
            (joined, expired, room.members.is_empty())
        };
        self.forget(&expired);
        if empty {
            self.close_if_empty(id);
        }
        let (joined, replaced) = joined?;
        let mut index = self.write_index();
        if let Some(old) = replaced {
            index.sessions.remove(&old);
        }
        if self.limits.room_lifetime_minutes.is_some() {
            let now = self.now();
            self.expire_rooms(&mut index, now);
            if lock(&cell).expired(now) {
                return Err(ROOM_EXPIRED);
            }
        }
        index.sessions.insert(token, id.to_owned());
        Ok(joined)
    }

    /// Removes one room's expired members, and the room if none are left.
    fn purge(&self, id: &str) {
        let Some(cell) = self.read_index().rooms.get(id).cloned() else { return };
        let now = self.now();
        let (expired, empty) = {
            let mut room = lock(&cell);
            if room.expired(now) {
                drop(room);
                self.expire_rooms(&mut self.write_index(), now);
                return;
            }
            (expire(&mut room, now, &self.limits), room.members.is_empty())
        };
        self.forget(&expired);
        if empty {
            self.close_if_empty(id);
        }
    }

    /// Checks a raw-transport session and records its activity.
    pub fn authenticate(&self, id: &str, token: &str) -> Result<()> {
        let cell = self.session_room(id)?;
        let mut room = lock(&cell);
        let now = self.now();
        let member = member(&mut room, token, now)?;
        require(member.channel.is_none(), 409, "This session uses PNG transport.")?;
        member.seen = now;
        Ok(())
    }

    /// True while `token` is a live membership of room `id`, in either transport. Unlike
    /// [`Relay::authenticate`], it records no activity.
    pub fn alive(&self, id: &str, token: &str) -> bool {
        let now = self.now();
        let Ok(cell) = self.session_room(id) else { return false };
        let mut room = lock(&cell);
        member(&mut room, token, now).is_ok()
    }

    /// Finds the room and channel of a PNG-transport session.
    pub fn png_session(&self, token: &str) -> Result<PngSession> {
        let now = self.now();
        let (id, cell) = {
            let index = self.read_index();
            let id = index
                .sessions
                .get(token)
                .ok_or_else(|| if index.expirations.contains(token, now) { ROOM_EXPIRED } else { SESSION_ENDED })?;
            (id.clone(), index.rooms.get(id).cloned().ok_or(SESSION_ENDED)?)
        };
        let mut room = lock(&cell);
        let channel = member(&mut room, token, now)?.channel.clone();
        let channel = channel.ok_or(Failure::new(409, "This session uses raw transport."))?;
        Ok(PngSession { room: id, channel })
    }

    pub fn leave(&self, id: &str, token: &str) -> Result<()> {
        let now = self.now();
        let cell = self.session_room(id)?;
        let (gone, empty) = {
            let mut room = lock(&cell);
            touch(&mut room, token, now)?;
            remove_member(&mut room, token);
            room.presence += 1;
            room.signal();
            let mut gone = expire(&mut room, now, &self.limits);
            gone.push(token.to_owned());
            (gone, room.members.is_empty())
        };
        self.forget(&gone);
        if empty {
            self.close_if_empty(id);
        }
        Ok(())
    }

    /// Makes room after a request met a limit of the relay or of a room creator: expired
    /// members and empty rooms are removed everywhere. However many requests are refused,
    /// this scans all rooms at most once a second; the regular cleanup does the rest.
    fn sweep_for_limit(&self) {
        let now = self.now();
        let last = self.swept.load(Ordering::Acquire);
        if now.saturating_sub(last) >= LIMIT_SWEEP_INTERVAL
            && self.swept.compare_exchange(last, now, Ordering::AcqRel, Ordering::Acquire).is_ok()
        {
            self.cleanup();
        }
    }

    /// Ends every membership that `principal` holds, with its file offers, as when its tabs
    /// leave their rooms on purpose. A site sign-out takes away the cookie that those tabs
    /// would need to leave by themselves.
    pub fn sign_out(&self, principal: &str) {
        let rooms: Vec<(String, Arc<Mutex<Room>>)> =
            self.read_index().rooms.iter().map(|(id, cell)| (id.clone(), cell.clone())).collect();
        for (id, cell) in rooms {
            let (gone, empty) = {
                let mut room = lock(&cell);
                let gone: Vec<String> =
                    room.members.iter().filter(|(_, m)| m.principal == principal).map(|(t, _)| t.clone()).collect();
                if gone.is_empty() {
                    continue;
                }
                for token in &gone {
                    let Some(member) = remove_member(&mut room, token) else { continue };
                    end_offers(&mut room, &member.peer, self.now());
                }
                room.presence += 1;
                room.signal();
                (gone, room.members.is_empty())
            };
            self.forget(&gone);
            if empty {
                self.close_if_empty(&id);
            }
        }
    }

    /// Removes expired members, offers, cached chunks, events and empty rooms.
    pub fn cleanup(&self) {
        if self.limits.room_lifetime_minutes.is_some() || self.limits.max_created_rooms_per_hour.is_some() {
            let mut index = self.write_index();
            let now = self.now();
            self.expire_rooms(&mut index, now);
            index.creations.prune(now);
        }
        let rooms: Vec<String> = self.read_index().rooms.keys().cloned().collect();
        rooms.iter().for_each(|id| self.purge(id));
    }

    /// Selects the version of the commands and replies for a newly admitted client.
    pub fn negotiate(&self, rid: &str, token: &str, protocol: u8, features: Features) -> Result<()> {
        let cell = self.session_room(rid)?;
        let mut room = lock(&cell);
        let member = member(&mut room, token, self.now())?;
        member.protocol = protocol;
        member.features = features;
        Ok(())
    }

    pub fn versioned(&self, rid: &str, token: &str) -> bool {
        self.session_room(rid)
            .ok()
            .is_some_and(|cell| lock(&cell).members.get(token).is_some_and(|member| member.protocol != 0))
    }

    /// Signs the tab's original delivery floor so it can resume after its membership expires.
    /// A ticket from another tab or an earlier instance of the room grants no history.
    pub fn resume_text(&self, rid: &str, joined: &mut Joined, ticket: Option<&str>) -> Result<()> {
        let cell = self.session_room(rid)?;
        let mut room = lock(&cell);
        let key = room.resume_key.clone();
        let member = member(&mut room, &joined.token, self.now())?;
        if let Some((floor, tag)) = ticket.and_then(|s| s.split_once('.'))
            && let (Ok(floor), Ok(tag)) = (floor.parse::<i64>(), URL_SAFE_NO_PAD.decode(tag))
            && (0..member.text_floor).contains(&floor)
            && hmac::verify(&key, format!("{}:{floor}", member.id).as_bytes(), &tag).is_ok()
        {
            member.text_floor = floor;
        }
        joined.floor = member.text_floor;
        let tag = hmac::sign(&key, format!("{}:{}", member.id, joined.floor).as_bytes());
        joined.resume_ticket = Some(format!("{}.{}", joined.floor, URL_SAFE_NO_PAD.encode(tag.as_ref())));
        Ok(())
    }

    pub fn profile(&self, rid: &str, token: &str, body: Bytes) -> Result<()> {
        require(body.len() <= PROFILE_LIMIT, 413, "Profile is too large.")?;
        let now = self.now();
        let cell = self.session_room(rid)?;
        let mut room = lock(&cell);
        let sender = member(&mut room, token, now)?;
        sender.seen = now;
        UPGRADE.check(sender.features.profiles)?;
        let replacing = sender.profile.is_some();
        if sender.profile.as_ref().is_some_and(|previous| previous.body == body) {
            return Ok(());
        }
        let from = sender.id.clone();
        require(
            replacing || room.members.values().filter(|m| m.profile.is_some()).count() < MAX_PROFILES,
            429,
            "The room has too many profiles.",
        )?;
        let charge = reserve_events(&mut room, body.len() + 96, now, &self.limits)?;
        room.members.get_mut(token).expect("the member is locked").profile =
            Some(Arc::new(Profile { from, body, _charge: charge }));
        room.presence += 1;
        room.signal();
        Ok(())
    }

    pub fn message(&self, rid: &str, token: &str, id: &str, body: Bytes) -> Result<()> {
        require(body.len() <= self.limits.max_message_bytes, 413, "Payload too large.")?;
        let cell = self.session_room(rid)?;
        let mut room = lock(&cell);
        let now = self.now();
        let sender = member(&mut room, token, now)?;
        sender.seen = now;
        let versioned = sender.protocol != 0;
        let sender = sender.id.clone();
        let digest = if versioned || room.max_messages.is_some() {
            if room.message_acks.len() >= MAX_ACKS && !self.limits.keep_room_acks() {
                room.message_acks.retain(|_, ack| now - ack.at < ACK_TTL);
            }
            let digest = ring::digest::digest(&ring::digest::SHA256, &body);
            if let Some(ack) = room.message_acks.get(id) {
                return require(
                    ack.sender == sender && ack.digest.as_ref() == digest.as_ref(),
                    409,
                    "Event ID already used.",
                );
            }
            Some(digest)
        } else {
            None
        };
        trim(&mut room, now);
        if let Some(event) = room.events.iter().find(|e| e.id == id && e.kind == "text") {
            return require(event.sender == sender && event.body == body, 409, "Event ID already used.");
        }
        MESSAGE_QUOTA.check(room.messages_remaining() != Some(0))?;
        let ack = if let Some(digest) = digest {
            require(room.message_acks.len() < MAX_ACKS, 429, "Too many recent sends. Try again later.")?;
            Some((digest, reserve_events(&mut room, ACK_BYTES, now, &self.limits)?))
        } else {
            None
        };
        let charge = reserve_events(&mut room, body.len(), now, &self.limits)?;
        append(&mut room, token, id, "text", body, charge, now, None)?;
        if let Some((digest, _charge)) = ack {
            room.message_acks.insert(id.to_owned(), MessageAck { sender, digest, at: now, _charge });
        }
        Ok(())
    }

    /// Returns new events at once, or parks until the room changes or `wait_seconds` pass.
    /// A newer poll from the same member wakes the parked one.
    pub async fn poll(
        &self,
        rid: &str,
        token: &str,
        after: i64,
        presence: i64,
        work: i64,
        wait_seconds: u64,
    ) -> Result<Batch> {
        SHUTTING_DOWN.check(!self.stopping())?;
        let cell = self.session_room(rid)?;
        let (park, wake, wait) = {
            let park = self.next();
            let mut guard = lock(&cell);
            let now = self.now();
            let room = &mut *guard;
            touch(room, token, now)?;
            let (cursor, room_presence) = (room.cursor, room.presence);
            let member = member(room, token, now)?;
            let floor = if member.features.text_replay { member.text_floor } else { member.joined };
            require(after >= floor && after <= cursor, 400, "Invalid delivery cursor.")?;
            member.signal(); // The newest request takes over even when it is a short poll.
            if cursor != after || room_presence != presence || member.work != work || wait_seconds == 0 {
                return Ok(batch(room, token, after, presence, now));
            }
            let (tx, rx) = oneshot::channel();
            member.parked = Some((park, tx));
            let wait = room
                .deadline
                .map_or(wait_seconds * 1000, |deadline| ((deadline - now) as u64).min(wait_seconds * 1000));
            (park, rx, wait)
        };
        // A quiet room returns an empty batch on timeout.
        tokio::select! {
            _ = tokio::time::timeout(Duration::from_millis(wait), wake) => {}
            _ = self.stopped() => {}
        }
        let now = self.now();
        let mut room = lock(&cell);
        if room.expired(now) {
            drop(room);
            self.expire_rooms(&mut self.write_index(), now);
            return Err(ROOM_EXPIRED);
        }
        if let Some(member) = room.members.get_mut(token)
            && member.parked.as_ref().is_some_and(|(id, _)| *id == park)
        {
            member.parked = None;
        }
        SHUTTING_DOWN.check(!self.stopping())?;
        touch(&mut room, token, now)?;
        Ok(batch(&mut room, token, after, presence, now))
    }

    pub fn start_file(&self, rid: &str, token: &str, id: &str, size: i64) -> Result<()> {
        let now = self.now();
        let cell = self.session_room(rid)?;
        let mut room = lock(&cell);
        touch(&mut room, token, now)?;
        let peer = peer_of(&mut room, token, now)?;
        let allowed = size >= 0 && size <= self.limits.file_size_limit();
        FILE_TOO_LARGE.check(allowed)?;
        if let Some(existing) = room.files.get(id) {
            return require(existing.owner == peer && existing.size == size, 409, "File ID already used.");
        }
        require(room.files.len() < self.limits.max_room_files, 429, "There are too many live file offers.")?;
        room.files.insert(
            id.to_owned(),
            Attachment {
                owner: peer,
                away_since: None,
                size,
                pending: HashMap::new(),
                recipients: None,
                initial_recipients: None,
                offer: None,
                digest: None,
                digest_space: None,
                share_operations: HashMap::new(),
                expires: now + SESSION_TTL,
            },
        );
        Ok(())
    }

    /// Publishes a file offer to the members present now. Repeating it is harmless.
    pub fn offer(&self, rid: &str, token: &str, id: &str, body: Bytes) -> Result<Option<Vec<String>>> {
        let now = self.now();
        let cell = self.session_room(rid)?;
        let mut guard = lock(&cell);
        let room = &mut *guard;
        touch(room, token, now)?;
        let versioned = room.members[token].protocol != 0;
        let want_audience = room.members[token].features.audience;
        let peer = peer_of(room, token, now)?;
        let f = file(&mut room.files, id, now)?;
        require(f.owner == peer, 403, "Invalid file owner.")?;
        if f.recipients.is_some() {
            require(f.offer.as_ref().is_some_and(|(o, _)| o == &body), 409, "File already offered.")?;
            return Ok(want_audience.then(|| audience_ids(f.initial_recipients.as_ref(), &peer)).flatten());
        }
        let recipients = recipients(room, now, &self.limits)?;
        let mut reserved = reserve_events(room, body.len() + DIGEST_LIMIT, now, &self.limits)?;
        reserved.bytes -= DIGEST_LIMIT;
        let digest_space = Charge { budget: room.budget.clone(), bytes: DIGEST_LIMIT };
        let audience = versioned.then(|| recipients.clone());
        let charge = append(room, token, id, "file", body.clone(), reserved, now, audience)?;
        let f = room.files.get_mut(id).expect("the file is locked");
        f.digest_space = Some(digest_space);
        f.offer = Some((body, charge));
        f.initial_recipients = Some(recipients.clone());
        f.recipients = Some(recipients);
        f.expires = now + FILE_TTL;
        Ok(want_audience.then(|| audience_ids(f.initial_recipients.as_ref(), &peer)).flatten())
    }

    /// Extends an offer once for each operation ID. Accepted IDs stay until that offer ends.
    pub fn share_again(&self, rid: &str, token: &str, id: &str, operation: &str) -> Result<(usize, usize)> {
        let now = self.now();
        let cell = self.session_room(rid)?;
        let mut room = lock(&cell);
        let sender = member(&mut room, token, now)?;
        sender.seen = now;
        UPGRADE.check(sender.features.audience)?;
        let (peer, sender_id) = (sender.peer.clone(), sender.id.clone());
        let f = file(&mut room.files, id, now)?;
        require(f.owner == peer, 403, "Invalid file owner.")?;
        if let Some(result) = f.share_operations.get(operation) {
            return Ok((result.added, result.total));
        }
        require(f.share_operations.len() < MAX_SHARE_OPERATIONS, 429, "This offer has reached its sharing limit.")?;
        let prior = f.recipients.clone().ok_or(WITHDRAWN)?;
        let (body, charge) = f.offer.clone().ok_or(WITHDRAWN)?;
        let digest = f.digest.clone();
        let added: HashMap<_, _> = room
            .members
            .values()
            .filter(|m| now - m.seen < SESSION_TTL && !prior.peers.contains_key(&m.peer))
            .map(|m| (m.peer.clone(), m.id.clone()))
            .collect();
        let added_count = added.len();
        let total = prior.peers.len() + added_count;
        require(total <= MAX_AUDIENCE, 429, "Too many people in this file's audience.")?;
        let operation_charge = reserve_events(&mut room, SHARE_OPERATION_BYTES, now, &self.limits)?;
        if !added.is_empty() {
            let mut everyone = prior.peers.clone();
            everyone.extend(added.clone());
            let charge_all = reserve_events(&mut room, total * RECIPIENT_BYTES, now, &self.limits)?;
            let charge_added = reserve_events(&mut room, added_count * RECIPIENT_BYTES, now, &self.limits)?;
            let audience = Arc::new(Recipients { peers: added, _charge: charge_added });
            room.files.get_mut(id).expect("the file is locked").recipients =
                Some(Arc::new(Recipients { peers: everyone, _charge: charge_all }));
            let event = |kind, (body, charge)| Event {
                sequence: 0,
                id: id.to_owned(),
                sender: sender_id.clone(),
                kind,
                body,
                at: now,
                charge,
                audience: Some(audience.clone()),
                target: None,
            };
            push_event(&mut room, event("file", (body, charge)));
            if let Some(digest) = digest {
                push_event(&mut room, event("digest", digest));
            }
        }
        let result = ShareOperation { added: added_count, total: total - 1, _charge: operation_charge };
        let counts = (result.added, result.total);
        room.files.get_mut(id).expect("the file is locked").share_operations.insert(operation.to_owned(), result);
        Ok(counts)
    }

    /// A recipient's report goes to the offer owner. The author and file are checked here.
    pub fn receipt(&self, rid: &str, token: &str, file_id: &str, id: &str, body: Bytes) -> Result<()> {
        require(body.len() <= RECEIPT_LIMIT, 413, "Receipt is too large.")?;
        let now = self.now();
        let cell = self.session_room(rid)?;
        let mut room = lock(&cell);
        let sender = member(&mut room, token, now)?;
        sender.seen = now;
        UPGRADE.check(sender.features.receipts)?;
        let (peer, sender_id) = (sender.peer.clone(), sender.id.clone());
        let f = file(&mut room.files, file_id, now)?;
        require(
            f.owner != peer && f.recipients.as_ref().is_some_and(|r| r.peers.contains_key(&peer)),
            404,
            "File is unavailable.",
        )?;
        let owner = f.owner.clone();
        if let Some(event) = room.events.iter().find(|event| event.kind == "receipt" && event.id == id) {
            return require(
                event.sender == sender_id && event.target.as_ref() == Some(&owner) && event.body == body,
                409,
                "Event ID already used.",
            );
        }
        let charge = Arc::new(reserve_events(&mut room, body.len() + 128, now, &self.limits)?);
        push_event(
            &mut room,
            Event {
                sequence: 0,
                sender: sender_id,
                id: id.to_owned(),
                kind: "receipt",
                body,
                at: now,
                charge,
                audience: None,
                target: Some(owner),
            },
        );
        Ok(())
    }

    /// Ends all offers of the member's peer, as when its sender leaves the room on purpose.
    pub fn withdraw(&self, rid: &str, token: &str) -> Result<()> {
        let now = self.now();
        let cell = self.session_room(rid)?;
        let mut room = lock(&cell);
        touch(&mut room, token, now)?;
        let peer = peer_of(&mut room, token, now)?;
        end_offers(&mut room, &peer, now);
        Ok(())
    }

    /// Ends one offer of the member's peer, such as a file a reloaded page can no longer read.
    pub fn withdraw_file(&self, rid: &str, token: &str, id: &str) -> Result<()> {
        let now = self.now();
        let cell = self.session_room(rid)?;
        let mut room = lock(&cell);
        touch(&mut room, token, now)?;
        let peer = peer_of(&mut room, token, now)?;
        let f = file(&mut room.files, id, now)?;
        require(f.owner == peer, 403, "Invalid file owner.")?;
        end_file(&mut room, id, now);
        Ok(())
    }

    /// A file's size and whether its sender is online, for a recipient or the sender.
    pub fn file_info(&self, rid: &str, token: &str, id: &str) -> Result<(i64, bool)> {
        self.file_status(rid, token, id).map(|f| (f.size, f.sender))
    }

    pub fn file_status(&self, rid: &str, token: &str, id: &str) -> Result<FileStatus> {
        let now = self.now();
        let cell = self.session_room(rid)?;
        let mut guard = lock(&cell);
        let room = &mut *guard;
        touch(room, token, now)?;
        let versioned = room.members[token].protocol != 0;
        let want_audience = room.members[token].features.audience;
        let peer = peer_of(room, token, now)?;
        let f = file(&mut room.files, id, now)?;
        WITHDRAWN.check(!versioned || f.recipients.is_some())?;
        let allowed = f.owner == peer || f.recipients.as_ref().is_some_and(|r| r.peers.contains_key(&peer));
        require(allowed, 404, "File is unavailable.")?;
        let (size, owner) = (f.size, f.owner.clone());
        let audience = (owner == peer).then(|| audience_ids(f.recipients.as_ref(), &peer)).flatten();
        let audience = if want_audience { audience } else { None };
        Ok(FileStatus { size, sender: online(room, &owner, now).is_some(), audience })
    }

    /// Publishes the encrypted whole-file checksum after its offer, as a `digest` event.
    pub fn put_digest(&self, rid: &str, token: &str, id: &str, body: Bytes) -> Result<()> {
        let now = self.now();
        let cell = self.session_room(rid)?;
        let mut guard = lock(&cell);
        let room = &mut *guard;
        touch(room, token, now)?;
        let versioned = room.members[token].protocol != 0;
        let peer = peer_of(room, token, now)?;
        let f = file(&mut room.files, id, now)?;
        require(f.owner == peer, 403, "Invalid file owner.")?;
        require(f.recipients.is_some(), 409, "File is not offered yet.")?;
        if let Some((digest, _)) = &f.digest {
            return require(digest == &body, 409, "Checksum already sent.");
        }
        require(body.len() <= DIGEST_LIMIT, 413, "Payload too large.")?;
        // Checked before the reserved space is taken, so the checksum can still be sent
        // once another sender's event with this ID has left the buffer.
        let member = &room.members[token].id;
        require(room.events.iter().all(|e| e.id != id || e.sender == *member), 409, "Event ID already used.")?;
        let f = room.files.get_mut(id).expect("the file is locked");
        // The space set aside with the offer becomes the checksum's charge.
        let mut charge = f.digest_space.take().ok_or(Failure::new(409, "Checksum already sent."))?;
        let audience = if versioned { f.recipients.clone() } else { None };
        charge.bytes -= DIGEST_LIMIT - body.len();
        room.budget.events.fetch_sub(DIGEST_LIMIT - body.len(), Ordering::AcqRel);
        let charge = append(room, token, id, "digest", body.clone(), charge, now, audience)?;
        if let Some(f) = room.files.get_mut(id) {
            f.digest = Some((body, charge));
        }
        Ok(())
    }

    /// The encrypted checksum, for a recipient whose event buffer no longer has it.
    pub fn digest(&self, rid: &str, token: &str, id: &str) -> Result<Bytes> {
        let now = self.now();
        let cell = self.session_room(rid)?;
        let mut guard = lock(&cell);
        let room = &mut *guard;
        touch(room, token, now)?;
        let peer = peer_of(room, token, now)?;
        let f = file(&mut room.files, id, now)?;
        let allowed = f.owner == peer || f.recipients.as_ref().is_some_and(|r| r.peers.contains_key(&peer));
        require(allowed, 404, "File is unavailable.")?;
        f.digest.as_ref().map(|(d, _)| d.clone()).ok_or(Failure::coded(
            404,
            "Checksum is not ready.",
            "checksum_not_ready",
        ))
    }

    fn upload_length(room: &mut Room, token: &str, id: &str, index: i32, now: i64) -> Result<usize> {
        touch(room, token, now)?;
        let peer = peer_of(room, token, now)?;
        let f = file(&mut room.files, id, now)?;
        require(f.owner == peer, 403, "Only the sender can supply chunks.")?;
        require(f.pending.get(&index).is_some_and(Pending::waiting), 409, "Chunk is no longer requested.")?;
        Ok(chunk_length(f, index)? as usize)
    }

    /// The exact encrypted length the sender must upload for a requested chunk.
    pub fn expected_upload(&self, rid: &str, token: &str, id: &str, index: i32) -> Result<usize> {
        let now = self.now();
        let cell = self.session_room(rid)?;
        let mut room = lock(&cell);
        Self::upload_length(&mut room, token, id, index, now)
    }

    /// Accepts a chunk upload and reserves memory for it before its body is read.
    /// Fails with 429 when the relay's or this room's chunk memory is in use.
    pub fn reserve_upload(&self, rid: &str, token: &str, id: &str, index: i32) -> Result<Upload> {
        let now = self.now();
        let cell = self.session_room(rid)?;
        let mut guard = lock(&cell);
        let room = &mut *guard;
        let length = Self::upload_length(room, token, id, index, now)?;
        let total = self.limits.chunk_memory;
        // The room's share only grows under its lock. The relay-wide budget is shared by all
        // rooms, so it is checked and taken in one atomic step.
        let reserve = |room: &Room| {
            let held = room.chunk_bytes.load(Ordering::Acquire);
            (held == 0 || held + length <= total / 2)
                && self
                    .budget
                    .chunks
                    .try_update(Ordering::AcqRel, Ordering::Acquire, |n| (n + length <= total).then_some(n + length))
                    .is_ok()
        };
        if !reserve(room) {
            // Release this room's delivered chunks before turning the sender away.
            room.files.values_mut().for_each(|f| f.evict_cache(now, 0));
            require(reserve(room), BUSY.status, BUSY.message)?;
        }
        room.chunk_bytes.fetch_add(length, Ordering::AcqRel);
        let reservation = Reservation { budget: self.budget.clone(), room: room.chunk_bytes.clone(), bytes: length };
        Ok(Upload { length, reservation })
    }

    /// Delivers an uploaded chunk to its waiting readers.
    pub fn put_chunk(&self, rid: &str, token: &str, id: &str, index: i32, upload: Upload, bytes: Bytes) -> Result<()> {
        require(bytes.len() == upload.length, 400, "Unexpected chunk length.")?;
        let now = self.now();
        let cell = self.session_room(rid)?;
        let mut guard = lock(&cell);
        let room = &mut *guard;
        touch(room, token, now)?;
        let peer = peer_of(room, token, now)?;
        let f = file(&mut room.files, id, now)?;
        require(f.owner == peer, 403, "Only the sender can supply chunks.")?;
        let pending = f.pending.get(&index).ok_or(Failure::new(409, "Chunk is no longer requested."))?;
        // A duplicate upload of a delivered chunk changes nothing.
        pending.settle(Slot::Ready(bytes, Arc::new(upload.reservation)));
        Ok(())
    }

    /// Requests a chunk from its sender and waits up to 25 seconds for it. Readers of the
    /// same chunk share one upload, as do readers shortly behind them.
    pub async fn chunk(&self, rid: &str, token: &str, id: &str, index: i32) -> Result<Delivery> {
        self.read_chunk(rid, token, id, index, false).await
    }

    /// Like [`Relay::chunk`]. With `fresh`, a cached copy is not used: the sender uploads the
    /// chunk again, as after the reader found its copy damaged.
    pub async fn read_chunk(&self, rid: &str, token: &str, id: &str, index: i32, fresh: bool) -> Result<Delivery> {
        let cell = self.session_room(rid)?;
        let (mut ready, pending, wait) = {
            let serial = self.next();
            let mut guard = lock(&cell);
            let now = self.now();
            let room = &mut *guard;
            touch(room, token, now)?;
            let wait = room
                .deadline
                .map_or(CHUNK_WAIT, |deadline| CHUNK_WAIT.min(Duration::from_millis((deadline - now) as u64)));
            let reader = peer_of(room, token, now)?;
            let f = file(&mut room.files, id, now)?;
            require(f.recipients.as_ref().is_some_and(|r| r.peers.contains_key(&reader)), 404, "File is unavailable.")?;
            chunk_length(f, index)?;
            let members = &room.members;
            let live = |t: &&String| members.get(*t).is_some_and(|m| now - m.seen < SESSION_TTL);
            let sender = room.peers.get(&f.owner).filter(live).cloned().ok_or(SENDER_AWAY)?;
            let downloads = room.members.get(token).map_or(0, |m| m.downloads);
            require(downloads < self.limits.reader_window, 429, "Too many simultaneous chunk requests.")?;
            let stale = f.pending.get(&index).is_some_and(|p| match *p.slot.borrow() {
                Slot::Failed => true,
                Slot::Ready(..) => fresh,
                Slot::Waiting => false,
            });
            if stale {
                f.pending.remove(&index);
            }
            if let std::collections::hash_map::Entry::Vacant(entry) = f.pending.entry(index) {
                if let Some(sender) = room.members.get_mut(&sender) {
                    sender.work += 1;
                    sender.signal();
                }
                let (slot, _) = watch::channel(Slot::Waiting);
                entry.insert(Pending { id: serial, slot, readers: 0, cached_until: None });
            }
            let Some(pending) = f.pending.get_mut(&index) else { unreachable!() };
            pending.readers += 1;
            pending.cached_until = None;
            let ready = pending.slot.subscribe();
            let pending = pending.id;
            f.expires = now + FILE_TTL;
            if let Some(reader) = room.members.get_mut(token) {
                reader.downloads += 1;
            }
            (ready, pending, wait)
        };
        let _release = ReaderRelease { relay: self, room: &cell, token, id, index, pending };
        let result = tokio::time::timeout(wait, ready.wait_for(|s| !matches!(s, Slot::Waiting))).await;
        let now = self.now();
        if lock(&cell).expired(now) {
            self.expire_rooms(&mut self.write_index(), now);
            return Err(ROOM_EXPIRED);
        }
        let outcome = match result {
            Err(_) => return Err(Failure::new(504, "Sender did not deliver the chunk in time.")),
            Ok(Err(_)) => Slot::Failed,
            Ok(Ok(slot)) => (*slot).clone(),
        };
        match outcome {
            Slot::Ready(bytes, memory) => {
                let now = self.now();
                touch(&mut lock(&cell), token, now)?;
                Ok(Delivery { bytes, memory })
            }
            _ => Err(WITHDRAWN),
        }
    }

    /// True while the member has a parked long poll. For tests.
    #[doc(hidden)]
    pub fn parked(&self, rid: &str, token: &str) -> bool {
        self.read_index()
            .rooms
            .get(rid)
            .cloned()
            .is_some_and(|cell| lock(&cell).members.get(token).is_some_and(|m| m.parked.is_some()))
    }

    /// Chunk bytes held in memory. For tests.
    #[doc(hidden)]
    pub fn chunk_memory(&self) -> usize {
        self.budget.chunks.load(Ordering::Relaxed)
    }

    /// Buffered event bytes. For tests.
    #[doc(hidden)]
    pub fn event_memory(&self) -> usize {
        self.budget.events.load(Ordering::Relaxed)
    }

    /// Live rooms and participants. For tests.
    #[doc(hidden)]
    pub fn counts(&self) -> (usize, usize) {
        (self.read_index().rooms.len(), self.participants.load(Ordering::Acquire))
    }
}

/// Ends one chunk read when its request finishes, times out or is cancelled. A delivered
/// chunk stays cached briefly; an undelivered one is dropped once nobody waits for it.
struct ReaderRelease<'a> {
    relay: &'a Relay,
    room: &'a Mutex<Room>,
    token: &'a str,
    id: &'a str,
    index: i32,
    pending: u64,
}

impl Drop for ReaderRelease<'_> {
    fn drop(&mut self) {
        let now = self.relay.now();
        let keep = self.relay.limits.reader_window * 2;
        let mut room = lock(self.room);
        if let Some(reader) = room.members.get_mut(self.token) {
            reader.downloads -= 1;
        }
        let Some(f) = room.files.get_mut(self.id) else { return };
        let Some(pending) = f.pending.get_mut(&self.index).filter(|p| p.id == self.pending) else { return };
        pending.readers -= 1;
        if pending.readers > 0 {
            return;
        }
        if matches!(*pending.slot.borrow(), Slot::Ready(..)) {
            pending.cached_until = Some(now + CACHE_TTL);
            f.evict_cache(now, keep);
        } else {
            f.pending.remove(&self.index);
        }
    }
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0, |acc, (x, y)| acc | (x ^ y)) == 0
}
