//! A single request and reply per authenticated loopback connection.
//! HMAC covers the canonical project identity, both fresh challenges,
//! direction and entire payload. The capability never crosses the socket.
use super::{IO, MAX_BYTES};
use anyhow::{Result, ensure};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, KeyInit, Mac};
use serde::{Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    net::TcpStream,
    path::Path,
    time::{Duration, Instant},
};
use uuid::Uuid;

const MAGIC: &[u8; 8] = b"DEIFLNK1";

#[derive(Clone)]
pub(super) struct Binding {
    pub port: u16,
    key: [u8; 32],
    project: [u8; 32],
}

fn identity(root: &Path) -> Result<[u8; 32]> {
    let root = root.canonicalize()?;
    ensure!(root.is_dir(), "Expected a project folder");
    Ok(Sha256::digest(root.as_os_str().as_encoded_bytes()).into())
}

impl Binding {
    pub fn new(root: &Path, port: u16) -> Result<Self> {
        let mut key = [0; 32];
        key[..16].copy_from_slice(Uuid::new_v4().as_bytes());
        key[16..].copy_from_slice(Uuid::new_v4().as_bytes());
        Ok(Self {
            port,
            key,
            project: identity(root)?,
        })
    }

    pub fn parse(root: &Path, token: &str) -> Result<Self> {
        ensure!(token.len() <= 50, "Invalid capability");
        let (port, key) = token
            .split_once('.')
            .ok_or_else(|| anyhow::anyhow!("Invalid capability"))?;
        let port = port.parse::<u16>()?;
        ensure!(port != 0, "Invalid port");
        let mut bytes = [0; 32];
        ensure!(
            URL_SAFE_NO_PAD.decode_slice(key, &mut bytes)? == bytes.len(),
            "Invalid capability"
        );
        Ok(Self {
            port,
            key: bytes,
            project: identity(root)?,
        })
    }

    pub fn capability(&self) -> String {
        format!("{}.{}", self.port, URL_SAFE_NO_PAD.encode(self.key))
    }
}

type Auth = Hmac<Sha256>;

pub(super) struct Wire {
    stream: TcpStream,
    auth: Auth,
}

impl Wire {
    fn new(stream: TcpStream, binding: &Binding) -> Result<Self> {
        ensure!(
            stream.peer_addr()?.ip().is_loopback() && stream.local_addr()?.ip().is_loopback(),
            "Not a local connection"
        );
        stream.set_nonblocking(false)?;
        stream.set_nodelay(true)?;
        let mut auth = Auth::new_from_slice(&binding.key)?;
        auth.update(MAGIC);
        auth.update(&binding.project);
        auth.update(&binding.port.to_be_bytes());
        Ok(Self { stream, auth })
    }

    fn authenticate(&self, role: &[u8], data: &[u8]) -> Auth {
        let mut mac = self.auth.clone();
        mac.update(role);
        mac.update(data);
        mac
    }

    pub fn client(stream: TcpStream, binding: &Binding) -> Result<Self> {
        let mut wire = Self::new(stream, binding)?;
        let until = Instant::now() + IO;
        let client = Uuid::new_v4().into_bytes();
        wire.write(MAGIC, until)?;
        wire.write(&client, until)?;
        let mut server = [0; 16];
        wire.read(&mut server, until)?;
        wire.auth.update(&client);
        wire.auth.update(&server);
        let mut tag = [0; 32];
        wire.read(&mut tag, until)?;
        wire.authenticate(b"server", &[]).verify_slice(&tag)?;
        Ok(wire)
    }

    pub fn server(stream: TcpStream, binding: &Binding) -> Result<Self> {
        let mut wire = Self::new(stream, binding)?;
        let until = Instant::now() + IO;
        let mut magic = [0; 8];
        wire.read(&mut magic, until)?;
        ensure!(&magic == MAGIC, "Invalid live link request");
        let mut client = [0; 16];
        wire.read(&mut client, until)?;
        let server = Uuid::new_v4().into_bytes();
        wire.auth.update(&client);
        wire.auth.update(&server);
        let tag = wire.authenticate(b"server", &[]).finalize().into_bytes();
        wire.write(&server, until)?;
        wire.write(&tag, until)?;
        Ok(wire)
    }

    pub fn send(&mut self, role: &[u8], value: &impl Serialize) -> Result<()> {
        let data = serde_json::to_vec(value)?;
        ensure!(data.len() <= MAX_BYTES, "Frame exceeds 1 MiB");
        let tag = self.authenticate(role, &data).finalize().into_bytes();
        let until = Instant::now() + IO;
        self.write(&(data.len() as u32).to_be_bytes(), until)?;
        self.write(&data, until)?;
        self.write(&tag, until)
    }

    pub fn receive<T: DeserializeOwned>(&mut self, role: &[u8], timeout: Duration) -> Result<T> {
        let until = Instant::now() + timeout;
        let mut size = [0; 4];
        self.read(&mut size, until)?;
        let size = u32::from_be_bytes(size) as usize;
        ensure!((1..=MAX_BYTES).contains(&size), "Invalid frame size");
        let mut data = vec![0; size];
        let mut tag = [0; 32];
        self.read(&mut data, until)?;
        self.read(&mut tag, until)?;
        self.authenticate(role, &data).verify_slice(&tag)?;
        Ok(serde_json::from_slice(&data)?)
    }

    // One absolute deadline per exchange, even on partial transfers.
    fn read(&mut self, mut data: &mut [u8], until: Instant) -> Result<()> {
        while !data.is_empty() {
            self.stream
                .set_read_timeout(Some(until.saturating_duration_since(Instant::now())))?;
            let n = self.stream.read(data)?;
            ensure!(n > 0, "Link closed");
            data = &mut data[n..];
        }
        Ok(())
    }
    fn write(&mut self, mut data: &[u8], until: Instant) -> Result<()> {
        while !data.is_empty() {
            self.stream
                .set_write_timeout(Some(until.saturating_duration_since(Instant::now())))?;
            let n = self.stream.write(data)?;
            ensure!(n > 0, "Link closed");
            data = &data[n..];
        }
        Ok(())
    }
}
