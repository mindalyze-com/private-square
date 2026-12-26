//! Room commands independent of their wire format.
//!
//! A transport turns its requests into a [`RoomWire`]: the room, session token, method,
//! endpoint, control fields and a lazily read body. [`dispatch`] runs the command against
//! the shared room core and returns a [`Reply`], which the transport encodes in its own
//! format. Raw HTTP, PNG and the WebSocket channel are the transports today; another one
//! needs only its own `RoomWire` and reply encoding.
//!
//! The private `remote-fetch/{id}` commands start, read and cancel a download that the
//! relay fetches for one membership. They create no room event, offer or participant.

pub mod png;
pub mod raw;
pub mod socket;

use crate::failure::{Error, Failure, Result, require};
use crate::fetch::{self, RemoteFetch};
use crate::ids;
use crate::relay::{self, Batch, Relay};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use bytes::Bytes;
use std::fmt::Write;
use std::future::Future;
use std::sync::Arc;
use tokio::sync::Semaphore;

/// Control fields that Raw sends as headers and PNG inside its encrypted command.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Field {
    After,
    Presence,
    Work,
    Wait,
    FileSize,
}

impl Field {
    /// In the order of the PNG command record.
    pub const ALL: [Field; 5] = [Field::After, Field::Presence, Field::Work, Field::Wait, Field::FileSize];

    pub fn header(self) -> &'static str {
        match self {
            Field::After => "X-After",
            Field::Presence => "X-Presence",
            Field::Work => "X-Work",
            Field::Wait => "X-Wait",
            Field::FileSize => "X-File-Size",
        }
    }
}

/// A response before transport encoding.
pub struct Reply {
    pub status: u16,
    /// None for a bodiless HTTP 204.
    pub content_type: Option<&'static str>,
    pub body: Bytes,
    pub retry_after: Option<u32>,
    /// Kept until the response body has been handed to the connection, such as the
    /// memory reservation of a chunk being sent.
    pub hold: Option<Box<dyn Send + Sync>>,
}

impl Reply {
    pub fn new(status: u16, content_type: &'static str, body: impl Into<Bytes>) -> Self {
        Self { status, content_type: Some(content_type), body: body.into(), hold: None, retry_after: None }
    }

    pub fn json(value: String) -> Self {
        Self::new(200, "application/json", value)
    }

    pub fn no_content() -> Self {
        Self { status: 204, content_type: None, body: Bytes::new(), hold: None, retry_after: None }
    }

    pub fn failure(failure: Failure) -> Self {
        Self { retry_after: failure.retry_after, ..Self::new(failure.status, "text/plain", failure.message) }
    }

    pub fn failure_for(failure: Failure, versioned: bool) -> Self {
        if let (true, Some(code)) = (versioned, failure.code) {
            let message = failure.message.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n");
            Self {
                retry_after: failure.retry_after,
                ..Self::new(
                    failure.status,
                    "application/json",
                    format!("{{\"code\":\"{code}\",\"message\":\"{message}\"}}"),
                )
            }
        } else {
            Self::failure(failure)
        }
    }
}

pub fn policy_json(limits: &relay::Limits, remote_fetch: bool) -> String {
    let mut json = format!(
        "{{\"demoMode\":{},\"maxRoomMembers\":{},\"maxMessageBytes\":{},\"maxCreatedRooms\":{},\"maxRooms\":{},\"fileSharing\":{},\"remoteFetch\":{}",
        limits.demo_mode,
        limits.max_room_members,
        limits.max_message_bytes,
        limits.max_created_rooms,
        limits.max_rooms,
        limits.file_sharing,
        remote_fetch
    );
    if let Some(minutes) = limits.room_lifetime_minutes {
        let _ = write!(json, ",\"roomLifetimeMinutes\":{minutes}");
    }
    if let Some(messages) = limits.max_room_messages {
        let _ = write!(json, ",\"maxRoomMessages\":{messages}");
    }
    if let Some(rooms) = limits.max_created_rooms_per_hour {
        let _ = write!(json, ",\"maxCreatedRoomsPerHour\":{rooms}");
    }
    if limits.demo_mode || limits.max_room_members != relay::Limits::default().max_room_members {
        json.push_str(",\"showRoomCapacity\":true");
    }
    json.push('}');
    json
}

