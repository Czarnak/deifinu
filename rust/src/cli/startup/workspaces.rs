pub(crate) mod paths;

use jiff::{SignedDuration, Timestamp, tz::Offset};
use std::fs::{self, File};
use std::io::{self, Read};
use std::os::windows::fs::OpenOptionsExt;
use std::path::Path;
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

pub(super) fn sweep(data_root: &Path) {
    sweep_before(
        data_root,
        Timestamp::now() - SignedDuration::from_hours(7 * 24),
    );
}

fn sweep_before(data_root: &Path, cutoff: Timestamp) {
    let root = data_root.join("workspaces");
    let Ok(_root_pins) = paths::pin_directory(&root, false) else {
        return;
    };
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if let Some(id) = name.strip_prefix("session-")
            && id.len() == 32
            && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        {
            // Access errors and active leases defer just this session.
            let _ = reclaim(&entry.path(), name, cutoff);
        }
    }
}

fn reclaim(session: &Path, name: &str, cutoff: Timestamp) -> io::Result<()> {
    let pins = paths::pin_directory(session, false)?;
    let lease = session.join("active.lock");
    let active = paths::open_file(&lease, File::options().read(true).write(true).share_mode(0))?;
    let marker = session.join("owner.txt");
    let owner = paths::open_file(
        &marker,
        File::options().read(true).share_mode(FILE_SHARE_READ),
    )?;
    if !expired(&owner, name, cutoff)? {
        return Ok(());
    }

    let mut has_payload = false;
    for entry in fs::read_dir(session)? {
        let entry = entry?;
        match entry.file_name().to_str() {
            Some("owner.txt" | "active.lock") => (),
            Some("payload") => has_payload = true,
            _ => return Ok(()),
        }
    }
    let payload = session.join("payload");
    if has_payload {
        if !plain_tree(&payload)? {
            return Ok(());
        }
        fs::remove_dir_all(&payload)?;
    }
    if payload.try_exists()? {
        return Ok(());
    }
    drop(owner);
    fs::remove_file(marker)?;
    drop(active);
    fs::remove_file(lease)?;
    drop(pins);
    fs::remove_dir(session)
}

fn expired(owner: &File, name: &str, cutoff: Timestamp) -> io::Result<bool> {
    let mut text = String::new();
    owner.take(257).read_to_string(&mut text)?;
    if text.len() > 256 {
        return Ok(false);
    }
    let mut lines = text.strip_prefix('\u{feff}').unwrap_or(&text).lines();
    if lines.next() != Some("deifinu-workspace-v1") || lines.next() != Some(name) {
        return Ok(false);
    }
    let Some(value) = lines.next() else {
        return Ok(false);
    };
    if lines.next().is_some() || value.len() != 33 || value.starts_with("0000") {
        return Ok(false);
    }
    // DateTimeOffset.ToString("O") with the mandatory zero offset.
    let Ok(created) = value.parse::<Timestamp>() else {
        return Ok(false);
    };
    Ok(created < cutoff && value == format!("{:.7}", created.display_with_offset(Offset::UTC)))
}

fn plain_tree(payload: &Path) -> io::Result<bool> {
    let mut pending = vec![payload.to_owned()];
    while let Some(dir) = pending.pop() {
        let _pins = paths::pin_directory(&dir, false)?;
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let metadata = entry.metadata()?;
            if !paths::plain(&metadata) {
                return Ok(false);
            }
            if metadata.is_dir() {
                pending.push(entry.path());
            } else if !metadata.is_file() {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests;
