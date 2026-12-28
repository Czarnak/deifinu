//! A save publishes its pending journal before moving any project files.
//! Keep the .NET journal spelling and layout so either host can roll back a
//! process interruption. Conflicts preserve both the external file and journal.
use super::*;
use paths::move_new;
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::Write;

const DIR: &str = ".editor/transaction";
const LOCK: &str = ".editor/write.lock";

pub(super) struct Change {
    pub path: String,
    pub before: Option<Vec<u8>>,
    pub after: Option<Vec<u8>>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Item {
    path: String,
    #[serde(deserialize_with = "Option::deserialize")]
    before_hash: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    after_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unchanged_manifest_hash: Option<String>,
}

fn part(root: &Path, name: &str) -> Result<PathBuf> {
    resolve(root, &format!("{DIR}/{name}"))
}

fn acquire(root: &Path, create: bool) -> Result<File> {
    ensure!(
        resolve(root, METADATA)?.is_file() || part(root, "pending.json")?.is_file(),
        "This folder is not an editable project."
    );
    let mut options = OpenOptions::new();
    options
        .read(true)
        .write(true)
        .create(create)
        .truncate(false);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    let file = options.open(resolve(root, LOCK)?)?;
    file.try_lock()
        .context("Another Deifinu operation is using this project.")?;
    Ok(file)
}

pub(super) fn lock(root: &Path) -> Result<File> {
    let file = acquire(root, true)?;
    recover(root)?;
    Ok(file)
}

// A close-time check must never finish or roll back an interrupted save.
pub(super) fn review_lock(root: &Path) -> Result<File> {
    let file = acquire(root, false)?;
    ensure!(
        !resolve(root, DIR)?.try_exists()?,
        "Reopen the project to resolve its interrupted transaction."
    );
    Ok(file)
}

fn write(path: PathBuf, bytes: &[u8]) -> Result<()> {
    let mut file = File::create_new(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

fn digest(path: &Path) -> Result<Option<String>> {
    Ok(paths::version(path)?.map(|v| v.version))
}

fn apply(root: &Path, items: &[Item]) -> Result<()> {
    for (index, item) in items.iter().enumerate() {
        let path = resolve(root, &item.path)?;
        ensure!(digest(&path)? == item.before_hash, changed(&item.path));
        if item.before_hash.is_some() {
            let previous = part(root, &format!("{index}.before"))?;
            move_new(&path, &previous)?;
            ensure!(digest(&previous)? == item.before_hash, changed(&item.path));
        }
        if item.after_hash.is_some() {
            fs::create_dir_all(path.parent().unwrap())?;
            move_new(
                &part(root, &format!("{index}.stage"))?,
                &resolve(root, &item.path)?,
            )?;
        }
    }
    Ok(())
}

fn prepare(root: &Path, changes: &[Change]) -> Result<Vec<Item>> {
    let mut items = Vec::new();
    for (index, change) in changes.iter().enumerate() {
        let before_hash = change.before.as_deref().map(hash);
        ensure!(
            digest(&resolve(root, &change.path)?)? == before_hash,
            changed(&change.path)
        );
        if let Some(after) = &change.after {
            write(part(root, &format!("{index}.stage"))?, after)?;
        }
        items.push(Item {
            path: change.path.clone(),
            before_hash,
            after_hash: change.after.as_deref().map(hash),
            unchanged_manifest_hash: None,
        });
    }
    // A view can live outside screens/. Keep the manifests authorizing
    // such targets through rollback, even when the manifest itself changes.
    if items.iter().any(|i| !usual_path(&i.path)) {
        if let Some(manifest) = changes.iter().find(|c| c.path == MANIFEST) {
            for (file, bytes) in [
                ("manifest.before", &manifest.before),
                ("manifest.after", &manifest.after),
            ] {
                if let Some(data) = bytes {
                    write(part(root, file)?, data)?;
                }
            }
        } else {
            let manifest = binary(&resolve(root, MANIFEST)?, MAX_JSON)?;
            write(part(root, "manifest.before")?, &manifest)?;
            items[0].unchanged_manifest_hash = Some(hash(&manifest));
        }
    }
    let bytes = serde_json::to_vec(&items)?;
    ensure!(
        bytes.len() <= MAX_JSON,
        "The transaction journal would exceed the 16 MiB recovery limit."
    );
    write(part(root, "preparing.json")?, &bytes)?;
    move_new(&part(root, "preparing.json")?, &part(root, "pending.json")?)?;
    Ok(items)
}

pub(super) fn commit(
    root: &Path,
    changes: &[Change],
    guards: &[history::Guard],
    expected: &BTreeMap<String, Version>,
) -> Result<()> {
    fs::create_dir(resolve(root, DIR)?)?;
    let result: Result<()> = (|| {
        let items = prepare(root, changes)?;
        apply(root, &items)?;
        for item in &items {
            ensure!(
                digest(&resolve(root, &item.path)?)? == item.after_hash,
                changed(&item.path)
            );
        }
        for guard in guards {
            history::verify(root, &guard.path, guard.expected.as_ref())?;
        }
        ensure!(
            Project::capture(root)?.files() == expected,
            changed("The project")
        );
        move_new(&part(root, "pending.json")?, &part(root, "committed.json")?)?;
        Ok(())
    })();
    if let Err(e) = result {
        recover(root).with_context(|| format!("Recovery incomplete after save failed: {e}"))?;
        return Err(e);
    }
    // A committed journal is safe to remove on the next open if busy.
    let _ = cleanup(root);
    Ok(())
}

fn usual_path(path: &str) -> bool {
    matches!(path, MANIFEST | METADATA | HISTORY)
        || ["source/", "screens/", "reports/", "faceplates/"]
            .iter()
            .any(|prefix| path.starts_with(prefix))
}

fn authorize(root: &Path, items: &[Item]) -> Result<()> {
    ensure!(!items.is_empty(), "Empty project save journal.");
    // A folder without project metadata may be an interrupted save or an
    // ordinary bundle with unrelated files. Require a verified rollback copy
    // of project.json before recovering any other entry in that situation.
    if !resolve(root, METADATA)?.try_exists()? {
        let (index, metadata) = items
            .iter()
            .enumerate()
            .find(|(_, item)| item.path == METADATA)
            .context("The pending save does not restore missing project metadata.")?;
        let previous = binary(&part(root, &format!("{index}.before"))?, MAX_JSON)?;
        ensure!(
            metadata.before_hash.as_deref() == Some(hash(&previous).as_str()),
            "Unverified project metadata backup."
        );
        let _: State =
            serde_json::from_slice(previous.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&previous))
                .context("Invalid project metadata backup.")?;
    }
    let mut allowed = BTreeSet::new();
    if items.iter().any(|i| !usual_path(&i.path)) {
        let add =
            |allowed: &mut BTreeSet<String>, path: PathBuf, expected: Option<&str>| -> Result<()> {
                let bytes = binary(&path, MAX_JSON)?;
                ensure!(
                    expected.is_none_or(|value| value == hash(&bytes)),
                    changed(MANIFEST)
                );
                let manifest: Value =
                    serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))?;
                allowed.extend(
                    bundle::list(&manifest["contents"], "screens")?
                        .into_iter()
                        .map(str::to_owned),
                );
                Ok(())
            };
        if let Some(manifest) = items.iter().find(|item| item.path == MANIFEST) {
            for (file, expected) in [
                ("manifest.before", &manifest.before_hash),
                ("manifest.after", &manifest.after_hash),
            ] {
                if let Some(value) = expected {
                    add(&mut allowed, part(root, file)?, Some(value))?;
                }
            }
        } else if let Some(expected) = &items[0].unchanged_manifest_hash {
            add(&mut allowed, part(root, "manifest.before")?, Some(expected))?;
        } else {
            add(&mut allowed, resolve(root, MANIFEST)?, None)?;
        }
    }
    let mut paths = BTreeSet::new();
    for item in items {
        ensure!(
            (usual_path(&item.path) || allowed.contains(&item.path))
                && paths.insert(item.path.to_lowercase())
                && (item.before_hash.is_some() || item.after_hash.is_some())
                && item
                    .before_hash
                    .iter()
                    .chain(&item.after_hash)
                    .chain(&item.unchanged_manifest_hash)
                    .all(|s| paths::is_hash(s)),
            "Invalid project save journal."
        );
        resolve(root, &item.path)?;
    }
    Ok(())
}