pub trait RoomWire: Send {
    fn room(&self) -> &str;
    fn token(&self) -> &str;
    fn method(&self) -> &str;
    fn endpoint(&self) -> &str;
    fn field(&self, field: Field) -> Option<&str>;
    /// Reads an encrypted payload of at most `limit` bytes.
    fn body(&mut self, limit: usize) -> impl Future<Output = Result<Bytes, Error>> + Send;
    /// Reads the body of a command that carries no payload.
    fn empty_body(&mut self) -> impl Future<Output = Result<(), Error>> + Send;
    /// Drops a payload of at most `limit` bytes without keeping it in memory.
    fn discard(&mut self, limit: usize) -> impl Future<Output = ()> + Send;
}

/// The room core and the remote downloads of its memberships, shared by all transports.
pub struct Rooms {
    pub relay: Relay,
    pub fetch: RemoteFetch,
    roster_replies: Arc<Semaphore>,
}

impl Rooms {
    /// Rooms without remote fetch.
    pub fn new(relay: Relay) -> Self {
        Self::with_fetch(relay, RemoteFetch::new(fetch::Settings::default()))
    }

    pub fn with_fetch(relay: Relay, fetch: RemoteFetch) -> Self {
        Self { relay, fetch, roster_replies: Arc::new(Semaphore::new(24 << 20)) }
    }

    async fn batch_reply(&self, batch: &Batch) -> Result<Reply> {
        let hold = if let Some(profiles) = batch.profiles.as_ref().filter(|profiles| !profiles.is_empty()) {
            // JSON encoding, transport framing, and buffered writes can each hold a copy.
            let profiles: usize = profiles.iter().map(|profile| 80 + profile.body.len() * 2).sum();
            let events: usize = batch.events.iter().map(|event| 160 + event.body.len() * 2).sum();
            let bytes = 4 * (profiles + events + batch.members.len() * 48);
            let weight = (bytes as u32).min(24 << 20);
            let slot = tokio::select! {
                permit = self.roster_replies.clone().acquire_many_owned(weight) => permit,
                () = self.relay.stopped() => return Err(relay::SHUTTING_DOWN),
            }
            .map_err(|_| relay::SHUTTING_DOWN)?;
            Some(Box::new(slot) as Box<dyn Send + Sync>)
        } else {
            None
        };
        let mut reply = Reply::json(batch_json(batch));
        reply.hold = hold;
        Ok(reply)
    }
}

/// Who sends a room command, beyond its membership.
#[derive(Clone, Debug, Default)]
pub struct Caller {
    /// The site session, or in open mode the client address.
    pub principal: String,
    /// True when this caller may start a remote download: the operator enabled it, the
    /// caller is signed in to a site with a key, and the request arrived over HTTPS.
    pub remote_fetch: bool,
}

pub fn number(value: Option<&str>, min: i64, max: i64) -> Result<i64> {
    let n: i64 = value.and_then(|v| v.parse().ok()).ok_or(Failure::new(400, "Invalid number."))?;
    require(n >= min && n <= max, 400, "Number is out of range.")?;
    Ok(n)
}

/// Seconds a client should wait before retrying a request that failed with `status`.
pub fn retry_after(status: u16) -> Option<u32> {
    match status {
        429 => Some(1),
        503 => Some(2),
        _ => None,
    }
}

