//! Room key expansion and the inner encryption layer. Each Wasm instance has one
//! fixed buffer. The JS caller copies the result and clears the buffer synchronously.

use blake2::{
    Blake2bMac,
    digest::{Mac, consts::U32},
};
use chacha20poly1305::{KeyInit, Tag, XChaCha20Poly1305, aead::AeadInPlace};
use std::cell::RefCell;

const MAX: usize = 1024 * 1024;
const TAG: usize = 16;

// The field order is shared with client/src/room-wasm.ts. For a chunk, position is
// the four-byte big-endian index. An event has no additional authenticated data.
#[repr(C)]
struct Workspace {
    key: [u8; 32],
    position: [u8; 4],
    nonce: [u8; 24],
    data: [u8; MAX + TAG],
}

thread_local! {
    static WORK: RefCell<Workspace> = const { RefCell::new(Workspace {
        key: [0; 32], position: [0; 4], nonce: [0; 24], data: [0; MAX + TAG],
    }) };
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn workspace() -> *mut u8 {
    WORK.with(|work| work.as_ptr().cast())
}

// The caller supplies a 32-byte root in key and the domain and label in data.
// Replace the root in place with the derived key.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn derive(len: usize) -> bool {
    if !(1..=MAX).contains(&len) {
        return false;
    }
    WORK.with_borrow_mut(|w| {
        let Ok(mut mac) = <Blake2bMac<U32> as KeyInit>::new_from_slice(&w.key) else {
            return false;
        };
        mac.update(&w.data[..len]);
        w.key.copy_from_slice(&mac.finalize().into_bytes());
        true
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn seal(len: usize, aad_len: usize) -> bool {
    crypt(len, aad_len, false)
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn open(len: usize, aad_len: usize) -> bool {
    crypt(len, aad_len, true)
}

// len excludes the tag. Neither operation accepts a pointer or allocates memory.
fn crypt(len: usize, aad_len: usize, decrypt: bool) -> bool {
    if len > MAX || !matches!(aad_len, 0 | 4) {
        return false;
    }
    WORK.with_borrow_mut(|w| {
        let cipher = XChaCha20Poly1305::new((&w.key).into());
        let nonce = (&w.nonce).into();
        let aad = &w.position[..aad_len];
        let (body, tag) = w.data[..len + TAG].split_at_mut(len);
        if decrypt {
            cipher.decrypt_in_place_detached(nonce, aad, body, Tag::from_slice(tag)).is_ok()
        } else {
            let Ok(result) = cipher.encrypt_in_place_detached(nonce, aad, body) else {
                return false;
            };
            tag.copy_from_slice(&result);
            true
        }
    })
}

#[cfg(test)]
mod tests;
