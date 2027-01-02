//! A save publishes its pending journal before moving any project files.
//! Keep the .NET journal spelling and layout so either host can roll back a
//! process interruption. Conflicts preserve both the external file and journal.
use super::*;
use paths::move_new;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::fs::{self, File, OpenOptions};
use std::io::Write;

#[cfg(test)]
mod commit_tests;

const DIR: &str = ".editor/transaction";
const LOCK: &str = ".editor/write.lock";
const IN_USE: &str =
    "The project is in use by another Deifinu command. Try again when it finishes.";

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
        "This folder is not an editable project. Create one with project create."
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
    let file = match options.open(resolve(root, LOCK)?) {
        Ok(file) => file,
        #[cfg(windows)]
        Err(error) if matches!(error.raw_os_error(), Some(32 | 33)) => bail!(IN_USE),
        Err(error) => return Err(error.into()),
    };
    match file.try_lock() {
        Ok(()) => {}
        Err(fs::TryLockError::WouldBlock) => bail!(IN_USE),
        Err(fs::TryLockError::Error(error)) => return Err(error.into()),
    }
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

fn verify_version(
    root: &Path,
    relative: &str,
    expected: Option<&str>,
    allow_delete: bool,
) -> Result<Option<File>> {
    let path = resolve(root, relative)?;
    if let Some(expected) = expected {
        return Ok(Some(paths::open_version(
            &path,
            expected,
            relative,
            allow_delete,
        )?));
    }
    ensure!(!path.try_exists()?, changed_externally(relative));
    Ok(None)
}

// Retain the same manifest bytes that authorized custom screen paths. Registry
// packages also require both snapshots to prove ownership during recovery.
struct Plan<'a> {
    items: Vec<Item>,
    manifests: Vec<(&'static str, Cow<'a, [u8]>)>,
}

fn preflight<'a>(
    root: &Path,
    changes: &'a [Change],
    guards: &[history::Guard],
) -> Result<Plan<'a>> {
    let mut items = Vec::with_capacity(changes.len());
    let mut seen = BTreeSet::new();
    for change in changes {
        ensure!(
            change.before.is_some() || change.after.is_some(),
            "A save entry must change at least one file version."
        );
        ensure!(
            seen.insert(crate::ordinal_path_key(&change.path)),
            "The project save contains a duplicate path: {}.",
            change.path
        );
        items.push(Item {
            path: change.path.clone(),
            before_hash: change.before.as_deref().map(hash),
            after_hash: change.after.as_deref().map(hash),
            unchanged_manifest_hash: None,
        });
    }
    let mut manifests = Vec::new();
    let custom: Vec<_> = changes
        .iter()
        .map(|change| change.path.as_str())
        .chain(
            guards
                .iter()
                .map(|guard| guard.path.as_str())
                .filter(|path| !path.starts_with("faceplates/")),
        )
        .filter(|path| !usual_path(path))
        .collect();
    if !custom.is_empty() {
        if let Some(manifest) = changes.iter().find(|c| c.path == MANIFEST) {
            for (file, bytes) in [
                ("manifest.before", &manifest.before),
                ("manifest.after", &manifest.after),
            ] {
                if let Some(data) = bytes {
                    manifests.push((file, Cow::Borrowed(data.as_slice())));
                }
            }
        } else {
            let manifest = binary(&resolve(root, MANIFEST)?, MAX_JSON)?;
            items[0].unchanged_manifest_hash = Some(hash(&manifest));
            manifests.push(("manifest.before", Cow::Owned(manifest)));
        }
        let mut views = BTreeSet::new();
        for (_, bytes) in &manifests {
            let value: Value =
                serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes))?;
            views.extend(
                bundle::list(&value["contents"], "screens")?
                    .into_iter()
                    .map(str::to_owned),
            );
        }
        ensure!(
            custom
                .into_iter()
                .all(|path| embed::reserved(path) || views.contains(path)),
            "A save entry must refer to a viewer, source, or editor state file in the project."
        );
    }
    for item in &items {
        verify_version(root, &item.path, item.before_hash.as_deref(), true)?;
    }
    for guard in guards {
        let expected = guard.expected.as_ref().map(|s| s.hash.as_str());
        verify_version(root, &guard.path, expected, false)?;
    }
    Ok(Plan { items, manifests })
}