/// Values written here are validated identifiers, protocol constants, numbers or Base64.
/// `remote_fetch` advertises that this membership may start remote downloads.
pub fn admission_json(joined: &relay::Joined, limits: &relay::Limits, remote_fetch: bool) -> String {
    let mut json = format!(
        "{{\"token\":\"{}\",\"member\":\"{}\",\"cursor\":{},\"floor\":{},\"transport\":\"{}\",\"chunkWindow\":{},\"maxFileSize\":{}",
        joined.token,
        joined.member,
        joined.cursor,
        joined.floor,
        joined.transport.name(),
        limits.reader_window,
        limits.file_size_limit()
    );
    if let Some(ticket) = &joined.resume_ticket {
        let _ = write!(json, ",\"resumeTicket\":\"{ticket}\",\"textCount\":{}", joined.text_count);
    }
    if let Some(channel) = &joined.channel {
        let _ = write!(json, ",\"publicKey\":\"{}\"", channel.public_key);
    }
    if joined.created {
        json.push_str(",\"created\":true");
    }
    if let Some(theme) = &joined.theme {
        let _ = write!(json, ",\"theme\":\"{theme}\"");
    }
    let _ = write!(json, ",\"policy\":{}", policy_json(limits, remote_fetch));
    if let Some(ms) = joined.lifetime_remaining_ms {
        let _ = write!(json, ",\"lifetimeRemainingMs\":{ms}");
    }
    if let Some(remaining) = joined.messages_remaining {
        let _ = write!(json, ",\"messagesRemaining\":{remaining}");
    }
    if remote_fetch {
        json.push_str(",\"remoteFetch\":true");
    }
    json.push('}');
    json
}

pub fn batch_json(batch: &Batch) -> String {
    let mut json = String::with_capacity(256 + batch.events.iter().map(|e| e.body.len() * 4 / 3 + 160).sum::<usize>());
    json.push_str("{\"events\":[");
    for (i, e) in batch.events.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        let _ = write!(
            json,
            "{{\"seq\":{},\"from\":\"{}\",\"id\":\"{}\",\"kind\":\"{}\",\"body\":\"",
            e.sequence, e.sender, e.id, e.kind
        );
        STANDARD.encode_string(&e.body, &mut json);
        json.push_str("\"}");
    }
    json.push(']');
    if let Some(count) = batch.text_count {
        let _ = write!(json, ",\"textCount\":{count}");
    }
    if let Some(remaining) = batch.messages_remaining {
        let _ = write!(json, ",\"messagesRemaining\":{remaining}");
    }
    if batch.roster {
        json.push_str(",\"members\":[");
        for (i, m) in batch.members.iter().enumerate() {
            if i > 0 {
                json.push(',');
            }
            let _ = write!(json, "\"{m}\"");
        }
        json.push(']');
    }
    if let Some(profiles) = &batch.profiles {
        json.push_str(",\"profiles\":[");
        for (index, profile) in profiles.iter().enumerate() {
            if index > 0 {
                json.push(',');
            }
            let _ = write!(json, "{{\"from\":\"{}\",\"body\":\"", profile.from);
            STANDARD.encode_string(&profile.body, &mut json);
            json.push_str("\"}");
        }
        json.push(']');
    }
    let _ = write!(
        json,
        ",\"presence\":{},\"cursor\":{},\"gap\":{},\"work\":{},\"demands\":[",
        batch.presence, batch.cursor, batch.gap, batch.work
    );
    for (i, d) in batch.demands.iter().enumerate() {
        if i > 0 {
            json.push(',');
        }
        let _ = write!(json, "{{\"file\":\"{}\",\"index\":{},\"serial\":{}}}", d.file, d.index, d.serial);
    }
    json.push_str("]}");
    json
}

fn audience_json(audience: &[String]) -> String {
    let mut json = String::from("[");
    for (index, member) in audience.iter().enumerate() {
        if index > 0 {
            json.push(',');
        }
        let _ = write!(json, "\"{member}\"");
    }
    json.push(']');
    json
}

