//! Read a single Unified device via the existing pinned Openness worker.
//! The work folder is disposable. Only verified bytes reach the VCI reader.
use super::*;
use crate::vci::{Workspace, validate_path};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;

#[cfg(test)]
mod tests;

pub struct Capture {
    pub workspace: Workspace,
    pub report: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Attachment {
    worker_attachment_id: String,
    process_id: u32,
    project_path: PathBuf,
    devices: Vec<Device>,
    is_modified: bool,
    warnings: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    device_name: String,
    software_name: String,
    is_pc_station: bool,
    screen_count: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Export {
    device_name: String,
    software_name: String,
    device_path: String,
    available_screens: Vec<Screen>,
    exported_screens: Vec<Exported>,
    warnings: Vec<String>,
    is_modified: bool,
    not_found: Vec<String>,
    manifest: Manifest,
}

#[derive(Deserialize)]
struct Screen {
    name: String,
    group: String,
}
#[derive(Deserialize)]
struct Exported {
    name: String,
    path: String,
}
#[derive(Deserialize)]
struct Manifest {
    files: Vec<Entry>,
}
#[derive(Deserialize)]
struct Entry {
    path: String,
    bytes: u64,
    sha256: String,
}

struct Target<'a> {
    pid: u32,
    project: &'a Path,
    device: &'a str,
    software: &'a str,
    include_saved: bool,
}

impl Target<'_> {
    fn saved(&self, attached: &Attachment) -> Result<crate::rdf::Saved> {
        ensure!(self.include_saved, "Saved resources were turned off.");
        ensure!(
            attached
                .devices
                .iter()
                .filter(|d| d.software_name == self.software)
                .count()
                == 1,
            "Multiple live devices have the selected HMI software name."
        );
        crate::rdf::Saved::for_live(&attached.project_path, self.software)
    }

    fn select<'a>(&self, attached: &'a Attachment) -> Result<&'a Device> {
        ensure!(
            attached.process_id == self.pid
                && attached.project_path.is_absolute()
                && same_project(&attached.project_path, self.project),
            "The worker attached to a different project or process."
        );
        let mut candidates = attached
            .devices
            .iter()
            .filter(|item| item.device_name == self.device || item.software_name == self.device);
        let selected = candidates
            .next()
            .context("The selected device is unavailable.")?;
        ensure!(
            candidates.next().is_none()
                && selected.device_name == self.device
                && selected.software_name == self.software,
            "The device and software pair changed or is ambiguous."
        );
        ensure!(
            (1..=8192).contains(&selected.screen_count),
            "Select a device with 1 to 8192 screens."
        );
        Ok(selected)
    }
}

fn same_project(a: &Path, b: &Path) -> bool {
    if cfg!(windows) {
        let norm = |p: &Path| p.to_string_lossy().replace('/', "\\").to_lowercase();
        norm(a) == norm(b)
    } else {
        a == b
    }
}

pub fn capture(pid: u32, project: &Path, device: &str, software: &str) -> Result<Capture> {
    ReadControl::default().capture(pid, project, device, software)
}

impl ReadControl {
    pub fn capture(
        &self,
        pid: u32,
        project: &Path,
        device: &str,
        software: &str,
    ) -> Result<Capture> {
        self.read(pid, project, device, software, true)
    }

    pub fn capture_vci_only(
        &self,
        pid: u32,
        project: &Path,
        device: &str,
        software: &str,
    ) -> Result<Capture> {
        self.read(pid, project, device, software, false)
    }

    fn read(
        &self,
        pid: u32,
        project: &Path,
        device: &str,
        software: &str,
        include_saved: bool,
    ) -> Result<Capture> {
        ensure!(
            pid > 0
                && pid <= i32::MAX as u32
                && project.is_absolute()
                && project.to_str().is_some()
                && project.file_name().is_some(),
            "Specify a TIA process and the absolute path of its open project."
        );
        ensure!(
            !device.trim().is_empty()
                && !software.trim().is_empty()
                && !device.contains('/')
                && !software.contains('/'),
            "Choose a device and its software."
        );
        validate_path(device)?;
        validate_path(software)?;
        let root = project
            .parent()
            .context("Expected a project file.")?
            .canonicalize()?;
        let temporary = std::env::temp_dir();
        ensure!(
            !temporary.canonicalize()?.starts_with(&root),
            "The temporary folder must be outside the TIA project."
        );
        let work = tempfile::Builder::new()
            .prefix("deifinu-capture-")
            .tempdir_in(temporary)?;
        let target = Target {
            pid,
            project,
            device,
            software,
            include_saved,
        };
        let (mut client, _) = Client::start(self)?;
        let result = read_session(&target, root, work.path(), |method, params, timeout| {
            client.request(method, params, timeout)
        });
        // Release worker file handles before removing the transient export.
        drop(client);
        let path = work.path().to_owned();
        let cleanup = work.close().with_context(|| {
            format!(
                "Could not remove temporary capture at {}. Keep the files private.",
                path.display()
            )
        });
        let capture = with_cleanup(result, cleanup)?;
        ensure!(!self.cancelled(), "Read cancelled.");
        Ok(capture)
    }
}