fn restore(root: &Path, index: usize, item: &Item) -> Result<()> {
    let target = resolve(root, &item.path)?;
    let previous = part(root, &format!("{index}.before"))?;
    let staged = part(root, &format!("{index}.stage"))?;
    let displaced = part(root, &format!("{index}.displaced"))?;
    let restoring = part(root, &format!("{index}.restore"))?;
    if item.before_hash.is_none() && staged.try_exists()? {
        return Ok(()); // The attempted creation never ran.
    }
    if displaced.try_exists()? {
        ensure!(
            digest(&displaced)? == item.after_hash,
            "An external file was displaced."
        );
        // Once the restoring copy was consumed, a later external replacement
        // or deletion belongs to the user. Never undo that change on retry.
        if restoring.try_exists()? {
            ensure!(
                digest(&restoring)? == item.before_hash,
                "Rollback copy was modified."
            );
            match digest(&target)? {
                None => move_new(&restoring, &target)?,
                current if current == item.before_hash => fs::remove_file(&restoring)?,
                _ => bail!(changed(&item.path)),
            }
        }
        return Ok(());
    }
    if item.before_hash.is_some() && !previous.try_exists()? {
        ensure!(
            item.after_hash.is_none()
                || staged.try_exists()?
                || digest(&target)? == item.before_hash,
            "Missing rollback copy."
        );
        return Ok(());
    }
    if item.before_hash.is_some() {
        ensure!(
            digest(&previous)? == item.before_hash,
            "Rollback copy was modified."
        );
    }
    let current = digest(&target)?;
    if current == item.before_hash {
        // Another path may keep this journal pending. Mark this entry as
        // unpublished so a retry never undoes a fresh write of the same bytes.
        match (&item.before_hash, &item.after_hash) {
            (None, _) => write(staged, &[])?,
            (Some(_), None) => fs::remove_file(previous)?,
            (Some(_), Some(_)) => fs::rename(previous, staged)?,
        }
        return Ok(());
    }
    if current.is_none() {
        // A deletion or an interruption between backing up and publishing.
        ensure!(
            item.after_hash.is_none() || staged.try_exists()?,
            changed(&item.path)
        );
        return move_new(&previous, &target);
    }
    ensure!(current == item.after_hash, changed(&item.path));
    if item.before_hash.is_some() {
        if restoring.try_exists()? {
            fs::remove_file(&restoring)?;
        }
        let mut copy = File::create_new(&restoring)?;
        std::io::copy(&mut File::open(&previous)?, &mut copy)?;
        copy.sync_all()?;
        ensure!(
            digest(&restoring)? == item.before_hash,
            "Rollback copy was modified."
        );
    }
    move_new(&target, &displaced)?;
    if digest(&displaced)? != item.after_hash {
        move_new(&displaced, &target)?;
        bail!(changed(&item.path));
    }
    if item.before_hash.is_some() {
        move_new(&restoring, &target)?;
    }

    Ok(())
}