/// Runs one authenticated room command.
pub async fn dispatch<W: RoomWire>(rooms: &Rooms, wire: &mut W, caller: &Caller) -> Result<Reply, Error> {
    let relay = &rooms.relay;
    let (rid, token, method) = (wire.room().to_owned(), wire.token().to_owned(), wire.method().to_owned());
    let endpoint = wire.endpoint().to_owned();
    let p: Vec<&str> = endpoint.split('/').collect();
    let route = p[0];
    if matches!(route, "files" | "receipts") {
        Failure::coded(403, "This room does not allow file sharing.", "file_sharing_disabled")
            .check(relay.limits().file_sharing)?;
    }
    if p.len() == 1 && route == "profile" && method == "PUT" {
        let body = wire.body(relay::PROFILE_LIMIT).await?;
        relay.profile(&rid, &token, body)?;
        return Ok(Reply::no_content());
    }
    if p.len() == 1 && route == "events" && method == "GET" {
        let after = number(wire.field(Field::After), 0, i64::MAX)?;
        let presence = number(wire.field(Field::Presence), -1, i64::MAX)?;
        let work = number(wire.field(Field::Work), -1, i64::MAX)?;
        let wait = number(wire.field(Field::Wait), 0, 20)?;
        let batch = relay.poll(&rid, &token, after, presence, work, wait as u64).await?;
        return Ok(rooms.batch_reply(&batch).await?);
    }
    if p.len() == 1 && route == "session" && method == "DELETE" {
        wire.empty_body().await?;
        relay.leave(&rid, &token)?;
        return Ok(Reply::no_content());
    }
    if p.len() == 1 && route == "files" && method == "DELETE" {
        wire.empty_body().await?;
        relay.withdraw(&rid, &token)?;
        return Ok(Reply::no_content());
    }
    require(p.len() >= 2 && ids::valid(p[1], 16), 404, "Unknown resource.")?;
    let id = p[1];
    if route == "remote-fetch" {
        return remote_fetch(&rooms.fetch, wire, caller, (&rid, &token), &method, &p).await;
    }
    if p.len() == 2 && route == "messages" && method == "PUT" {
        let body = wire.body(relay.limits().max_message_bytes).await?;
        relay.message(&rid, &token, id, body)?;
    } else if p.len() == 3 && route == "receipts" && method == "PUT" {
        require(ids::valid(p[2], 16), 404, "Unknown resource.")?;
        let body = wire.body(relay::RECEIPT_LIMIT).await?;
        relay.receipt(&rid, &token, id, p[2], body)?;
    } else if route == "files" {
        if p.len() == 2 && method == "DELETE" {
            wire.empty_body().await?;
            relay.withdraw_file(&rid, &token, id)?;
        } else if p.len() == 2 && method == "GET" {
            let status = relay.file_status(&rid, &token, id)?;
            let mut json = format!("{{\"size\":{},\"sender\":{}", status.size, status.sender);
            if let Some(audience) = status.audience {
                let _ = write!(json, ",\"audience\":{}", audience_json(&audience));
            }
            json.push('}');
            return Ok(Reply::json(json));
        } else if p.len() == 2 && method == "PUT" {
            wire.empty_body().await?;
            let size = number(wire.field(Field::FileSize), 0, i64::MAX)?;
            relay.start_file(&rid, &token, id, size)?;
        } else if p.len() == 3 && p[2] == "offer" && method == "PUT" {
            // With a size, the offer also starts the file, so sharing takes one request.
            let size = wire.field(Field::FileSize).filter(|v| !v.is_empty());
            let size = size.map(|v| number(Some(v), 0, i64::MAX)).transpose()?;
            let body = wire.body(relay::OFFER_LIMIT).await?;
            if let Some(size) = size {
                relay.start_file(&rid, &token, id, size)?;
            }
            if let Some(audience) = relay.offer(&rid, &token, id, body)? {
                return Ok(Reply::json(format!("{{\"audience\":{}}}", audience_json(&audience))));
            }
        } else if p.len() == 4 && p[2] == "recipients" && method == "PUT" {
            require(ids::valid(p[3], 16), 404, "Unknown resource.")?;
            wire.empty_body().await?;
            let (added, total) = relay.share_again(&rid, &token, id, p[3])?;
            return Ok(Reply::json(format!("{{\"added\":{added},\"total\":{total}}}")));
        } else if p.len() == 3 && p[2] == "digest" && method == "PUT" {
            let body = wire.body(relay::DIGEST_LIMIT).await?;
            relay.put_digest(&rid, &token, id, body)?;
        } else if p.len() == 3 && p[2] == "digest" && method == "GET" {
            return Ok(Reply::new(200, "application/octet-stream", relay.digest(&rid, &token, id)?));
        } else if p.len() == 5 && p[2] == "chunks" && p[4] == "fresh" && method == "GET" {
            // A new upload of a chunk whose cached copy the reader found damaged.
            let index = number(Some(p[3]), 0, i32::MAX as i64)? as i32;
            let delivery = relay.read_chunk(&rid, &token, id, index, true).await?;
            let mut reply = Reply::new(200, "application/octet-stream", delivery.bytes);
            reply.hold = Some(Box::new(delivery.memory));
            return Ok(reply);
        } else if p.len() == 4 && p[2] == "chunks" {
            let index = number(Some(p[3]), 0, i32::MAX as i64)? as i32;
            if method == "GET" {
                let delivery = relay.chunk(&rid, &token, id, index).await?;
                let mut reply = Reply::new(200, "application/octet-stream", delivery.bytes);
                reply.hold = Some(Box::new(delivery.memory));
                return Ok(reply);
            }
            require(method == "PUT", 405, "Unsupported method.")?;
            let upload = match relay.reserve_upload(&rid, &token, id, index) {
                Ok(upload) => upload,
                Err(failure) => {
                    // Drain the rejected chunk so the connection stays usable. A proxy that keeps
                    // connections open may otherwise lose the request that follows on it.
                    wire.discard((relay::CHUNK + relay::CHUNK_OVERHEAD) as usize).await;
                    return Err(failure.into());
                }
            };
            let body = wire.body(upload.length).await?;
            relay.put_chunk(&rid, &token, id, index, upload, body)?;
        } else {
            return Err(Failure::new(404, "Unknown file route.").into());
        }
    } else {
        return Err(Failure::new(404, "Unknown resource.").into());
    }
    Ok(Reply::no_content())
}

