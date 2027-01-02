//! Hex formatting and streaming helpers for SHA-256 digests.
use sha2::{Digest, Sha256};
use std::io::{self, Read};

const LOWER: &[u8; 16] = b"0123456789abcdef";
const UPPER: &[u8; 16] = b"0123456789ABCDEF";

fn encode(bytes: &[u8], alphabet: &[u8; 16]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(alphabet[(byte >> 4) as usize] as char);
        out.push(alphabet[(byte & 0x0f) as usize] as char);
    }
    out
}

pub fn hex_lower(bytes: &[u8]) -> String {
    encode(bytes, LOWER)
}

pub fn hex_upper(bytes: &[u8]) -> String {
    encode(bytes, UPPER)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex_lower(&Sha256::digest(bytes))
}

pub fn sha256_hex_upper(bytes: &[u8]) -> String {
    hex_upper(&Sha256::digest(bytes))
}

struct Writer<'a>(&'a mut Sha256);

impl io::Write for Writer<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.update(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub fn sha256_reader(reader: &mut impl Read) -> io::Result<(u64, [u8; 32])> {
    let mut digest = Sha256::new();
    let total = io::copy(reader, &mut Writer(&mut digest))?;
    Ok((total, digest.finalize().into()))
}