fn recover(root: &Path) -> Result<()> {
    if !resolve(root, DIR)?.try_exists()? {
        return Ok(());
    }
    let pending = part(root, "pending.json")?;
    if pending.try_exists()? {
        ensure!(
            !part(root, "committed.json")?.try_exists()?,
            "Conflicting transaction journals."
        );
        let items: Vec<Item> = serde_json::from_slice(&binary(&pending, MAX_JSON)?)?;
        authorize(root, &items)?;
        let mut conflicts = vec![];
        for (index, item) in items.iter().enumerate().rev() {
            if restore(root, index, item).is_err() {
                conflicts.push(item.path.as_str());
            }
        }
        ensure!(
            conflicts.is_empty(),
            "Could not safely recover {}. The recovery journal remains in place.",
            conflicts.join(", ")
        );
        fs::remove_file(pending)?;
    }
    cleanup(root)
}

fn cleanup(root: &Path) -> Result<()> {
    let dir = resolve(root, DIR)?;
    let mut files = Vec::new();
    for item in fs::read_dir(&dir)? {
        let file = item?.file_name();
        let name = file.to_str().context("Invalid journal file.")?;
        ensure!(
            matches!(
                name,
                "preparing.json" | "committed.json" | "manifest.before" | "manifest.after"
            ) || name
                .split_once('.')
                .is_some_and(|(n, ext)| n.parse::<usize>().is_ok()
                    && matches!(
                        ext,
                        "stage" | "before" | "restore" | "displaced" | "external"
                    )),
            "Unexpected file in project journal."
        );
        files.push(part(root, name)?);
    }
    for file in files {
        fs::remove_file(file)?;
    }
    fs::remove_dir(dir)?;
    Ok(())
}