fn prepare(root: &Path, changes: &[Change], plan: &Plan<'_>) -> Result<()> {
    for (index, change) in changes.iter().enumerate() {
        if let Some(after) = &change.after {
            write(part(root, &format!("{index}.stage"))?, after)?;
            #[cfg(test)]
            commit_tests::checkpoint(root, "stage", index)?;
        }
    }
    for (file, bytes) in &plan.manifests {
        write(part(root, file)?, bytes)?;
        #[cfg(test)]
        commit_tests::checkpoint(root, file, 0)?;
    }
    // Never make a journal pending unless the recovery reader can authorize it.
    authorize(root, &plan.items)?;
    let bytes = serde_json::to_vec(&plan.items)?;
    ensure!(
        bytes.len() <= MAX_JSON,
        "The transaction journal would exceed the 16 MiB recovery limit."
    );
    write(part(root, "preparing.json")?, &bytes)?;
    #[cfg(test)]
    commit_tests::checkpoint(root, "preparing.json", 0)?;
    move_new(&part(root, "preparing.json")?, &part(root, "pending.json")?)?;
    #[cfg(test)]
    commit_tests::checkpoint(root, "pending.json", 0)?;
    Ok(())
}

fn apply(root: &Path, index: usize, item: &Item) -> Result<()> {
    // Deny in-place writers but permit atomic replacement of this version.
    let _current = verify_version(root, &item.path, item.before_hash.as_deref(), true)?;
    let path = resolve(root, &item.path)?;
    let staged = part(root, &format!("{index}.stage"))?;
    if item.before_hash.is_none() {
        fs::create_dir_all(path.parent().unwrap())?;
        return move_new(&staged, &resolve(root, &item.path)?);
    }
    let previous = part(root, &format!("{index}.before"))?;
    if item.after_hash.is_none() {
        move_new(&path, &previous)?;
    } else {
        paths::replace_with_backup(&staged, &path, &previous)?;
    }
    ensure!(
        digest(&previous)? == item.before_hash,
        changed_externally(&item.path)
    );
    Ok(())
}

fn publish(
    root: &Path,
    items: &[Item],
    guards: &[history::Guard],
    expected: &BTreeMap<String, Version>,
) -> Result<()> {
    let checked = items
        .iter()
        .map(|item| (item.path.as_str(), item.after_hash.as_deref()))
        .chain(guards.iter().map(|guard| {
            (
                guard.path.as_str(),
                guard.expected.as_ref().map(|s| s.hash.as_str()),
            )
        }));
    let mut handles = Vec::with_capacity(items.len() + guards.len());
    for (path, version) in checked.clone() {
        if let Some(version) = version {
            handles.push(paths::open_version(
                &resolve(root, path)?,
                version,
                path,
                false,
            )?);
        }
    }
    // Keep the full snapshot check, but report a guarded path that appeared
    // during the write before falling back to a general snapshot conflict.
    let snapshot_matches = Project::capture(root).map(|p| p.files() == expected);
    #[cfg(test)]
    commit_tests::checkpoint(root, "checked", items.len())?;
    // Missing files have no handle. Recheck them immediately before commit.
    for (path, version) in checked {
        if version.is_none() {
            verify_version(root, path, None, false)?;
        }
    }
    ensure!(snapshot_matches?, changed("The project"));
    move_new(&part(root, "pending.json")?, &part(root, "committed.json")?)?;
    drop(handles);
    Ok(())
}

