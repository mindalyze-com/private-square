//! Room transport creation and admission, PNG session expiry, isolated channel keys,
//! decodable one-pixel PNGs, and record authentication.

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use private_square::failure::Failure;
use private_square::ids;
use private_square::png::{NONCE, PngChannel, RESPONSE};
use private_square::relay::{CHUNK, CHUNK_OVERHEAD, Limits, Relay, SESSION_TTL, Transport};
use ring::{aead, agreement, hkdf, rand};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};

/// DER prefix of an uncompressed P-256 SubjectPublicKeyInfo, as WebCrypto exports it.
const SPKI: &str = "3059301306072a8648ce3d020106082a8648ce3d030107034200";

fn fails<T>(status: u16, result: Result<T, Failure>) {
    match result {
        Err(failure) => assert_eq!(failure.status, status, "{failure}"),
        Ok(_) => panic!("Expected {status}"),
    }
}

fn spki(point: &[u8]) -> Vec<u8> {
    let mut der: Vec<u8> =
        (0..SPKI.len()).step_by(2).map(|i| u8::from_str_radix(&SPKI[i..i + 2], 16).unwrap()).collect();
    der.extend_from_slice(point);
    der
}

fn client_key() -> (agreement::EphemeralPrivateKey, String) {
    let private = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rand::SystemRandom::new()).unwrap();
    let public = STANDARD.encode(spki(private.compute_public_key().unwrap().as_ref()));
    (private, public)
}

/// Derives the channel key the way the browser does with WebCrypto.
fn browser_channel_key(private: agreement::EphemeralPrivateKey, server: &str) -> aead::LessSafeKey {
    let der = STANDARD.decode(server).unwrap();
    let point = der.strip_prefix(&spki(&[])[..]).unwrap();
    let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, point);
    agreement::agree_ephemeral(private, &peer, |secret| {
        let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, &[]).extract(secret);
        let okm = prk.expand(&[b"private-square/png/v1"], &aead::AES_256_GCM).unwrap();
        aead::LessSafeKey::new(aead::UnboundKey::from(okm))
    })
    .unwrap()
}

#[test]
fn png_transport() {
    let (_, client) = client_key();
    let clock = Arc::new(AtomicI64::new(0));
    let source = clock.clone();
    let relay = Relay::with_clock(Limits::default(), Arc::new(move || source.load(Ordering::SeqCst)));
    let proof = ids::session();
    fails(400, relay.enter("p", &proof, true, "owner", "unknown", Some(&client)));
    fails(400, relay.enter("p", &proof, true, "owner", "png", None));
    fails(400, relay.enter("p", &proof, true, "owner", "png", Some("bad!")));
    let raw = relay.enter("r", &proof, true, "owner", "raw", None).unwrap();
    let png = relay.enter("p", &proof, true, "owner", "png", Some(&client)).unwrap();
    fails(403, relay.enter("p", &ids::session(), false, "owner", "raw", None));
    // Each member gets the transport it asks for, whatever the creator chose.
    fails(400, relay.enter("p", &proof, false, "guest", "png", None));
    let mixed = relay.enter("p", &proof, false, "guest", "raw", Some(&client)).unwrap();
    assert!(mixed.transport == Transport::Raw && mixed.channel.is_none());
    let guest = relay.enter("p", &proof, false, "guest", "png", Some(&client)).unwrap();
    let (png_channel, guest_channel) = (png.channel.clone().unwrap(), guest.channel.clone().unwrap());
    assert!(guest.transport == Transport::Png && png_channel.public_key != guest_channel.public_key);
    assert_eq!(relay.enter("r", &proof, false, "guest", "png", Some(&client)).unwrap().transport, Transport::Png);
    fails(409, relay.png_session(&raw.token));
    fails(409, relay.png_session(&mixed.token));
    fails(409, relay.authenticate("p", &png.token));
    relay.authenticate("p", &mixed.token).unwrap();
    assert_eq!(relay.png_session(&png.token).unwrap().room, "p");

    let mut nonce = [0u8; NONCE];
    let data = vec![0u8; (CHUNK + CHUNK_OVERHEAD) as usize];
    let image = png_channel.seal_image(&data, RESPONSE, &nonce).to_vec();
    let decoder = png::Decoder::new(std::io::Cursor::new(image.clone()));
    let reader = decoder.read_info().unwrap();
    assert_eq!((reader.info().width, reader.info().height), (1, 1));
    let opened = |channel: &PngChannel, image: &[u8], kind: u8, nonce: &[u8]| {
        let mut copy = image.to_vec();
        channel.open_image(&mut copy, kind, nonce).map(|range| copy[range].to_vec())
    };
    assert_eq!(opened(&png_channel, &image, RESPONSE, &nonce).unwrap(), data);
    fails(400, opened(&guest_channel, &image, RESPONSE, &nonce));
    fails(400, opened(&png_channel, &image, 1, &nonce));
    nonce[0] += 1;
    fails(400, opened(&png_channel, &image, RESPONSE, &nonce));
    nonce[0] -= 1;
    let mut image = image;
    for at in [0, 55, 59, 70, image.len() - 13, image.len() - 1] {
        image[at] ^= 1;
        fails(400, opened(&png_channel, &image, RESPONSE, &nonce));
        image[at] ^= 1;
    }
    fails(400, opened(&png_channel, &[0u8; 2], RESPONSE, &nonce));
    relay.leave("p", &guest.token).unwrap();
    fails(410, relay.png_session(&guest.token));
    clock.fetch_add(SESSION_TTL, Ordering::SeqCst);
    fails(410, relay.png_session(&png.token));
}

#[test]
fn browser_key_derivation_matches() {
    let (private, public) = client_key();
    let channel = PngChannel::negotiate(Some(&public)).unwrap();
    let key = browser_channel_key(private, &channel.public_key);
    let request_nonce = ids::random::<NONCE>();
    let message = b"{\"events\":[]}".to_vec();
    let image = channel.seal_image(&message, RESPONSE, &request_nonce).to_vec();
    // Locate the record as the client does: after the fixed prefix, length and type.
    let at = image.windows(4).position(|w| w == b"psQX").unwrap() + 4;
    let size = u32::from_be_bytes(image[at - 8..at - 4].try_into().unwrap()) as usize;
    let mut record = image[at..at + size].to_vec();
    let (nonce, sealed) = record.split_at_mut(NONCE);
    let mut aad = vec![RESPONSE];
    aad.extend_from_slice(&request_nonce);
    let plain = key
        .open_in_place(aead::Nonce::try_assume_unique_for_key(nonce).unwrap(), aead::Aad::from(aad), sealed)
        .unwrap();
    assert_eq!(plain, &message[..]);

    // A client-sealed command opens on the relay.
    let mut command = ids::random::<NONCE>().to_vec();
    let mut text = b"GET\nevents\n0\n-1\n-1\n20\n".to_vec();
    let tag = key
        .seal_in_place_separate_tag(
            aead::Nonce::try_assume_unique_for_key(&command).unwrap(),
            aead::Aad::from([0u8]),
            &mut text,
        )
        .unwrap();
    command.extend_from_slice(&text);
    command.extend_from_slice(tag.as_ref());
    assert_eq!(channel.open_command(&mut command).unwrap(), b"GET\nevents\n0\n-1\n-1\n20\n");
}
