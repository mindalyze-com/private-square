//! WebSocket transport for Raw memberships: `GET /api/rooms/{id}/socket`.
//!
//! The relay pushes an event batch as soon as the room changes, so chat, presence and chunk
//! demands arrive without a new request. The client sends room commands on the same
//! connection and the relay answers each one there, in any order. Every frame is binary:
//! a 4-byte big-endian header length, an ASCII header of newline-separated fields and a
//! payload.
//!
//! - Client hello, the first frame: `hello`, session token, cursor, presence, work.
//! - Client command: `call`, request ID, method, endpoint, then the control fields in
//!   [`Field::ALL`] order, empty when absent. The payload is the encrypted body. Only a
//!   `PUT` may carry one.
//! - Relay batch: `batch`. The payload is the batch JSON of a long poll.
//! - Relay reply: `reply`, request ID, HTTP status, seconds to wait before a retry (may be
//!   empty). The payload is the reply body.
//!
//! A failure of the connection itself closes it with code 4000 plus the HTTP status, such
//! as 4410 when the membership has ended. The connection lives only as long as the site
//! session that opened it: it closes with 4401 once that session is signed out or expires.

use super::{Caller, Field, Reply, RoomWire, Rooms, dispatch, number, retry_after};
use crate::failure::{Error, Failure, Result, require};
use crate::site::SiteAccess;
use crate::{ids, relay};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use bytes::{BufMut, Bytes, BytesMut};
use futures_util::{SinkExt, StreamExt};
use hyper::HeaderMap;
use hyper::header::{CONNECTION, HeaderValue, SEC_WEBSOCKET_ACCEPT, SEC_WEBSOCKET_KEY, SEC_WEBSOCKET_VERSION, UPGRADE};
use hyper::upgrade::OnUpgrade;
use hyper_util::rt::TokioIo;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Role, WebSocketConfig};

const HELLO_TIME: Duration = Duration::from_secs(10);
/// Commands one connection may have open at once; further frames wait to be read.
const COMMANDS: usize = 64;
/// The relay pushes a batch at least this often, which also keeps proxies from timing out.
const PUSH_SECONDS: u64 = 20;
const MAX_HEADER: usize = 1024;
const MAX_FRAME: usize = (relay::CHUNK + relay::CHUNK_OVERHEAD) as usize + 4 + MAX_HEADER;
const GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

fn header(headers: &HeaderMap, name: impl hyper::header::AsHeaderName) -> &str {
    headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("")
}

/// The site access and the caller whose site session a connection belongs to.
pub type SiteGrant = (Arc<SiteAccess>, Caller);

/// Checks a WebSocket handshake and answers it with HTTP 101. The connection then serves
/// the room in its own task. It holds a connection permit, as every open connection does,
/// and a WebSocket permit: WebSockets may take only part of the connections, so HTTP
/// requests always find room.
#[allow(clippy::too_many_arguments)]
pub fn accept(
    rooms: Arc<Rooms>,
    site: SiteGrant,
    connections: &Arc<Semaphore>,
    sockets: &Arc<Semaphore>,
    headers: &HeaderMap,
    upgrade: Option<OnUpgrade>,
    rid: &str,
    out: &mut HeaderMap,
) -> Result<Reply> {
    require(ids::valid(rid, 16), 404, "Unknown room route.")?;
    let upgrade_header = header(headers, UPGRADE).eq_ignore_ascii_case("websocket");
    let connection = header(headers, CONNECTION).split(',').any(|t| t.trim().eq_ignore_ascii_case("upgrade"));
    let key = header(headers, SEC_WEBSOCKET_KEY);
    let valid = upgrade_header && connection && header(headers, SEC_WEBSOCKET_VERSION) == "13" && key.len() == 24;
    require(valid, 400, "Expected a WebSocket upgrade.")?;
    let upgrade = upgrade.ok_or(Failure::new(400, "Expected a WebSocket upgrade."))?;
    let busy = |_| Failure::new(503, "The relay is busy.");
    let permit =
        (sockets.clone().try_acquire_owned().map_err(busy)?, connections.clone().try_acquire_owned().map_err(busy)?);
    let digest = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, format!("{key}{GUID}").as_bytes());
    let accepted = HeaderValue::from_str(&STANDARD.encode(digest)).map_err(|_| Failure::new(400, "Invalid key."))?;
    out.insert(UPGRADE, HeaderValue::from_static("websocket"));
    out.insert(CONNECTION, HeaderValue::from_static("Upgrade"));
    out.insert(SEC_WEBSOCKET_ACCEPT, accepted);
    let rid = rid.to_owned();
    tokio::spawn(async move {
        if let Ok(io) = upgrade.await {
            serve(rooms, site, rid, TokioIo::new(io), permit).await;
        }
    });
    Ok(Reply { status: 101, content_type: None, body: Bytes::new(), hold: None, retry_after: None })
}

