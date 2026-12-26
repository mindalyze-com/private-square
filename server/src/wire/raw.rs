//! Raw transport: `/api/rooms/{id}/{endpoint}` with control fields in headers and
//! end-to-end encrypted payloads as `application/octet-stream`.

use super::{Field, Reply, RoomWire};
use crate::body::{RequestBody, header};
use crate::failure::Error;
use bytes::Bytes;
use hyper::HeaderMap;

pub struct RawWire {
    room: String,
    token: String,
    method: String,
    endpoint: String,
    headers: HeaderMap,
    body: RequestBody,
}

impl RawWire {
    pub fn new(room: &str, token: &str, method: &str, endpoint: &str, headers: HeaderMap, body: RequestBody) -> Self {
        Self {
            room: room.to_owned(),
            token: token.to_owned(),
            method: method.to_owned(),
            endpoint: endpoint.to_owned(),
            headers,
            body,
        }
    }

    pub fn encode(&self, reply: Reply) -> Reply {
        reply
    }
}

impl RoomWire for RawWire {
    fn room(&self) -> &str {
        &self.room
    }

    fn token(&self) -> &str {
        &self.token
    }

    fn method(&self) -> &str {
        &self.method
    }

    fn endpoint(&self) -> &str {
        &self.endpoint
    }

    fn field(&self, field: Field) -> Option<&str> {
        header(&self.headers, field.header())
    }

    async fn body(&mut self, limit: usize) -> Result<Bytes, Error> {
        Ok(self.body.read(&self.headers, limit, "application/octet-stream").await?.freeze())
    }

    async fn empty_body(&mut self) -> Result<(), Error> {
        Ok(())
    }

    async fn discard(&mut self, limit: usize) {
        self.body.discard(limit).await
    }
}