pub(super) fn commit(
    root: &Path,
    changes: &[Change],
    guards: &[history::Guard],
    expected: &BTreeMap<String, Version>,
) -> Result<()> {
    if changes.is_empty() {
        return Ok(());
    }
    let plan = preflight(root, changes, guards)?;
    fs::create_dir(resolve(root, DIR)?)?;
    let result: Result<()> = (|| {
        #[cfg(test)]
        commit_tests::checkpoint(root, "directory", 0)?;
        prepare(root, changes, &plan)?;
        for (index, item) in plan.items.iter().enumerate() {
            apply(root, index, item)?;
            #[cfg(test)]
            commit_tests::checkpoint(root, "pending.json", index + 1)?;
        }
        publish(root, &plan.items, guards, expected)
    })();
    if let Err(error) = result {
        if let Err(recovery) = recover(root) {
            bail!(Problem(
                "file_error",
                format!("The save was interrupted and recovery is incomplete. {recovery}")
            ));
        }
        return Err(error);
    }
    #[cfg(test)]
    commit_tests::checkpoint(root, "committed.json", plan.items.len())?;
    // A committed journal is safe to remove on the next open if busy.
    let _ = cleanup(root);
    Ok(())
}

#[cfg(test)]
mod recovery_tests;

fn usual_path(path: &str) -> bool {
    matches!(path, MANIFEST | METADATA | HISTORY)
        || ["source/", "screens/", "reports/"]
            .iter()
            .any(|prefix| path.starts_with(prefix))
}

fn authorize(root: &Path, items: &[Item]) -> Result<()> {
    ensure!(
        !items.is_empty(),
        "The editor could not read the interrupted save journal."
    );
    let mut seen = BTreeSet::new();
    for (index, item) in items.iter().enumerate() {
        resolve(root, &item.path)?;
        ensure!(
            seen.insert(crate::ordinal_path_key(&item.path)),
            "The project save contains a duplicate path: {}.",
            item.path
        );
        ensure!(
            (item.before_hash.is_some() || item.after_hash.is_some())
                && (index == 0 || item.unchanged_manifest_hash.is_none())
                && item
                    .before_hash
                    .iter()
                    .chain(&item.after_hash)
                    .chain(&item.unchanged_manifest_hash)
                    .all(|s| paths::is_hash(s)),
            "The editor could not read the interrupted save journal."
        );
    }
    // A folder without project metadata may be an interrupted save or an
    // ordinary bundle with unrelated files. Require a verified rollback copy
    // of project.json before recovering any other entry in that situation.
    let metadata_path = resolve(root, METADATA)?;
    if !metadata_path.try_exists()? {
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
        let value =
            serde_json::from_slice(previous.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&previous))
                .context("Invalid project metadata backup.")?;
        bundle::metadata(value).context("Invalid project metadata backup.")?;
    } else {
        ensure!(metadata_path.is_file(), "Invalid project metadata path.");
    }
    let mut allowed = BTreeSet::new();
    for (index, item) in items.iter().enumerate() {
        // Legacy standalone faceplate entries are harmless only when the
        // creation was never published or a previous rollback removed it.
        if item.path.starts_with("faceplates/")
            && !embed::reserved(&item.path)
            && item.before_hash.is_none()
            && !part(root, &format!("{index}.displaced"))?.try_exists()?
            && (part(root, &format!("{index}.stage"))?.try_exists()?
                || !resolve(root, &item.path)?.try_exists()?)
        {
            allowed.insert(item.path.clone());
        }
    }
    if items
        .iter()
        .any(|i| !usual_path(&i.path) && !allowed.contains(&i.path))
    {
        authorize_custom(root, items, &mut allowed)?;
    }
    for item in items {
        ensure!(
            usual_path(&item.path) || allowed.contains(&item.path),
            "A save entry must refer to a viewer, source, or editor state file in the project."
        );
    }
    Ok(())
}

fn read_manifest(path: &Path, expected: Option<&str>) -> Result<Value> {
    let bytes = binary(path, MAX_JSON)?;
    ensure!(
        expected.is_none_or(|value| value == hash(&bytes)),
        changed(MANIFEST)
    );
    Ok(serde_json::from_slice(
        bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes),
    )?)
}

fn view_paths(manifest: &Value) -> Result<BTreeSet<String>> {
    Ok(bundle::list(&manifest["contents"], "screens")?
        .into_iter()
        .filter(|name| !embed::reserved(name))
        .map(str::to_owned)
        .collect())
}