/// `PUT remote-fetch/{id}` starts a download with the transfer key and address in its body
/// and answers with the file's name and announced size. `GET remote-fetch/{id}/records/{n}`
/// reads a sealed record, or answers 204 when none arrived within the wait. `DELETE remote-fetch/{id}` cancels the download, or releases it
/// once the browser has verified the file.
async fn remote_fetch<W: RoomWire>(
    fetch: &RemoteFetch,
    wire: &mut W,
    caller: &Caller,
    (rid, token): (&str, &str),
    method: &str,
    p: &[&str],
) -> Result<Reply, Error> {
    let id = p[1];
    require(caller.remote_fetch, 403, "Remote fetch is not available on this connection.")?;
    if p.len() == 2 && method == "PUT" {
        let body = wire.body(fetch::START_LIMIT).await?;
        let head = fetch.start(rid, token, &caller.principal, id, &body).await?;
        return Ok(Reply::json(fetch::head_json(&head)));
    }
    if p.len() == 4 && p[2] == "records" && method == "GET" {
        let index = number(Some(p[3]), 0, u32::MAX as i64)? as u32;
        let record = fetch.read(rid, token, id, index).await?;
        // No record yet: the website is slow, and the browser asks again.
        return Ok(if record.is_empty() {
            Reply::no_content()
        } else {
            Reply::new(200, "application/octet-stream", record)
        });
    }
    if p.len() == 2 && method == "DELETE" {
        wire.empty_body().await?;
        fetch.cancel(rid, token, id)?;
        return Ok(Reply::no_content());
    }
    Err(Failure::new(404, "Unknown remote fetch route.").into())
}