// The worker may already have detached after an error. Preserve the reason
// for the failed read even when cleanup fails too.
fn with_cleanup<T>(result: Result<T>, cleanup: Result<()>) -> Result<T> {
    match (result, cleanup) {
        (result, Ok(())) => result,
        (Ok(_), Err(error)) => Err(error),
        (Err(error), Err(cleanup)) => bail!("{error:#}. Cleanup also failed. {cleanup:#}"),
    }
}

// Keep attach, export and detach on one worker. Do not retry on a new
// connection if the reviewed project or device has disappeared.
fn read_session(
    target: &Target<'_>,
    root: PathBuf,
    work: &Path,
    mut request: impl FnMut(&str, Value, Duration) -> Result<Value>,
) -> Result<Capture> {
    let attached: Attachment = serde_json::from_value(request(
        "session.attach",
        json!({
            "processId":target.pid,"projectPath":target.project
        }),
        ATTACH,
    )?)?;
    let id = &attached.worker_attachment_id;
    ensure!(
        !uuid::Uuid::parse_str(id)?.is_nil(),
        "Empty worker attachment ID."
    );
    let result = (|| -> Result<_> {
        let selected = target.select(&attached)?;
        // Pin the project and compile before this potentially long export.
        // An unavailable match still allows a clearly identified VCI-only read.
        let saved = target.saved(&attached);
        let params = json!({
            "processId":target.pid,"projectPath":target.project,"device":target.device,
            "screens":[],"allScreens":true,"tags":true,"scripts":true,"includeEmptyTagTables":false,
            "workFolder":work.to_str().context("The temporary folder must be a Unicode path.")?
        });
        let timeout = Duration::from_secs(300 + selected.screen_count as u64 * 15);
        let export: Export = serde_json::from_value(request("hmi.export", params, timeout)?)?;
        Ok((selected, export, saved))
    })();
    let cleanup =
        request("session.detach", json!({"workerAttachmentId":id}), REQUEST).and_then(|detached| {
            ensure!(
                detached["confirmed"] == true && detached["workerAttachmentId"] == *id,
                "Worker could not confirm detachment."
            );
            Ok(())
        });
    let (device, export, saved) = with_cleanup(result, cleanup)?;
    if let Ok(saved) = &saved {
        saved.snapshot().verify(Instant::now(), true).context(
            "Cannot verify the original Saved compile after export. Read the HMI again.",
        )?;
    }
    validate(device, &attached, export, root, work, saved)
}

/// The catalog describes available resources, before a screen subset is built.
pub fn compiled_summary(report: &Value) -> Option<String> {
    let saved = &report["compiled"];
    let device = saved["device"].as_str()?;
    let types = saved["faceplateTypes"].as_u64()?;
    let images = saved["images"].as_u64()?;
    let timestamp = saved["compiledAt"]
        .as_str()
        .map(|t| format!(" · {t}"))
        .unwrap_or_default();
    Some(format!(
        "Matched Saved {device}{timestamp} · {types} faceplate types · {images} images. Compile freshness is unverified."
    ))
}

