//! Bounded request body reading with the relay's size and content-type rules.

use crate::failure::{Error, Failure, require};
use bytes::{Bytes, BytesMut};
use http_body_util::BodyExt;
use hyper::HeaderMap;
use hyper::body::Incoming;
use hyper::header::{CONTENT_LENGTH, CONTENT_TYPE};
use tokio::time::Instant;

/// A body buffer starts this small. It grows as data arrives, so a declared length alone
/// takes no memory.
const FIRST_BUFFER: usize = 16 * 1024;

const TIMEOUT: Error = Error::Abort("request body timed out");
const BROKEN: Error = Error::Abort("request body ended early");

pub fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// A request body that can be read once, before a deadline.
pub struct RequestBody {
    body: Option<Incoming>,
    deadline: Instant,
}

impl RequestBody {
    pub fn new(body: Incoming, deadline: Instant) -> Self {
        Self { body: Some(body), deadline }
    }

    /// Reads until the body ends or holds more than `stop_after` bytes.
    pub async fn read_up_to(&mut self, stop_after: usize, capacity: usize) -> Result<BytesMut, Error> {
        let expected = capacity.min(stop_after);
        let mut out = BytesMut::with_capacity(expected.min(FIRST_BUFFER));
        let Some(body) = self.body.as_mut() else { return Ok(out) };
        while out.len() <= stop_after {
            let frame = tokio::time::timeout_at(self.deadline, body.frame()).await.map_err(|_| TIMEOUT)?;
            match frame {
                None => {
                    self.body = None;
                    break;
                }
                Some(Err(_)) => return Err(BROKEN),
                Some(Ok(frame)) => {
                    if let Ok(data) = frame.into_data() {
                        make_room(&mut out, data.len(), expected);
                        out.extend_from_slice(&data);
                    }
                }
            }
        }
        Ok(out)
    }

    /// Reads and drops up to `limit` bytes frame by frame, holding no more than one frame,
    /// so a rejected upload keeps the connection usable without taking memory.
    pub async fn discard(&mut self, limit: usize) {
        let mut seen = 0;
        while seen <= limit
            && let Some(body) = self.body.as_mut()
        {
            match tokio::time::timeout_at(self.deadline, body.frame()).await {
                Ok(Some(Ok(frame))) => seen += frame.data_ref().map_or(0, |d| d.len()),
                _ => self.body = None,
            }
        }
    }

    /// Reads an encrypted payload of 16 to `limit` bytes with the given content type.
    pub async fn read(&mut self, headers: &HeaderMap, limit: usize, content_type: &str) -> Result<BytesMut, Error> {
        let typed = header(headers, CONTENT_TYPE.as_str()).is_some_and(|t| t.eq_ignore_ascii_case(content_type));
        require(typed, 415, "Expected encrypted binary content.")?;
        if let Some(length) = header(headers, CONTENT_LENGTH.as_str()) {
            let declared: u64 = length.parse().map_err(|_| Failure::new(400, "Invalid number."))?;
            require(declared <= i32::MAX as u64, 400, "Number is out of range.")?;
            require(declared <= limit as u64, 413, "Payload too large.")?;
            require(declared >= 16, 400, "Invalid encrypted payload.")?;
            let declared = declared as usize;
            let bytes = self.read_up_to(declared, declared).await?;
            if bytes.len() != declared {
                return Err(BROKEN);
            }
            return Ok(bytes);
        }
        let bytes = self.read_up_to(limit, limit).await?;
        require(bytes.len() <= limit, 413, "Payload too large.")?;
        require(bytes.len() >= 16, 400, "Invalid encrypted payload.")?;
        Ok(bytes)
    }
}

/// Makes room for `more` bytes. The buffer grows fourfold, and takes `expected`, the size
/// the body should end with, once that is near. A complete body leaves no spare capacity.
fn make_room(out: &mut BytesMut, more: usize, expected: usize) {
    let needed = out.len() + more;
    if needed <= out.capacity() {
        return;
    }
    let grown = out.capacity() * 4;
    let capacity = if grown >= expected / 2 { expected } else { grown };
    let mut larger = BytesMut::with_capacity(needed.max(capacity));
    larger.extend_from_slice(out);
    *out = larger;
}

/// Reads a short body into memory, for the site key.
pub async fn small(body: &mut RequestBody, stop_after: usize) -> Result<Bytes, Error> {
    Ok(body.read_up_to(stop_after, 256).await?.freeze())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_body_buffer_grows_with_its_data_and_ends_exact() {
        let expected = (1 << 20) + 68;
        let mut out = BytesMut::with_capacity(expected.min(FIRST_BUFFER));
        let mut sizes = vec![out.capacity()];
        while out.len() < expected {
            let data = vec![7u8; 8192.min(expected - out.len())];
            make_room(&mut out, data.len(), expected);
            out.extend_from_slice(&data);
            if sizes.last() != Some(&out.capacity()) {
                sizes.push(out.capacity());
            }
        }
        assert_eq!(sizes, [16 << 10, 64 << 10, 256 << 10, expected]);
        assert!(out.iter().all(|&byte| byte == 7));

        // More data than expected still fits; the caller rejects it by its length.
        make_room(&mut out, 100, expected);
        assert!(out.capacity() >= expected + 100);
    }
}
