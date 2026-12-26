//! Random identifiers and their validation.

use ring::rand::{SecureRandom, SystemRandom};
use std::sync::LazyLock;

const ALPHABET: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
static RANDOM: LazyLock<SystemRandom> = LazyLock::new(SystemRandom::new);

pub fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0; N];
    RANDOM.fill(&mut bytes).expect("system random source");
    bytes
}

/// 256 random bits, used for session tokens.
pub fn session() -> String {
    encode(&random::<32>())
}

/// A random (version 4) UUID, used for participant IDs.
pub fn participant() -> String {
    let mut bytes = random::<16>();
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    encode(&bytes)
}

fn digit(c: u8) -> Option<u32> {
    ALPHABET.iter().position(|&a| a == c).map(|d| d as u32)
}

/// True when `value` encodes exactly `byte_length` bytes.
pub fn valid(value: &str, byte_length: usize) -> bool {
    if value.is_empty() || value.len() as f64 > byte_length as f64 * 1.38 + 1.0 {
        return false;
    }
    let mut number: Vec<u8> = Vec::with_capacity(byte_length); // Big-endian, no leading zeros.
    let mut leading_zeros = 0;
    for (i, c) in value.bytes().enumerate() {
        let Some(d) = digit(c) else { return false };
        if i == leading_zeros && d == 0 {
            leading_zeros += 1;
        }
        let mut carry = d;
        for byte in number.iter_mut().rev() {
            let x = *byte as u32 * 58 + carry;
            *byte = x as u8;
            carry = x >> 8;
        }
        while carry > 0 {
            number.insert(0, carry as u8);
            carry >>= 8;
        }
    }
    leading_zeros + number.len() == byte_length
}

pub fn encode(bytes: &[u8]) -> String {
    let mut digits: Vec<u8> = Vec::with_capacity(bytes.len() * 138 / 100 + 1); // Little-endian digits.
    for &byte in bytes {
        let mut carry = byte as u32;
        for d in digits.iter_mut() {
            carry += (*d as u32) << 8;
            *d = (carry % 58) as u8;
            carry /= 58;
        }
        while carry > 0 {
            digits.push((carry % 58) as u8);
            carry /= 58;
        }
    }
    let zeros = bytes.iter().take_while(|&&b| b == 0).count();
    let mut out = String::with_capacity(zeros + digits.len());
    out.extend(std::iter::repeat_n('1', zeros));
    out.extend(digits.iter().rev().map(|&d| ALPHABET[d as usize] as char));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_and_validates_lengths() {
        assert_eq!(encode(&[0, 0, 1]), "112");
        assert_eq!(encode(&[]), "");
        for _ in 0..200 {
            assert!(valid(&session(), 32));
            assert!(valid(&participant(), 16));
            assert!(!valid(&participant(), 32));
        }
        assert!(valid(&encode(&[0; 16]), 16));
        assert!(valid("1111111111111111", 16));
        assert!(!valid("111111111111111", 16));
        assert!(!valid("0", 1) && !valid("", 0) && !valid("l", 1));
    }
}