fn frame(header: &str, body: &[u8]) -> Bytes {
    let mut out = BytesMut::with_capacity(4 + header.len() + body.len());
    out.put_u32(header.len() as u32);
    out.put_slice(header.as_bytes());
    out.put_slice(body);
    out.freeze()
}

/// Splits a frame into its header fields and payload.
fn parse(data: &Bytes) -> Option<(Vec<String>, Bytes)> {
    let length = u32::from_be_bytes(data.get(..4)?.try_into().ok()?) as usize;
    if length > MAX_HEADER || data.len() < 4 + length {
        return None;
    }
    let header = std::str::from_utf8(&data[4..4 + length]).ok().filter(|h| h.is_ascii())?;
    Some((header.split('\n').map(str::to_owned).collect(), data.slice(4 + length..)))
}

fn close(failure: Failure) -> Message {
    Message::Close(Some(CloseFrame { code: CloseCode::from(4000 + failure.status), reason: failure.message.into() }))
}

/// A message for the writer and what it must keep alive until the message is written.
struct Outgoing {
    message: Message,
    hold: Option<Box<dyn Send + Sync>>,
}

/// A room command received as a frame.
struct SocketWire {
    room: String,
    token: String,
    fields: Vec<String>,
    body: Bytes,
}

impl RoomWire for SocketWire {
    fn room(&self) -> &str {
        &self.room
    }

    fn token(&self) -> &str {
        &self.token
    }

    fn method(&self) -> &str {
        &self.fields[2]
    }

    fn endpoint(&self) -> &str {
        &self.fields[3]
    }

    fn field(&self, field: Field) -> Option<&str> {
        let index = Field::ALL.iter().position(|&f| f == field)?;
        Some(&self.fields[4 + index])
    }

    async fn body(&mut self, limit: usize) -> Result<Bytes, Error> {
        require(self.body.len() <= limit, 413, "Payload too large.")?;
        require(self.body.len() >= 16, 400, "Invalid encrypted payload.")?;
        Ok(std::mem::take(&mut self.body))
    }

    async fn empty_body(&mut self) -> Result<(), Error> {
        require(self.body.is_empty(), 400, "Unexpected payload.")?;
        Ok(())
    }

    async fn discard(&mut self, _: usize) {
        // The frame has already been read; release it now.
        self.body = Bytes::new();
    }
}

/// Checks the hello frame: (token, cursor, presence, work).
fn hello(rooms: &Rooms, rid: &str, fields: &[String]) -> Result<(String, i64, i64, i64)> {
    require(fields.len() == 5 && fields[0] == "hello", 400, "Expected a hello frame.")?;
    rooms.relay.authenticate(rid, &fields[1])?;
    let after = number(Some(&fields[2]), 0, i64::MAX)?;
    let presence = number(Some(&fields[3]), -1, i64::MAX)?;
    let work = number(Some(&fields[4]), -1, i64::MAX)?;
    Ok((fields[1].clone(), after, presence, work))
}

async fn command(
    rooms: &Rooms,
    caller: &Caller,
    rid: String,
    token: String,
    fields: Vec<String>,
    body: Bytes,
) -> Reply {
    let versioned = rooms.relay.versioned(&rid, &token);
    if let Err(failure) = rooms.relay.authenticate(&rid, &token) {
        return Reply::failure_for(failure, versioned);
    }
    let mut wire = SocketWire { room: rid, token, fields, body };
    match dispatch(rooms, &mut wire, caller).await {
        Ok(reply) => reply,
        Err(Error::Fail(failure)) => Reply::failure_for(failure, versioned),
        Err(Error::Abort(_)) => Reply::failure(Failure::new(400, "Invalid room command.")),
    }
}

fn config() -> WebSocketConfig {
    // Small read buffers keep idle connections cheap; a chunk frame is read into its own buffer.
    WebSocketConfig::default()
        .read_buffer_size(4096)
        .write_buffer_size(0)
        .max_message_size(Some(MAX_FRAME))
        .max_frame_size(Some(MAX_FRAME))
}

