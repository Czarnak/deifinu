//! Fetch only the requested roots and their unambiguous screen dependencies.
use super::{Client, Progress, cancelled, commands, manifest};
use anyhow::{Result, ensure};
use deifinu::{ordinal_path_key, vci::live::Capture};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::Duration;
use uuid::Uuid;

pub(super) struct Export<'a> {
    pub pid: u32,
    pub project: &'a Path,
    pub device: &'a str,
    pub attached: &'a Value,
    pub parts: &'a Path,
    pub progress: Progress,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    device_name: String,
    software_name: String,
    device_path: String,
    #[serde(default, rename = "isModified")]
    _is_modified: bool,
    available_screens: Vec<Screen>,
    exported_screens: Vec<Claim>,
    not_found: HashSet<String>,
    warnings: Vec<String>,
    manifest: Value,
}
#[derive(Deserialize)]
struct Screen {
    name: String,
    #[serde(default, rename = "group")]
    _group: String,
}
#[derive(Deserialize)]
struct Claim {
    name: String,
    path: String,
}

pub(super) struct Selection {
    pub capture: Capture,
    pub roots: Vec<String>,
    pub exported: HashSet<String>,
    pub warnings: Vec<String>,
    pub rejection: Option<String>,
}

impl Export<'_> {
    pub(super) fn collect(
        &self,
        client: &mut Client,
        selected: &[String],
        excluded: &[String],
    ) -> Result<Selection> {
        let mut capture = Capture::default();
        let first = self.call(client, selected, None)?;
        let all = selected.is_empty();
        let catalog: Vec<String> = first
            .reply
            .available_screens
            .into_iter()
            .map(|s| s.name)
            .collect();
        let requested = if all { &catalog } else { selected };
        let mut seen = HashSet::new();
        let unique: Vec<_> = requested
            .iter()
            .filter(|n| seen.insert(*n))
            .cloned()
            .collect();
        let roots = accept(
            &mut capture,
            &unique,
            first.files,
            &first.reply.device_path,
            first.reply.exported_screens,
            &first.reply.not_found,
        )?;
        let mut exported: HashSet<_> = roots.iter().cloned().collect();
        let missing: Vec<_> = unique
            .iter()
            .filter(|n| !exported.contains(*n))
            .cloned()
            .collect();
        let mut warnings = first.reply.warnings;
        let mut unresolved = vec![];
        let rejection = if roots.is_empty() || (!all && !missing.is_empty()) {
            let device = first.reply.device_name;
            let names = missing.join(", ");
            Some(if missing.is_empty() {
                format!("{device} exported no confirmed screens.")
            } else if missing.iter().any(|name| catalog.contains(name)) {
                format!("{device} did not produce confirmed VCI files for: {names}.")
            } else {
                format!("{device} has no screen named: {names}.")
            })
        } else {
            let mut available = HashMap::<_, Vec<_>>::new();
            for name in &catalog {
                available
                    .entry(ordinal_path_key(name))
                    .or_default()
                    .push(name);
            }
            let mut attempted: HashSet<_> = unique.into_iter().collect();
            let excluded: HashSet<_> = excluded.iter().collect();
            let mut missing_keys: HashSet<_> =
                missing.iter().map(|n| ordinal_path_key(n)).collect();
            loop {
                cancelled()?;
                let mut pending = Vec::new();
                unresolved.clear();
                for reference in capture.missing() {
                    let key = ordinal_path_key(&reference);
                    let name = available
                        .get(&key)
                        .and_then(|names| resolve(&reference, names));
                    if excluded.contains(&reference) || name.is_some_and(|n| excluded.contains(n)) {
                        continue;
                    }
                    if let Some(name) = name
                        && attempted.insert(name.clone())
                    {
                        pending.push(name.clone());
                    }
                    unresolved.push(reference);
                }
                if pending.is_empty() {
                    unresolved.retain(|n| missing_keys.insert(ordinal_path_key(n)));
                    break;
                }
                let batch = self.call(client, &pending, Some(&first.reply.device_path))?;
                exported.extend(accept(
                    &mut capture,
                    &pending,
                    batch.files,
                    &batch.reply.device_path,
                    batch.reply.exported_screens,
                    &batch.reply.not_found,
                )?);
                warnings.extend(batch.reply.warnings);
            }
            None
        };
        if !missing.is_empty() {
            warnings.push(format!(
                "Selected screen exports could not be confirmed: {}.",
                missing.join(", ")
            ));
        }
        if !unresolved.is_empty() {
            warnings.push(format!(
                "Referenced screens could not be exported: {}.",
                unresolved.join(", ")
            ));
        }
        Ok(Selection {
            capture,
            roots,
            exported,
            warnings,
            rejection,
        })
    }

    fn call(
        &self,
        client: &mut Client,
        screens: &[String],
        initial: Option<&str>,
    ) -> Result<Batch> {
        cancelled()?;
        let first = initial.is_none();
        let count = if first {
            self.attached["screenCount"].as_u64().unwrap_or(1)
        } else {
            screens.len() as u64
        };
        let folder = self.parts.join(Uuid::new_v4().simple().to_string());
        std::fs::create_dir(&folder)?;
        let _pin = crate::startup::workspaces::paths::pin_child(&folder)?;
        let request = json!({
            "processId":self.pid,"projectPath":self.project,"device":self.device,
            "screens":screens,"allScreens":first && screens.is_empty(),"tags":first,
            "includeEmptyTagTables":false,"scripts":first,"workFolder":folder,
        });
        let mut progress = Ok(());
        let reply = client.request(
            "hmi.export",
            request,
            Duration::from_secs(300 + 30 * count.max(1)),
            &mut |step| {
                if progress.is_ok()
                    && let Some(message) = step["message"].as_str()
                {
                    let done = step["done"].as_i64().unwrap_or(0).saturating_add(1);
                    let total = step["total"]
                        .as_i64()
                        .map(|n| n.to_string())
                        .unwrap_or_default();
                    progress = self
                        .progress
                        .line(format_args!("  {done}/{total}: {message}"));
                }
            },
        )?;
        progress?;
        for field in ["availableScreens", "exportedScreens"] {
            commands::require_object_rows(&reply, field)?;
        }
        let mut reply: Reply = commands::decode(reply, "HmiExportResult")?;
        commands::require_object_rows(&reply.manifest, "files")?;
        if !reply.manifest["files"].as_array().is_some_and(|files| {
            files.iter().all(|file| {
                file["bytes"].is_i64() && file["path"].is_string() && file["sha256"].is_string()
            })
        }) {
            return Err(super::Failure::protocol(
                "Unexpected result: Invalid work folder manifest.",
            )
            .into());
        }
        reply.device_path = reply.device_path.replace('\\', "/");
        let device = &reply.device_name;
        let software = &reply.software_name;
        ensure!(
            !device.trim().is_empty()
                && !software.trim().is_empty()
                && self.attached["deviceName"] == *device
                && self.attached["softwareName"] == *software
                && initial.is_none_or(|path| path == reply.device_path)
                && !device.contains(['/', '\\'])
                && (reply.device_path == *device
                    || (!software.contains(['/', '\\'])
                        && reply.device_path == format!("{device}/{software}")))
                && deifinu::vci::validate_path(&reply.device_path).is_ok(),
            "The worker's export device does not match the selected device and software."
        );
        let files = manifest::read(&folder, &reply.device_path, &reply.manifest)?;
        Ok(Batch { reply, files })
    }
}

type Files = std::collections::BTreeMap<String, Vec<u8>>;
struct Batch {
    reply: Reply,
    files: Files,
}

fn accept(
    capture: &mut Capture,
    requested: &[String],
    files: Files,
    path: &str,
    claims: Vec<Claim>,
    absent: &HashSet<String>,
) -> Result<Vec<String>> {
    let names: Vec<_> = requested
        .iter()
        .filter(|s| !absent.contains(*s))
        .cloned()
        .collect();
    let reported: Vec<_> = claims.into_iter().map(|c| (c.name, c.path)).collect();
    capture.accept(files, path, &names, &reported)
}

fn resolve<'a>(reference: &str, names: &[&'a String]) -> Option<&'a String> {
    if let [only] = names {
        return Some(only);
    }
    let mut exact = names.iter().copied().filter(|n| n.as_str() == reference);
    let name = exact.next()?;
    exact.next().is_none().then_some(name)
}
