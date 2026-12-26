//! WebSocket channel checks over an in-memory connection: a command gets its reply, and a
//! payload is accepted only where a command takes one.

use bytes::{BufMut, Bytes, BytesMut};
use futures_util::{SinkExt, StreamExt};
use private_square::ids;
use private_square::relay::{Limits, Relay};
use private_square::site::SiteAccess;
use private_square::wire::socket::serve;
use private_square::wire::{Caller, Rooms};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::DuplexStream;
use tokio::sync::Semaphore;
use tokio::time::timeout;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::Role;

type Client = WebSocketStream<DuplexStream>;

fn frame(header: &str, payload: &[u8]) -> Message {
    let mut out = BytesMut::with_capacity(4 + header.len() + payload.len());
    out.put_u32(header.len() as u32);
    out.put_slice(header.as_bytes());
    out.put_slice(payload);
    Message::Binary(out.freeze())
}

/// A command frame with empty control fields.
fn call(id: u32, method: &str, endpoint: &str, payload: &[u8]) -> Message {
    frame(&format!("call\n{id}\n{method}\n{endpoint}\n\n\n\n\n"), payload)
}

/// A reader's WebSocket in a room with an offered file: (connection, file).
async fn connected() -> (Client, String) {
    let rooms = Arc::new(Rooms::new(Relay::new(Limits::default())));
    let (room, proof) = (ids::participant(), ids::session());
    let sender = rooms.relay.enter(&room, &proof, true, "owner", "raw", None).unwrap().token;
    let reader = rooms.relay.enter(&room, &proof, false, "guest", "raw", None).unwrap().token;
    let file = ids::participant();
    rooms.relay.start_file(&room, &sender, &file, 10).unwrap();
    rooms.relay.offer(&room, &sender, &file, Bytes::from(vec![1u8; 40])).unwrap();
    let site = Arc::new(SiteAccess::new(None, Arc::new(|| 0), false).unwrap());
    let caller = Caller { principal: "guest".to_owned(), remote_fetch: false };
    let permits = Arc::new(Semaphore::new(2));
    let permit = (permits.clone().try_acquire_owned().unwrap(), permits.try_acquire_owned().unwrap());
    let (near, far) = tokio::io::duplex(1 << 16);
    tokio::spawn(serve(rooms, (site, caller), room, far, permit));
    let mut client = WebSocketStream::from_raw_socket(near, Role::Client, None).await;
    client.send(frame(&format!("hello\n{reader}\n0\n-1\n-1"), &[])).await.unwrap();
    (client, file)
}

/// The next frame that is not a pushed batch.
async fn answer(client: &mut Client) -> Message {
    loop {
        let message = timeout(Duration::from_secs(5), client.next()).await.expect("a frame").expect("open").unwrap();
        match &message {
            Message::Binary(data) if data[4..].starts_with(b"batch") => continue,
            _ => return message,
        }
    }
}

async fn reply_status(client: &mut Client) -> String {
    let Message::Binary(data) = answer(client).await else { panic!("Expected a reply") };
    let header = String::from_utf8_lossy(&data[4..]).into_owned();
    header.split('\n').nth(2).unwrap().to_owned()
}

#[tokio::test]
async fn a_command_without_a_payload_gets_its_reply() {
    let (mut client, file) = connected().await;
    client.send(call(1, "GET", &format!("files/{file}"), &[])).await.unwrap();
    assert_eq!(reply_status(&mut client).await, "200");
}

#[tokio::test]
async fn a_payload_on_a_command_that_can_wait_closes_the_connection() {
    let (mut client, file) = connected().await;
    // Nobody uploads this chunk, so the command would wait for its sender.
    client.send(call(1, "GET", &format!("files/{file}/chunks/0"), &[0u8; 1024])).await.unwrap();
    let Message::Close(Some(close)) = answer(&mut client).await else { panic!("Expected a close") };
    assert_eq!(u16::from(close.code), 4400);
}

#[tokio::test]
async fn a_payload_on_a_put_without_a_body_is_refused() {
    let (mut client, file) = connected().await;
    client.send(call(1, "PUT", &format!("files/{}", ids::participant()), &[0u8; 1024])).await.unwrap();
    assert_eq!(reply_status(&mut client).await, "400");
    // The connection stays open for the next command.
    client.send(call(2, "GET", &format!("files/{file}"), &[])).await.unwrap();
    assert_eq!(reply_status(&mut client).await, "200");
}