// A snapshot is a description, not proof that its paths ever belonged to the
// project. Bind both versions to the actual replace, including the two legacy
// rename gaps and a retry after the manifest has already been rolled back.
// Desktop package-only transactions do not write separate manifest snapshots.
fn manifest_versions(root: &Path, index: usize, item: &Item) -> Result<(Value, Value, bool)> {
    let before = item
        .before_hash
        .as_deref()
        .context("Missing previous manifest hash.")?;
    let after = item
        .after_hash
        .as_deref()
        .context("Missing new manifest hash.")?;
    let target = resolve(root, MANIFEST)?;
    let backup = part(root, &format!("{index}.before"))?;
    let staged = part(root, &format!("{index}.stage"))?;
    let displaced = part(root, &format!("{index}.displaced"))?;
    let current = digest(&target)?;
    let (old, new, published) = if displaced.try_exists()? {
        let restoring = digest(&part(root, &format!("{index}.restore"))?)?;
        ensure!(
            !staged.try_exists()?
                && (restoring.is_none()
                    || (restoring == item.before_hash
                        && (current.is_none() || current == item.before_hash))),
            changed(MANIFEST)
        );
        // Once the restoring copy was consumed, the live manifest may
        // already contain a subsequent edit. Leave that version untouched.
        (backup, displaced, true)
    } else if staged.try_exists()? {
        if backup.try_exists()? {
            ensure!(digest(&backup)? == item.before_hash, changed(MANIFEST));
        }
        let old = if current.is_none() { backup } else { target };
        (old, staged, false)
    } else {
        (backup, target, true)
    };
    let previous = read_manifest(&old, Some(before))?;
    let next = read_manifest(&new, Some(after))?;
    for (name, stamp) in [("manifest.before", before), ("manifest.after", after)] {
        if let Some(snapshot) = digest(&part(root, name)?)? {
            ensure!(snapshot == stamp, changed(MANIFEST));
        }
    }
    Ok((previous, next, published))
}

// A custom creation preceding a still-staged manifest has no rollback copy
// of its own. Require the rest of the journal to describe an actual prefix
// of applied writes followed by unpublished entries before removing it.
fn verify_save_prefix(root: &Path, items: &[Item], manifest: usize) -> Result<()> {
    let mut stopped = false;
    for (i, item) in items.iter().enumerate() {
        if i == manifest {
            stopped = true;
            continue;
        }
        let staged = digest(&part(root, &format!("{i}.stage"))?)?;
        let backup = digest(&part(root, &format!("{i}.before"))?)?;
        let displaced = digest(&part(root, &format!("{i}.displaced"))?)?;
        let current = digest(&resolve(root, &item.path)?)?;
        let unpublished = staged == item.after_hash
            && backup.is_none()
            && displaced.is_none()
            && current == item.before_hash;
        let applied = staged.is_none()
            && backup == item.before_hash
            && (if displaced.is_some() {
                displaced == item.after_hash
            } else {
                current == item.after_hash
            });
        ensure!(
            unpublished || (!stopped && applied),
            "Inconsistent staged save journal."
        );
        stopped |= unpublished;
    }
    Ok(())
}

