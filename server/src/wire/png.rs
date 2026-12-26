//! PNG transport: every room command goes to `/api/room.png`. GET carries reads and POST
//! carries writes. The `X-Room-Request` header holds an encrypted command record with the
//! method, endpoint and control fields. Bodies and responses are one-pixel PNGs whose
//! private chunk holds a record bound to that command's nonce.

use super::{Field, Reply, RoomWire};
use crate::body::{RequestBody, header};
use crate::failure::{Error, Failure, Result, require};
use crate::png::{BASE64, NONCE, PngChannel, REQUEST, RESPONSE, SEAL_OVERHEAD, png_overhead};
use crate::relay::PngSession;
use base64::Engine;
use bytes::Bytes;
use hyper::HeaderMap;
use std::sync::Arc;

const INVALID: Failure = Failure::new(400, "Invalid room command.");

pub struct PngWire {
    room: String,
    token: String,
    fields: Vec<String>,
    channel: Arc<PngChannel>,
    nonce: [u8; NONCE],
    headers: HeaderMap,
    body: RequestBody,
}

impl PngWire {
    pub fn new(
        http_method: &str,
        headers: HeaderMap,
        body: RequestBody,
        session: PngSession,
        token: &str,
    ) -> Result<Self> {
        let command = header(&headers, "X-Room-Request").filter(|c| c.len() <= 512).ok_or(INVALID)?;
        let mut record = BASE64.decode(command).map_err(|_| INVALID)?;
        let plain = session.channel.open_command(&mut record)?;
        // Each byte is one ASCII character; anything else cannot match a route or field.
        let text: String = plain.iter().map(|&b| if b.is_ascii() { b as char } else { '\u{fffd}' }).collect();
        let fields: Vec<String> = text.split('\n').map(str::to_owned).collect();
        require(fields.len() == 2 + Field::ALL.len(), INVALID.status, INVALID.message)?;
        let outer = if fields[0] == "GET" { "GET" } else { "POST" };
        require(http_method == outer, 405, "Invalid PNG request method.")?;
        let mut nonce = [0; NONCE];
        nonce.copy_from_slice(&record[..NONCE]);
        Ok(Self { room: session.room, token: token.to_owned(), fields, channel: session.channel, nonce, headers, body })
    }

    /// Seals every reply, errors included, in a PNG bound to this command.
    pub fn encode(&self, reply: Reply) -> Reply {
        // A PNG acknowledgement needs a response body; HTTP 204 forbids one.
        let status = if reply.status == 204 { 200 } else { reply.status };
        let image = self.channel.seal_image(&reply.body, RESPONSE, &self.nonce);
        Reply { status, content_type: Some("image/png"), body: image, ..reply }
    }
}

impl RoomWire for PngWire {
    fn room(&self) -> &str {
        &self.room
    }

    fn token(&self) -> &str {
        &self.token
    }

    fn method(&self) -> &str {
        &self.fields[0]
    }

    fn endpoint(&self) -> &str {
        &self.fields[1]
    }

    fn field(&self, field: Field) -> Option<&str> {
        let index = Field::ALL.iter().position(|&f| f == field)?;
        Some(&self.fields[2 + index])
    }

    async fn body(&mut self, limit: usize) -> Result<Bytes, Error> {
        let bound = limit + png_overhead() + SEAL_OVERHEAD;
        let mut image = self.body.read(&self.headers, bound, "image/png").await?;
        let plain = self.channel.open_image(&mut image, REQUEST, &self.nonce)?;
        let plain = image.freeze().slice(plain);
        require(limit == 0 || plain.len() >= 16, 400, "Invalid encrypted payload.")?;
        Ok(plain)
    }

    async fn empty_body(&mut self) -> Result<(), Error> {
        self.body(0).await.map(drop)
    }

    async fn discard(&mut self, limit: usize) {
        self.body.discard(limit + png_overhead() + SEAL_OVERHEAD).await
    }
}
