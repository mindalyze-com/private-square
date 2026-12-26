//! Per-membership encryption for PNG room records. Room content has its own end-to-end keys.
//!
//! Admission exchanges ephemeral P-256 keys. HKDF-SHA-256 (empty salt, info
//! `private-square/png/v1`) derives an AES-256-GCM key. Each record is a 12-byte nonce
//! followed by the ciphertext and tag. The additional data is one kind byte (0 command,
//! 1 request body, 2 response) followed by the nonce of the request's command record.
//! A record travels in the private `psQX` chunk of a fixed one-pixel grayscale PNG.

use crate::failure::{Failure, Result, require};
use crate::ids;
use base64::Engine;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD};
use base64::engine::{DecodePaddingMode, general_purpose};
use bytes::Bytes;
use ring::{aead, agreement, hkdf, rand};
use std::ops::Range;
use std::sync::LazyLock;

pub const NONCE: usize = 12;
pub const SEAL_OVERHEAD: usize = NONCE + 16;
pub const COMMAND: u8 = 0;
pub const REQUEST: u8 = 1;
pub const RESPONSE: u8 = 2;
const INFO: &[u8] = b"private-square/png/v1";
const TYPE: u32 = 0x7073_5158; // psQX, a private ancillary PNG chunk.
/// DER prefix of an uncompressed P-256 SubjectPublicKeyInfo.
const SPKI_PREFIX: [u8; 26] = [
    0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce,
    0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
];

/// Standard Base64 with optional padding.
pub const BASE64: GeneralPurpose = GeneralPurpose::new(
    &base64::alphabet::STANDARD,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

static PREFIX: LazyLock<Vec<u8>> = LazyLock::new(|| {
    general_purpose::STANDARD
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytg==")
        .expect("PNG prefix")
});
static END: LazyLock<Vec<u8>> =
    LazyLock::new(|| general_purpose::STANDARD.decode("AAAAAElFTkSuQmCC").expect("PNG end"));

/// Bytes a PNG adds around its record: signature, header and data chunks, the private
/// chunk's length, type and CRC, and the end chunk.
pub fn png_overhead() -> usize {
    PREFIX.len() + 12 + END.len()
}

pub struct PngChannel {
    /// The relay's ephemeral public key as Base64 SubjectPublicKeyInfo.
    pub public_key: String,
    key: aead::LessSafeKey,
}

fn aad(kind: u8, request_nonce: &[u8]) -> aead::Aad<Vec<u8>> {
    let mut data = Vec::with_capacity(1 + request_nonce.len());
    data.push(kind);
    data.extend_from_slice(request_nonce);
    aead::Aad::from(data)
}

fn be32(bytes: &[u8], at: usize) -> u32 {
    u32::from_be_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

impl PngChannel {
    pub fn negotiate(offered: Option<&str>) -> Result<Self> {
        let offered =
            offered.filter(|key| key.len() <= 160).ok_or(Failure::new(400, "A PNG-capable client is required."))?;
        let invalid = Failure::new(400, "Invalid PNG transport key.");
        let der = BASE64.decode(offered).map_err(|_| invalid)?;
        let point = der.strip_prefix(&SPKI_PREFIX[..]).filter(|p| p.len() == 65).ok_or(invalid)?;
        let random = rand::SystemRandom::new();
        let private = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &random).map_err(|_| invalid)?;
        let public = private.compute_public_key().map_err(|_| invalid)?;
        let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, point);
        let key = agreement::agree_ephemeral(private, &peer, |secret| {
            let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, &[]).extract(secret);
            let okm = prk.expand(&[INFO], &aead::AES_256_GCM).ok()?;
            Some(aead::UnboundKey::from(okm))
        })
        .ok()
        .flatten()
        .ok_or(invalid)?;
        let mut spki = SPKI_PREFIX.to_vec();
        spki.extend_from_slice(public.as_ref());
        Ok(Self { public_key: STANDARD.encode(spki), key: aead::LessSafeKey::new(key) })
    }

    /// Opens a record in place and returns the plaintext.
    fn open<'a>(&self, record: &'a mut [u8], kind: u8, request_nonce: &[u8]) -> Result<&'a mut [u8]> {
        require(record.len() >= SEAL_OVERHEAD, 400, "Invalid PNG record.")?;
        let (nonce, sealed) = record.split_at_mut(NONCE);
        let nonce =
            aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| Failure::new(400, "Invalid PNG record."))?;
        self.key
            .open_in_place(nonce, aad(kind, request_nonce), sealed)
            .map_err(|_| Failure::new(400, "PNG record authentication failed."))
    }

    pub fn open_command(&self, command: &mut [u8]) -> Result<Vec<u8>> {
        Ok(self.open(command, COMMAND, &[])?.to_vec())
    }

    /// Encrypts `plain` directly into a new PNG, including its authentication tag.
    pub fn seal_image(&self, plain: &[u8], kind: u8, request_nonce: &[u8]) -> Bytes {
        let size = plain.len() + SEAL_OVERHEAD;
        let mut image = Vec::with_capacity(png_overhead() + size);
        image.extend_from_slice(&PREFIX);
        image.extend_from_slice(&(size as u32).to_be_bytes());
        image.extend_from_slice(&TYPE.to_be_bytes());
        let nonce = ids::random::<NONCE>();
        image.extend_from_slice(&nonce);
        let start = image.len();
        image.extend_from_slice(plain);
        let tag = self
            .key
            .seal_in_place_separate_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aad(kind, request_nonce),
                &mut image[start..],
            )
            .expect("AES-GCM record within size limits");
        image.extend_from_slice(tag.as_ref());
        let crc = crc32fast::hash(&image[PREFIX.len() + 4..]);
        image.extend_from_slice(&crc.to_be_bytes());
        image.extend_from_slice(&END);
        Bytes::from(image)
    }

    /// Checks the PNG framing, decrypts the record in place and returns the plaintext's range.
    pub fn open_image(&self, png: &mut [u8], kind: u8, request_nonce: &[u8]) -> Result<Range<usize>> {
        let overhead = png_overhead();
        require(
            png.len() >= overhead + SEAL_OVERHEAD && png.starts_with(&PREFIX) && png.ends_with(&END),
            400,
            "Invalid room PNG.",
        )?;
        let size = png.len() - overhead;
        let at = PREFIX.len();
        require(be32(png, at) as usize == size && be32(png, at + 4) == TYPE, 400, "Invalid room PNG chunk.")?;
        let checksum = crc32fast::hash(&png[at + 4..at + 8 + size]);
        require(checksum == be32(png, at + 8 + size), 400, "Invalid room PNG checksum.")?;
        let plain = self.open(&mut png[at + 8..at + 8 + size], kind, request_nonce)?.len();
        let start = at + 8 + NONCE;
        Ok(start..start + plain)
    }
}