fn authorize_custom(root: &Path, items: &[Item], allowed: &mut BTreeSet<String>) -> Result<()> {
    if let Some((index, manifest)) = items
        .iter()
        .enumerate()
        .find(|(_, item)| item.path == MANIFEST)
    {
        let (before, after, published) = manifest_versions(root, index, manifest)?;
        let previous = view_paths(&before)?;
        let next = view_paths(&after)?;
        let mut require_prefix = false;
        for (i, item) in items.iter().enumerate() {
            let new_view = !usual_path(&item.path)
                && !previous.contains(&item.path)
                && next.contains(&item.path);
            let new_asset = embed::reserved(&item.path) && item.before_hash.is_none();
            if !new_view && !new_asset {
                continue;
            }
            let staged = part(root, &format!("{i}.stage"))?.try_exists()?;
            let displaced = digest(&part(root, &format!("{i}.displaced"))?)?;
            ensure!(
                item.before_hash.is_none()
                    && (displaced.is_none() || (!staged && displaced == item.after_hash)),
                "An unpublished manifest cannot authorize this save entry."
            );
            require_prefix |= !published && !staged && displaced.is_none();
        }
        if require_prefix {
            verify_save_prefix(root, items, index)?;
        }
        allowed.extend(previous);
        allowed.extend(next);
        if let Some(first) = items.iter().find(|i| embed::reserved(&i.path)) {
            let (base, full) = if first.before_hash.is_none() {
                (&before, &after)
            } else {
                (&after, &before)
            };
            verify_assets(root, items, allowed, first, base, full)?;
        }
    } else if let Some(expected) = &items[0].unchanged_manifest_hash {
        let snapshot = read_manifest(&part(root, "manifest.before")?, Some(expected))?;
        let views = view_paths(&snapshot)?;
        if digest(&resolve(root, MANIFEST)?)?.as_ref() != Some(expected) {
            // The desktop may have replaced just a view while an independent
            // writer changed bundle.json. Only an attested replacement can
            // be restored in this case. A snapshot cannot authorize removal.
            for (i, item) in items.iter().enumerate() {
                if usual_path(&item.path) || !views.contains(&item.path) {
                    continue;
                }
                let before = digest(&part(root, &format!("{i}.before"))?)?;
                let stage = digest(&part(root, &format!("{i}.stage"))?)?;
                let displaced = digest(&part(root, &format!("{i}.displaced"))?)?;
                if before.is_none()
                    && stage.is_some()
                    && stage == item.after_hash
                    && displaced.is_none()
                {
                    continue;
                }
                ensure!(
                    item.before_hash.is_some()
                        && item.after_hash.is_some()
                        && before == item.before_hash
                        && stage.is_none()
                        && (digest(&resolve(root, &item.path)?)? == item.after_hash
                            || displaced == item.after_hash),
                    "The saved manifest does not belong to this project."
                );
            }
        }
        allowed.extend(views);
    } else {
        allowed.extend(view_paths(&read_manifest(
            &resolve(root, MANIFEST)?,
            None,
        )?)?);
    }
    Ok(())
}

fn verify_assets(
    root: &Path,
    items: &[Item],
    allowed: &mut BTreeSet<String>,
    first: &Item,
    base: &Value,
    full: &Value,
) -> Result<()> {
    let adding = first.before_hash.is_none();
    let mut assets = embed::added_paths(base, full)?;
    if embed::numbered(&first.path) {
        allowed.extend(embed::desktop_edits(base, full)?);
    }
    for item in items {
        if embed::reserved(&item.path) {
            ensure!(
                assets.remove(&item.path)
                    && item.before_hash.is_none() == adding
                    && item.after_hash.is_some() == adding,
                "Invalid registry asset in save journal."
            );
            allowed.insert(item.path.clone());
        } else {
            ensure!(
                matches!(item.path.as_str(), MANIFEST | HISTORY) || allowed.contains(&item.path),
                "Unrelated target in registry save journal."
            );
        }
    }
    ensure!(
        assets.is_empty(),
        "Incomplete registry package in save journal."
    );
    // Some bytes may still be staged, others already published or moved
    // aside by a previous interrupted rollback attempt.
    let locations: BTreeMap<_, _> = items
        .iter()
        .enumerate()
        .map(|(i, item)| (item.path.as_str(), (i, item)))
        .collect();
    embed::verify_packages(base, full, |path| {
        let (i, item) = locations.get(path).context("Missing registry asset.")?;
        let stamp = item
            .after_hash
            .as_ref()
            .or(item.before_hash.as_ref())
            .context("Missing registry asset stamp.")?;
        for candidate in [
            resolve(root, path)?,
            part(root, &format!("{i}.before"))?,
            part(root, &format!("{i}.stage"))?,
            part(root, &format!("{i}.displaced"))?,
        ] {
            if candidate.is_file() {
                let bytes = binary(&candidate, MAX_FILE)?;
                if hash(&bytes) == *stamp {
                    return Ok(bytes);
                }
            }
        }
        bail!("Cannot verify an interrupted faceplate package.")
    })
}

