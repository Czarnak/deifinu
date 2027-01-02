use super::*;
use deifinu::hash::sha256_hex;
use serde_json::json;
use std::cell::Cell;
use tempfile::tempdir;

const DLL: &str = "locales/pl/Companion.dll";

fn fixture(app: &Path) -> Result<()> {
    let source = app.join("worker");
    fs::create_dir_all(source.join("locales/pl"))?;
    fs::write(source.join(EXE), b"example")?;
    fs::write(source.join(DLL), b"dependency")?;
    fs::write(
        app.join("worker.lock"),
        serde_json::to_vec(&json!({
            "workerVersion":"test",
            "files":[
                {"path":DLL,"sha256":sha256_hex(b"dependency")},
                {"path":EXE,"sha256":sha256_hex(b"example")}
            ]
        }))?,
    )?;
    Ok(())
}

fn packaged<'a>(app: &'a Path, data_root: &'a Path) -> Runtime<'a> {
    Runtime {
        app,
        data_root,
        packaged: true,
    }
}

fn no_stages(root: &Path) -> io::Result<bool> {
    for entry in fs::read_dir(root)? {
        if entry?.file_name().to_string_lossy().starts_with(".stage-") {
            return Ok(false);
        }
    }
    Ok(true)
}

#[test]
fn desktop_identity_is_pinned_through_launch_and_reused_without_recopy() -> Result<()> {
    let temp = tempdir()?;
    let app = temp.path().join("Łódź/current");
    let data = temp.path().join("Łódź/data");
    let root = data.join("worker");
    fixture(&app)?;
    let runtime = packaged(&app, &data);
    let prepared = prepare(&runtime)?;
    let exe = prepared.executable().to_owned();
    let folder = exe.parent().unwrap();
    let key = folder.file_name().unwrap().to_str().unwrap();
    let used = root.join(format!(".used-{key}"));
    let dll = folder.join(DLL);
    assert_eq!(folder.parent(), Some(root.as_path()));
    assert_eq!(fs::read(&exe)?, b"example");
    assert_eq!(fs::metadata(&exe)?.modified()?, UNIX_EPOCH + PINNED);
    assert_eq!(fs::read(&dll)?, b"dependency");
    assert!(root.join(format!(".owned-{key}")).is_file());
    assert!(!used.try_exists()?);
    assert!(File::open(root.join(".worker-cache.lock")).is_err());
    let waiting = Cell::new(false);
    let blocked = acquire(&root, &|| waiting.replace(true));
    let interrupted = blocked.unwrap_err();
    assert!(interrupted.to_string().contains("cancel"));
    assert_eq!(
        super::super::Failure::preparation(interrupted).code,
        "cancelled"
    );
    assert!(File::options().write(true).open(&dll).is_err());
    assert!(fs::rename(folder, root.join("moved")).is_err());
    prepared.record_use();
    assert!(used.is_file());
    assert!(File::open(root.join(".worker-cache.lock")).is_err());
    drop(prepared);

    let sentinel = UNIX_EPOCH + PINNED + Duration::from_secs(60);
    File::options()
        .write(true)
        .open(&dll)?
        .set_modified(sentinel)?;
    assert_eq!(prepare(&runtime)?.executable(), exe);
    assert_eq!(fs::metadata(&dll)?.modified()?, sentinel);
    assert!(no_stages(&root)?);
    Ok(())
}

#[test]
fn packaged_launch_rechecks_the_lock_and_bundled_source_even_on_a_hit() -> Result<()> {
    let temp = tempdir()?;
    let app = temp.path().join("app");
    let data = temp.path().join("data");
    fixture(&app)?;
    let runtime = packaged(&app, &data);
    let exe = prepare(&runtime)?.executable().to_owned();
    let source = app.join("worker");
    fs::remove_file(app.join("worker.lock"))?;
    assert!(prepare(&runtime).is_err());
    fixture(&app)?;
    fs::write(source.join(DLL), b"unexpected")?;
    assert!(prepare(&runtime).is_err());
    fixture(&app)?;
    fs::write(source.join("extra.dll"), b"unexpected")?;
    assert!(prepare(&runtime).is_err());
    fs::rename(&source, app.join("unavailable"))?;
    assert!(prepare(&runtime).is_err());
    assert_eq!(fs::read(exe.parent().unwrap().join(DLL))?, b"dependency");
    Ok(())
}

#[test]
fn development_uses_the_bundled_file_set_and_rejects_overlapping_roots() -> Result<()> {
    let temp = tempdir()?;
    let app = temp.path().join("app");
    let data = temp.path().join("data");
    let source = app.join("worker");
    fs::create_dir_all(&source)?;
    fs::write(source.join(EXE), b"example")?;
    let mut runtime = Runtime {
        app: &app,
        data_root: &data,
        packaged: false,
    };
    let exe = prepare(&runtime)?.executable().to_owned();
    assert_eq!(
        exe,
        data.join("worker/fee6c514081d57935685951e98ddae35c923fe0736f02d030c5b97f471cb946c")
            .join(EXE)
    );
    fs::write(source.join("new.dll"), b"added")?;
    assert_ne!(prepare(&runtime)?.executable(), exe);
    runtime.data_root = &source;
    assert!(prepare(&runtime).is_err());
    assert!(!source.join("worker").try_exists()?);
    Ok(())
}

