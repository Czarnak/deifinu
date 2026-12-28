//! Optional, authenticated request channel to one open editor. The socket
//! thread has no project handle or edit authority. The UI owns each decision.
#[cfg(test)]
mod tests;
mod transport;

use crate::{batch, editor::Project};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::Path;
use std::sync::mpsc::{self, Receiver, SyncSender, TryRecvError};
use std::time::{Duration, Instant};
use transport::{Binding, Wire};

pub const ENV: &str = "DEIFINU_LIVE_LINK";
pub const MAX_BYTES: usize = 1024 * 1024;
const LIFETIME: Duration = Duration::from_secs(600);
const PLANNING: Duration = Duration::from_secs(15);
const IO: Duration = Duration::from_secs(4);

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub batch: Value,
    pub dry_run: bool,
}

impl Request {
    pub fn valid(&self) -> bool {
        self.batch["operations"]
            .as_array()
            .is_some_and(|ops| ops.len() <= 1024)
            && self.batch.get("expectHash").is_none_or(|value| {
                value
                    .as_str()
                    .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            })
    }
}

/// Contains only relative source identifiers, diagnostics and the CLI's
/// operation metadata. Do not send project roots, source files or recovery.
#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Reply {
    pub diagnostics: Vec<Value>,
    pub data: Value,
    pub changed: Vec<String>,
    pub hash: Option<String>,
}

impl Reply {
    pub fn error(code: &str, message: &str) -> Self {
        Self {
            diagnostics: vec![json!({"code":code,"severity":"error","message":message})],
            ..Self::default()
        }
    }

    pub fn expired() -> Self {
        Self::error(
            "live_request_expired",
            "The editor did not finish planning this edit in time.",
        )
    }

    pub fn plan(project: &Project, request: &Request, plan: &batch::Plan) -> Self {
        let mut reply = Self {
            hash: plan.hash.clone(),
            diagnostics: plan.diagnostics.clone(),
            ..Self::default()
        };
        if !plan.success() {
            return reply;
        }
        reply.changed = plan.paths().into_iter().map(str::to_owned).collect();
        reply.data = json!({"dryRun":request.dry_run});
        if let Some(path) = &plan.source_path {
            reply.data["sourcePath"] = json!(path);
        } else if let Some(screen) = request.batch["screen"]
            .as_str()
            .and_then(|s| project.screen(s).ok())
        {
            let stem = screen.source_path.trim_end_matches(".screen.hmi.yml");
            let prefix = format!("source/{stem}.screen.");
            reply.data["requiresScreenReplacement"] =
                json!(!screen.draft && reply.changed.iter().any(|p| p.starts_with(&prefix)));
        }
        if let Some(preview) = &plan.series_preview {
            reply.data["seriesPreview"] = preview.clone();
        }
        reply
    }

    pub fn fits(&self) -> bool {
        serde_json::to_vec(self).is_ok_and(|bytes| bytes.len() <= MAX_BYTES)
    }
}

/// A request may be staged only if it is still within its planning budget.
pub struct Pending {
    pub request: Request,
    pub deadline: Instant,
    reply: SyncSender<Reply>,
}

impl Pending {
    pub fn answer(self, reply: Reply) {
        let _ = self.reply.try_send(reply);
    }
}

struct Transfer {
    incoming: Receiver<Pending>,
    generation: u64,
}

/// Created only by explicit opt-in. The listener lives with the open draft,
/// so dropping the draft closes the port and cancels any unpublished work.
pub struct Server {
    listener: TcpListener,
    binding: Binding,
    expires: Instant,
    transfer: Option<Transfer>,
    generation: u64,
}

impl Server {
    pub fn start(project: &Path) -> Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let binding = Binding::new(project, listener.local_addr()?.port())?;
        Ok(Self {
            listener,
            binding,
            expires: Instant::now() + LIFETIME,
            transfer: None,
            generation: 0,
        })
    }

    /// The capability is copied only on the user's explicit request. Never
    /// pass it on a command line, log it or store it with the project.
    pub fn capability(&self) -> String {
        self.binding.capability()
    }

    pub fn remaining(&self) -> Duration {
        self.expires.saturating_duration_since(Instant::now())
    }

    pub fn paused(&self) -> bool {
        self.generation % 2 == 1
    }

    pub fn toggle_pause(&mut self) {
        self.generation = self.generation.wrapping_add(1);
    }

    /// Never block rendering on a client. At most one connection is in
    /// progress. Pausing also retires requests accepted before the pause.
    pub fn poll(&mut self) -> Result<Option<Pending>> {
        ensure!(!self.remaining().is_zero(), "Live link expired");
        if let Some(transfer) = &self.transfer {
            match transfer.incoming.try_recv() {
                Ok(pending) => {
                    if self.paused() || transfer.generation != self.generation {
                        pending.answer(Reply::error(
                            "live_link_paused",
                            "The editor's live link is paused.",
                        ));
                    } else if Instant::now() >= pending.deadline {
                        pending.answer(Reply::expired());
                    } else {
                        return Ok(Some(pending));
                    }
                    return Ok(None);
                }
                Err(TryRecvError::Empty) => return Ok(None),
                Err(TryRecvError::Disconnected) => self.transfer = None,
            }
        }
        let (stream, peer) = match self.listener.accept() {
            Ok(pair) => pair,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        ensure!(peer.ip().is_loopback(), "Expected loopback");
        let (sender, incoming) = mpsc::sync_channel(1);
        let binding = self.binding.clone();
        let expires = self.expires;
        std::thread::Builder::new()
            .name("editor-link".into())
            .spawn(move || {
                // Malformed or unauthenticated callers receive no diagnostics.
                let _ = serve(stream, &binding, expires, sender);
            })?;
        self.transfer = Some(Transfer {
            incoming,
            generation: self.generation,
        });
        Ok(None)
    }
}

fn serve(
    stream: TcpStream,
    binding: &Binding,
    expires: Instant,
    sender: SyncSender<Pending>,
) -> Result<()> {
    let mut wire = Wire::server(stream, binding)?;
    let request: Request = wire.receive(b"request", IO)?;
    let deadline = expires.min(Instant::now() + PLANNING);
    let response = if !request.valid() {
        Reply::error(
            "invalid_batch",
            "Supply at most 1024 operations and optionally a 64-digit hexadecimal expectHash.",
        )
    } else {
        let (reply, result) = mpsc::sync_channel(1);
        sender
            .try_send(Pending {
                request,
                deadline,
                reply,
            })
            .map_err(|_| anyhow::anyhow!("Editor closed"))?;
        result.recv_timeout(deadline.saturating_duration_since(Instant::now()) + IO)?
    };
    wire.send(b"reply", &response)
}

/// This path never opens the project or falls back to a file edit.
pub fn send(project: &Path, request: Request) -> Result<Reply> {
    let capability = std::env::var(ENV).context("No live link capability")?;
    send_with(project, request, &capability)
}

fn send_with(project: &Path, request: Request, capability: &str) -> Result<Reply> {
    let binding = Binding::parse(project, capability)?;
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, binding.port));
    let stream = TcpStream::connect_timeout(&addr, IO)?;
    let mut wire = Wire::client(stream, &binding)?;
    wire.send(b"request", &request)?;
    wire.receive(b"reply", PLANNING + IO * 2)
}