fn copy_for_restore(source: &Path, restoring: &Path, expected: &str) -> Result<()> {
    // Never discard an interrupted rollback copy. It can be reused only
    // when it is the exact version we would have written.
    if !restoring.try_exists()? {
        let mut copy = File::create_new(restoring)?;
        std::io::copy(&mut File::open(source)?, &mut copy)?;
        copy.sync_all()?;
    }
    ensure!(
        digest(restoring)?.as_deref() == Some(expected),
        "Rollback copy was modified."
    );
    Ok(())
}

fn restore_creation(root: &Path, index: usize, target: &Path, item: &Item) -> Result<()> {
    let staged = part(root, &format!("{index}.stage"))?;
    let displaced = part(root, &format!("{index}.displaced"))?;
    let after = item
        .after_hash
        .as_deref()
        .context("Missing creation hash.")?;
    if staged.try_exists()? {
        ensure!(!displaced.try_exists()?, changed(&item.path));
        return Ok(());
    }
    if let Some(displaced_hash) = digest(&displaced)? {
        if displaced_hash != after {
            if !target.try_exists()? {
                move_new(&displaced, target)?;
            }
            bail!(changed(&item.path));
        }
        // Already rolled back. Any file subsequently created belongs to its writer.
        return Ok(());
    }
    if !target.try_exists()? {
        // Mark this path unpublished before retrying other conflicting entries.
        return write(staged, &[]);
    }
    {
        let _current = paths::open_version(target, after, &item.path, true)?;
        move_new(target, &displaced)?;
    }
    if digest(&displaced)?.as_deref() != Some(after) {
        move_new(&displaced, target)?;
        bail!(changed(&item.path));
    }
    Ok(())
}

fn restore(root: &Path, index: usize, item: &Item) -> Result<()> {
    let target = resolve(root, &item.path)?;
    let previous = part(root, &format!("{index}.before"))?;
    let staged = part(root, &format!("{index}.stage"))?;
    let displaced = part(root, &format!("{index}.displaced"))?;
    let restoring = part(root, &format!("{index}.restore"))?;
    let external = part(root, &format!("{index}.external"))?;
    ensure!(!external.try_exists()?, changed(&item.path));
    let Some(before) = item.before_hash.as_deref() else {
        ensure!(
            !previous.try_exists()? && !restoring.try_exists()?,
            changed(&item.path)
        );
        return restore_creation(root, index, &target, item);
    };
    if !previous.try_exists()? {
        // No preimage means an unpublished change or an already consumed
        // rollback. A replacement must still have its stage or original bytes.
        ensure!(
            !displaced.try_exists()?
                && !restoring.try_exists()?
                && (item.after_hash.is_none()
                    || staged.try_exists()?
                    || digest(&target)? == item.before_hash),
            "Missing rollback copy."
        );
        return Ok(());
    }
    ensure!(
        digest(&previous)? == item.before_hash,
        "Rollback copy was modified."
    );
    let current = digest(&target)?;
    let Some(after) = item.after_hash.as_deref() else {
        ensure!(
            !displaced.try_exists()? && !restoring.try_exists()?,
            changed(&item.path)
        );
        if current.is_none() {
            return move_new(&previous, &target);
        }
        let _current = paths::open_version(&target, before, &item.path, false)?;
        fs::remove_file(previous)?;
        return Ok(());
    };

    if !displaced.try_exists()? {
        if current == item.before_hash {
            // Return to the unpublished state. A subsequent write of the same
            // bytes as the failed save must not be rolled back on a later retry.
            let _current = paths::open_version(&target, before, &item.path, false)?;
            if restoring.try_exists()? {
                ensure!(
                    digest(&restoring)? == item.before_hash,
                    "Rollback copy was modified."
                );
                fs::remove_file(restoring)?;
            }
            if staged.try_exists()? {
                ensure!(digest(&staged)? == item.after_hash, changed(&item.path));
                fs::remove_file(previous)?;
                return Ok(());
            }
            return move_new(&previous, &staged);
        }
        if current.is_none() {
            // Legacy two-move replacement interrupted between backup and publication.
            ensure!(
                staged.try_exists()? && !restoring.try_exists()?,
                changed(&item.path)
            );
            return move_new(&previous, &target);
        }
        ensure!(current.as_deref() == Some(after), changed(&item.path));
        copy_for_restore(&previous, &restoring, before)?;
        let _current = paths::open_version(&target, after, &item.path, true)?;
        paths::replace_with_backup(&restoring, &target, &displaced)?;
    }

    let displaced_hash = digest(&displaced)?.context("Missing displaced file.")?;
    if displaced_hash != after {
        // An external writer won the race with replacement. Return those bytes
        // if the target is still our preimage. Keep all copies for review.
        let current = digest(&target)?;
        if current.as_deref() == Some(before) {
            copy_for_restore(&displaced, &restoring, &displaced_hash)?;
            let _current = paths::open_version(&target, before, &item.path, true)?;
            paths::replace_with_backup(&restoring, &target, &external)?;
        } else if current.is_none() {
            move_new(&displaced, &target)?;
        }
        bail!(changed(&item.path));
    }
    // A consumed restoring file proves success. Later external changes, even
    // a deletion, belong to the user. An interrupted replacement still has
    // its restoring file and must finish without overwriting a third version.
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
    Ok(())
}

