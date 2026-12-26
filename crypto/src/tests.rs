use super::*;
use std::mem::{offset_of, size_of};

const ROOT: [u8; 32] = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30,
    31,
];

fn hex(input: &str) -> Vec<u8> {
    (0..input.len()).step_by(2).map(|i| u8::from_str_radix(&input[i..i + 2], 16).unwrap()).collect()
}

fn prepare(key: &[u8], input: &[u8]) {
    WORK.with_borrow_mut(|w| {
        w.key.copy_from_slice(key);
        w.nonce.fill(7);
        w.position = 3_u32.to_be_bytes();
        w.data[..input.len()].copy_from_slice(input);
    });
}

#[test]
fn browser_layout() {
    assert_eq!(offset_of!(Workspace, key), 0);
    assert_eq!(offset_of!(Workspace, position), 32);
    assert_eq!(offset_of!(Workspace, nonce), 36);
    assert_eq!(offset_of!(Workspace, data), 60);
    assert_eq!(size_of::<Workspace>(), MAX + 76);
    assert_eq!(workspace(), workspace());
}

// Generated independently with Python hashlib.blake2b, key=bytes(range(32)), digest_size=32.
#[test]
fn distinct_purposes_match_known_keys() {
    for (label, expected) in [
        ("join", "72eed9d595ee3846278cf027911f35dd94acc7f82518d3093dd1a015af1dd4d1"),
        ("local-transfers", "9011a2932424a4ecbc4bcae1b80a39ffa061848cb077623db4751d4aa1c03a5b"),
        ("inner/event/member/message/text", "2cfc2676d7f21a10a0bcfd8b7e971288526f87ed83a71bd3b69b9721104e0365"),
        ("outer/event/member/message/text", "484f9a528a06010ce74e16fa1c9a4223dc3c8a58f1bc64f8ffccebade2d66d6e"),
        ("inner/file/member/file", "216b43861c72048597fe83d80b3cc671ac11eab183d491df1ed8956913fd8113"),
    ] {
        let context = format!("private-square/v2/1111111111111111/{label}");
        prepare(&ROOT, context.as_bytes());
        assert!(derive(context.len()));
        WORK.with_borrow(|w| assert_eq!(w.key.as_slice(), hex(expected), "{label}"));
    }
}

// Native libsodium XChaCha20-Poly1305 with a 24-byte nonce of repeated 0x07.
#[test]
fn matches_libsodium_for_events_and_chunks() {
    let inner = hex("2cfc2676d7f21a10a0bcfd8b7e971288526f87ed83a71bd3b69b9721104e0365");
    for (key, text, aad_len, expected) in [
        (ROOT.as_slice(), "", 0, "11a33f3af92eed972302fce637fd6c34"),
        (&inner, r#"{"text":"test"}"#, 0, "dac42dc32ac7ad33123d7d4450c6d9c9c1aec90a2da9211e80d3e747b5010f"),
        (&ROOT, "room chunk", 4, "94d034b57e0aace112f14b8ce2a22de254530ecd97ba6bc33d67"),
    ] {
        prepare(key, text.as_bytes());
        assert!(seal(text.len(), aad_len));
        WORK.with_borrow(|w| assert_eq!(w.data[..text.len() + TAG], hex(expected)));
        prepare(key, &hex(expected));
        assert!(open(text.len(), aad_len));
        WORK.with_borrow(|w| assert_eq!(&w.data[..text.len()], text.as_bytes()));
    }
}

#[test]
fn rejects_wrong_key_nonce_position_body_or_tag() {
    for field in 0..6 {
        prepare(&ROOT, b"test");
        assert!(seal(4, 4));
        WORK.with_borrow_mut(|w| match field {
            0 => w.key[0] ^= 1,
            1 => w.nonce[23] ^= 1,
            2 => w.position[3] ^= 1,
            3 => w.data[0] ^= 1,
            4 => w.data[4 + TAG - 1] ^= 1,
            _ => (),
        });
        assert!(!open(4, if field == 5 { 0 } else { 4 }));
    }
}

#[test]
fn round_trips_at_block_and_chunk_boundaries() {
    for n in [0, 1, 15, 16, 17, 63, 64, 65, MAX - 1, MAX] {
        let input: Vec<_> = (0..n).map(|i| i as u8).collect();
        prepare(&ROOT, &input);
        assert!(seal(n, 4));
        assert!(open(n, 4));
        WORK.with_borrow(|w| assert_eq!(w.data[..n], input));
    }
}

#[test]
fn refuses_invalid_lengths_before_accessing_memory() {
    assert!(!derive(0));
    for n in [MAX + 1, usize::MAX] {
        assert!(!derive(n));
        assert!(!seal(n, 0));
        assert!(!open(n, 4));
    }
    for n in [1, 2, 3, 5, usize::MAX] {
        assert!(!seal(0, n));
        assert!(!open(0, n));
    }
}