/// Serves one WebSocket in a single task: pushed batches, command replies and incoming
/// frames share one loop, which keeps an idle socket small. Commands run in their own tasks.
pub async fn serve<S: AsyncRead + AsyncWrite + Unpin>(
    rooms: Arc<Rooms>,
    (site, caller): SiteGrant,
    rid: String,
    io: S,
    permit: (OwnedSemaphorePermit, OwnedSemaphorePermit),
) {
    let _permit = permit;
    let mut sign_outs = site.sign_outs();
    let mut socket = WebSocketStream::from_raw_socket(io, Role::Server, Some(config())).await;
    let first_message = tokio::select! {
        message = tokio::time::timeout(HELLO_TIME, socket.next()) => message,
        _ = rooms.relay.stopped() => {
            let _ = socket.send(close(relay::SHUTTING_DOWN)).await;
            return;
        }
    };
    let first = match first_message {
        Ok(Some(Ok(Message::Binary(data)))) => parse(&data),
        _ => None,
    };
    let started =
        first.ok_or(Failure::new(400, "Expected a hello frame.")).and_then(|(fields, _)| hello(&rooms, &rid, &fields));
    let (token, mut after, mut presence, mut work) = match started {
        Ok(started) => started,
        Err(failure) => {
            let _ = socket.send(close(failure)).await;
            return;
        }
    };
    if site.room_invites_only()
        && let Err(failure) = rooms.relay.check_principal(&rid, &token, &caller.principal)
    {
        let _ = socket.send(close(failure)).await;
        return;
    }
    // Replies of running commands. Its capacity equals the command limit, so a reply never waits.
    let (tx, mut rx) = mpsc::channel::<Outgoing>(COMMANDS);
    let open = Arc::new(Semaphore::new(COMMANDS));
    let relay = &rooms.relay;
    // Pushes every change of the room, as a long poll would return it.
    let mut push = std::pin::pin!(relay.poll(&rid, &token, after, presence, work, PUSH_SECONDS));
    loop {
        tokio::select! {
            Ok(()) = sign_outs.changed() => {
                if let Err(failure) = site.renew(&caller.principal) {
                    let _ = socket.send(close(failure)).await;
                    break;
                }
            }
            batch = &mut push => match batch.and_then(|batch| site.renew(&caller.principal).map(|_| batch)) {
                Ok(batch) => {
                    (after, presence, work) = (batch.cursor, batch.presence, batch.work);
                    let reply = match rooms.batch_reply(&batch).await {
                        Ok(reply) => reply,
                        Err(failure) => {
                            let _ = socket.send(close(failure)).await;
                            break;
                        }
                    };
                    let message = Message::Binary(frame("batch", &reply.body));
                    if socket.send(message).await.is_err() {
                        break;
                    }
                    push.set(relay.poll(&rid, &token, after, presence, work, PUSH_SECONDS));
                }
                Err(failure) => {
                    let _ = socket.send(close(failure)).await;
                    break;
                }
            },
            Some(out) = rx.recv() => {
                if socket.send(out.message).await.is_err() {
                    break;
                }
                drop(out.hold);
            }
            message = socket.next() => {
                let data = match message {
                    Some(Ok(Message::Binary(data))) => data,
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => continue,
                };
                // Only a PUT carries a payload. Other commands can wait for a sender or an
                // event, and a payload kept that long would take memory outside every budget.
                let call = parse(&data).filter(|(f, body)| {
                    f.len() == 4 + Field::ALL.len() && f[0] == "call" && (f[2] == "PUT" || body.is_empty())
                });
                let Some((fields, body)) = call else {
                    let _ = socket.send(close(Failure::new(400, "Invalid room command."))).await;
                    break;
                };
                if let Err(failure) = site.renew(&caller.principal) {
                    let _ = socket.send(close(failure)).await;
                    break;
                }
                // Waits only while all commands run; their replies fit the channel.
                let Ok(permit) = open.clone().acquire_owned().await else { break };
                let (rooms, caller, rid, token, tx) = (rooms.clone(), caller.clone(), rid.clone(), token.clone(), tx.clone());
                tokio::spawn(async move {
                    let _permit = permit;
                    let id = fields[1].clone();
                    let reply = command(&rooms, &caller, rid, token, fields, body).await;
                    let retry = reply.retry_after.or_else(|| retry_after(reply.status)).map_or(String::new(), |s| s.to_string());
                    let message = Message::Binary(frame(&format!("reply\n{id}\n{}\n{retry}", reply.status), &reply.body));
                    let _ = tx.send(Outgoing { message, hold: reply.hold }).await;
                });
            }
        }
    }
    let _ = socket.close(None).await;
}