fn validate(
    device: &Device,
    attached: &Attachment,
    export: Export,
    root: PathBuf,
    work: &Path,
    saved: Result<crate::rdf::Saved>,
) -> Result<Capture> {
    let path = if device.is_pc_station {
        format!("{}/{}", device.device_name, device.software_name)
    } else {
        device.device_name.clone()
    };
    validate_path(&path)?;
    ensure!(
        export.device_name == device.device_name
            && export.software_name == device.software_name
            && export.device_path == path,
        "Unexpected export device, software or folder."
    );
    ensure!(
        export.not_found.is_empty()
            && export.available_screens.len() == device.screen_count
            && export.exported_screens.len() == device.screen_count,
        "The device changed or some screens could not be exported."
    );
    let mut groups = BTreeMap::new();
    for screen in export.available_screens {
        let mut prefix = format!("{path}/Screens");
        if !screen.group.is_empty() {
            validate_path(&screen.group)?;
            prefix.push('/');
            prefix.push_str(&screen.group);
        }
        ensure!(
            !screen.name.trim().is_empty() && groups.insert(screen.name, prefix).is_none(),
            "Duplicate or unnamed screen."
        );
    }
    let mut confirmed = BTreeMap::new();
    for screen in export.exported_screens {
        let prefix = groups
            .remove(&screen.name)
            .context("Unconfirmed screen name.")?;
        let (parent, filename) = screen
            .path
            .rsplit_once('/')
            .context("Missing screen folder.")?;
        ensure!(
            prefix == parent
                && filename.to_lowercase().ends_with(".screen.hmi.yml")
                && confirmed.insert(screen.path, screen.name).is_none(),
            "Unexpected screen path or duplicate screen."
        );
    }
    let files = verify_files(work, &path, export.manifest)?;
    // An invalid extra screen can be skipped by the general VCI reader.
    // Account for every main stream before deriving the readable catalog.
    ensure!(
        files
            .keys()
            .filter(|name| name.to_ascii_lowercase().ends_with(".screen.hmi.yml"))
            .eq(confirmed.keys()),
        "Screen streams do not match the confirmed export."
    );
    let mut workspace = Workspace::from_capture(root, files)?;
    let catalog = workspace.catalog();
    for item in crate::bundle::array(&catalog["screens"]) {
        let actual = item["path"].as_str().context("Missing source path.")?;
        ensure!(
            confirmed
                .remove(actual)
                .is_some_and(|name| item["name"] == name),
            "The retained screen differs from the worker result."
        );
    }
    ensure!(
        confirmed.is_empty(),
        "An exported screen is missing or cannot be read."
    );
    let mut warnings = attached.warnings.clone();
    for warning in export.warnings {
        if !warnings.contains(&warning) {
            warnings.push(warning);
        }
    }
    let compiled = match saved.and_then(|saved| {
        workspace.match_live_saved(saved, &device.device_name, &device.software_name)
    }) {
        Ok(report) => report,
        Err(error) => {
            workspace.mark_vci_only();
            warnings.push(format!(
                "VCI only. {error} Compiled faceplates, images and lists may be missing."
            ));
            Value::Null
        }
    };
    let report = json!({"deviceName":device.device_name,"softwareName":device.software_name,"compiled":compiled,
        "screens":device.screen_count, "isModified":export.is_modified || attached.is_modified, "warnings":warnings});
    Ok(Capture { workspace, report })
}

fn verify_files(
    work: &Path,
    device: &str,
    manifest: Manifest,
) -> Result<BTreeMap<String, Vec<u8>>> {
    const MIB: u64 = 1024 * 1024;
    ensure!(
        (1..=8192).contains(&manifest.files.len()),
        "The capture manifest must contain 1 to 8192 files."
    );
    let prefix = format!("{device}/");
    let mut remaining = 64 * MIB;
    let mut files = BTreeMap::new();
    let mut unique = BTreeSet::new();
    for file in manifest.files {
        validate_path(&file.path)?;
        ensure!(
            file.path.starts_with(&prefix) && unique.insert(file.path.to_lowercase()),
            "Duplicate capture path or unexpected device folder."
        );
        ensure!(
            file.bytes <= remaining.min(32 * MIB),
            "Capture exceeds the 32 MiB file or 64 MiB total limit."
        );
        remaining -= file.bytes;
        files.insert(file.path.clone(), file);
    }
    let mut verified = BTreeMap::new();
    let mut pending = vec![work.to_owned()];
    let mut entries = 0;
    while let Some(folder) = pending.pop() {
        cache::reject_links(&folder)?;
        for entry in fs::read_dir(folder)? {
            entries += 1;
            ensure!(entries <= 32768, "Too many work folder entries.");
            let entry = entry?;
            let path = entry.path();
            cache::reject_links(&path)?;
            let kind = entry.file_type()?;
            if kind.is_dir() {
                pending.push(path);
                continue;
            }
            ensure!(kind.is_file(), "Unexpected entry in worker output.");
            let name = path
                .strip_prefix(work)?
                .to_str()
                .context("Invalid capture path.")?
                .replace(std::path::MAIN_SEPARATOR, "/");
            let expected = files.remove(&name).context("Unlisted worker output.")?;
            let mut options = fs::File::options();
            options.read(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.custom_flags(
                    (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32,
                );
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                options.custom_flags(0x0020_0000);
            }
            let file = options.open(&path)?;
            let meta = file.metadata()?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                ensure!(meta.nlink() == 1, "The captured file has multiple links.");
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                ensure!(
                    meta.file_attributes() & 0x400 == 0,
                    "Unexpected reparse point."
                );
            }
            ensure!(
                meta.is_file() && meta.len() == expected.bytes,
                "Worker output changed size."
            );
            let mut data = Vec::with_capacity(expected.bytes as usize);
            file.take(expected.bytes + 1).read_to_end(&mut data)?;
            ensure!(
                data.len() as u64 == expected.bytes
                    && expected
                        .sha256
                        .eq_ignore_ascii_case(&crate::hash::sha256_hex(&data)),
                "Worker output does not match the manifest."
            );
            verified.insert(name, data);
        }
    }
    ensure!(files.is_empty(), "A listed worker file is missing.");
    Ok(verified)
}