fn read_items(marker: &Path) -> Result<Vec<Item>> {
    let bytes = binary(marker, MAX_JSON)?;
    let records = serde_json::from_slice::<Vec<history::Object<Item>>>(
        bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes),
    )?;
    Ok(records.into_iter().map(|record| record.0).collect())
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
        let items = read_items(&pending)?;
        authorize(root, &items)?;
        journal_files(root, Some("pending.json"), items.len())?;
        let mut conflicts = vec![];
        for (index, item) in items.iter().enumerate().rev() {
            if restore(root, index, item).is_err() {
                conflicts.push(item.path.as_str());
            }
        }
        ensure!(
            conflicts.is_empty(),
            "Could not safely recover these files: {}. The recovery journal is still present.",
            conflicts.join(", ")
        );
        // A terminal marker means no more project writes, whether the original
        // save succeeded or rollback finished. Retire pending atomically so a
        // cleanup interruption cannot be confused with orphaned backups.
        move_new(&pending, &part(root, "committed.json")?)?;
    }
    cleanup(root)
}

fn journal_files(root: &Path, marker: Option<&str>, count: usize) -> Result<Vec<PathBuf>> {
    let dir = resolve(root, DIR)?;
    let mut files = Vec::new();
    for item in fs::read_dir(&dir)? {
        let file = item?.file_name();
        let name = file.to_str().context("Invalid journal file.")?;
        let path = part(root, name)?;
        ensure!(
            path.symlink_metadata()?.is_file(),
            "Unexpected entry in project journal."
        );
        if Some(name) == marker {
            continue;
        }
        let artifact = name.split_once('.').is_some_and(|(n, ext)| {
            n.parse::<usize>()
                .is_ok_and(|index| index < count && index.to_string() == n)
                && (ext == "stage"
                    || (marker.is_some()
                        && matches!(ext, "before" | "restore" | "displaced" | "external")))
        });
        ensure!(
            artifact
                || matches!(
                    name,
                    "preparing.json" | "manifest.before" | "manifest.after"
                ),
            "The editor found an unexpected file in its transaction directory."
        );
        files.push(path);
    }
    Ok(files)
}

fn cleanup(root: &Path) -> Result<()> {
    let committed = part(root, "committed.json")?;
    let (marker, count) = if committed.try_exists()? {
        (Some("committed.json"), read_items(&committed)?.len())
    } else {
        // Interrupted preparation may leave stages, never rollback copies.
        (None, usize::MAX)
    };
    for file in journal_files(root, marker, count)? {
        fs::remove_file(file)?;
    }
    if marker.is_some() {
        fs::remove_file(committed)?;
    }
    fs::remove_dir(resolve(root, DIR)?)?;
    Ok(())
}
