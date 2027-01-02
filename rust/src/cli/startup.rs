//! Windows startup order is shared with the desktop updater. Hold the lease
//! through command execution and logging, even when a command fails.
mod gate;
mod log;
mod paths;
pub(crate) mod workspaces;
pub(crate) use gate::running_image;
pub(crate) use log::{WorkerEvent, WorkerLog};

use std::path::PathBuf;

pub(super) fn same_path(a: &std::path::Path, b: &std::path::Path) -> bool {
    paths::same_path(a, b)
}

pub(super) struct Session {
    log: log::Log,
    pub packaged: bool,
    pub data_root: PathBuf,
    _lease: Option<gate::Lease>,
}

impl Session {
    pub fn enter() -> Result<Self, String> {
        let paths = paths::Paths::resolve()?;
        let lease = paths
            .coordination_root
            .as_deref()
            .map(|root| gate::enter(root, paths.portable_root.as_deref().unwrap_or(root)))
            .transpose()?;
        paths.migrate_settings();
        workspaces::sweep(&paths.data_root);
        let log = log::Log::start(&paths.data_root);
        Ok(Self {
            log,
            packaged: paths.packaged,
            data_root: paths.data_root,
            _lease: lease,
        })
    }

    pub(crate) fn worker_log(&self) -> WorkerLog {
        self.log.worker()
    }

    pub fn finish(&self, status: u8) {
        self.log.finish(status);
    }
}