#[test]
fn repairs_corrupt_incomplete_and_wrongly_timestamped_copies_and_file_collisions() -> Result<()> {
    let temp = tempdir()?;
    let app = temp.path().join("app");
    let data = temp.path().join("data");
    fixture(&app)?;
    let runtime = packaged(&app, &data);
    let exe = prepare(&runtime)?.executable().to_owned();
    let folder = exe.parent().unwrap();
    let dll = folder.join(DLL);
    let extra = folder.join("extra.dll");
    for damage in 0..5 {
        match damage {
            0 => fs::write(&dll, b"unexpected")?,
            1 => fs::remove_file(&dll)?,
            2 => fs::write(&extra, b"extra")?,
            3 => File::options()
                .write(true)
                .open(&exe)?
                .set_modified(UNIX_EPOCH)?,
            _ => {
                fs::rename(folder, temp.path().join("old"))?;
                fs::write(folder, b"file at digest path")?;
            }
        }
        let prepared = prepare_with(&runtime, |_| false, || false)?;
        assert_eq!(prepared.executable(), exe);
        assert_eq!(fs::metadata(&exe)?.modified()?, UNIX_EPOCH + PINNED);
        assert_eq!(fs::read(&dll)?, b"dependency");
        assert!(!extra.try_exists()?);
        assert!(no_stages(&data.join("worker"))?);
    }
    Ok(())
}

#[test]
fn active_cancelled_and_locked_repairs_leave_the_old_copy_untouched() -> Result<()> {
    let temp = tempdir()?;
    let app = temp.path().join("app");
    let data = temp.path().join("data");
    let root = data.join("worker");
    fixture(&app)?;
    let runtime = packaged(&app, &data);
    let exe = prepare(&runtime)?.executable().to_owned();
    let folder = exe.parent().unwrap();
    let dll = folder.join(DLL);
    fs::write(&dll, b"damaged")?;
    let busy = prepare_with(&runtime, |path| path == folder, || false)
        .err()
        .unwrap();
    assert!(busy.to_string().contains("in use"));
    assert_eq!(fs::read(&dll)?, b"damaged");
    assert!(no_stages(&root)?);
    let stop = Cell::new(false);
    let result = prepare_with(
        &runtime,
        |_| {
            stop.set(true);
            false
        },
        || stop.get(),
    );
    assert!(stop.get() && result.is_err());
    let held = File::options().read(true).share_mode(0).open(&dll)?;
    assert!(prepare_with(&runtime, |_| false, || false).is_err());
    drop(held);
    assert_eq!(fs::read(&dll)?, b"damaged");
    assert_eq!(fs::read(&exe)?, b"example");
    assert!(no_stages(&root)?);
    Ok(())
}

#[test]
fn losing_the_initial_publish_race_cannot_claim_an_unrelated_directory() -> Result<()> {
    let temp = tempdir()?;
    let app = temp.path().join("app");
    let root = temp.path().join("cache");
    fs::create_dir(&app)?;
    fs::create_dir(&root)?;
    fs::write(app.join(EXE), b"example")?;
    let expected = Inventory::read(&app, false)?;
    let folder = root.join(&expected.key);
    let marker = root.join(format!(".owned-{}", expected.key));
    let competitor = || {
        // The last cancellation check follows verification of the staged
        // executable. Earlier probes cannot open it while the writer owns it.
        if fs::read_dir(&root).unwrap().flatten().any(|entry| {
            entry.file_name().to_string_lossy().starts_with(".stage-")
                && File::open(entry.path().join(EXE)).is_ok()
        }) {
            fs::create_dir(&folder).unwrap();
            fs::write(folder.join("keep"), b"unrelated").unwrap();
        }
        false
    };
    assert!(publish(&root, &folder, &expected, |_| false, &competitor).is_err());
    assert_eq!(fs::read(folder.join("keep"))?, b"unrelated");
    assert!(!marker.try_exists()?);
    Ok(())
}

#[test]
fn repair_requires_the_existing_owner_marker_to_be_safe_and_writable() -> Result<()> {
    let temp = tempdir()?;
    let app = temp.path().join("app");
    let data = temp.path().join("data");
    fixture(&app)?;
    let runtime = packaged(&app, &data);
    let exe = prepare(&runtime)?.executable().to_owned();
    let folder = exe.parent().unwrap();
    let marker = data.join("worker").join(format!(
        ".owned-{}",
        folder.file_name().unwrap().to_str().unwrap()
    ));
    fs::remove_file(&marker)?;
    let external = temp.path().join("external");
    fs::write(&external, b"preserve")?;
    let dll = folder.join(DLL);
    fs::write(&dll, b"changed")?;
    for linked in [false, true] {
        if linked {
            fs::hard_link(&external, &marker)?;
        }
        assert!(prepare_with(&runtime, |_| false, || false).is_err());
        assert_eq!(fs::read(&exe)?, b"example");
        assert_eq!(fs::read(&dll)?, b"changed");
        assert_eq!(fs::read(&external)?, b"preserve");
    }
    Ok(())
}

#[test]
fn refuses_hardlinked_repair_targets_without_mutating_the_other_link() -> Result<()> {
    let temp = tempdir()?;
    let app = temp.path().join("app");
    let data = temp.path().join("data");
    fixture(&app)?;
    let runtime = packaged(&app, &data);
    let exe = prepare(&runtime)?.executable().to_owned();
    let folder = exe.parent().unwrap();
    let external = temp.path().join("external");
    fs::write(&external, b"preserve")?;
    let owner = data.join("worker").join(format!(
        ".owned-{}",
        folder.file_name().unwrap().to_str().unwrap()
    ));
    fs::remove_file(&owner)?;
    fs::rename(folder, temp.path().join("old"))?;
    fs::hard_link(&external, folder)?;
    assert!(prepare_with(&runtime, |_| false, || false).is_err());
    assert_eq!(fs::read(folder)?, b"preserve");
    assert_eq!(fs::read(external)?, b"preserve");
    assert!(!owner.try_exists()?);
    assert!(no_stages(&data.join("worker"))?);
    Ok(())
}
