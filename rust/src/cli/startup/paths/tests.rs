use super::*;
use std::os::windows::fs::OpenOptionsExt;
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

const STABLE: &str = r#"<package xmlns="http://schemas.microsoft.com/packaging/2010/07/nuspec.xsd">
  <metadata>
    <id>DeifinuDesktop</id><version>0.1.0</version><channel>stable</channel>
    <mainExe>Deifinu.exe</mainExe><os>win</os><rid>win-x64</rid>
  </metadata>
</package>"#;

fn detect(root: &Path, app: &Path) -> Paths {
    Paths::for_directory(app, &root.join("local"), &root.join("roaming")).unwrap()
}

fn install(root: &Path) -> PathBuf {
    let parent = root.join("local/DeifinuDesktop");
    let current = parent.join("current");
    fs::create_dir_all(&current).unwrap();
    fs::write(parent.join("Update.exe"), []).unwrap();
    fs::write(current.join("Deifinu.exe"), []).unwrap();
    fs::write(current.join("sq.version"), STABLE).unwrap();
    current
}

#[test]
fn only_the_verified_current_installation_uses_roaming_settings() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let current = install(root);
    for version in [
        STABLE.to_owned(),
        STABLE
            .replace("stable", "beta")
            .replace("0.1.0", "0.1.0-rc.1"),
    ] {
        fs::write(current.join("sq.version"), version).unwrap();
        let paths = detect(root, &current);
        assert_eq!(paths.data_root, root.join("local/DeifinuDesktop"));
        assert!(paths.packaged);
        assert_eq!(paths.coordination_root.as_ref(), Some(&paths.data_root));
        assert_eq!(paths.settings_root, root.join("roaming/Deifinu"));
        assert!(!paths.settings_root.exists());
        assert!(paths.legacy_root.is_none());
    }

    for invalid in [
        STABLE.replace("DeifinuDesktop", "Other"),
        STABLE.replace("Deifinu.exe", "deifinu-cli.exe"),
        STABLE.replace("win-x64", "win-arm64"),
        STABLE.replace("stable", "beta"),
        STABLE.replace("0.1.0", "01.1.0"),
        STABLE.replace("0.1.0", "0.1.0+build"),
        STABLE
            .replace("0.1.0", "0.1.0-rc..1")
            .replace("stable", "beta"),
        STABLE.replace("</metadata>", "<id>DeifinuDesktop</id></metadata>"),
        STABLE.replace("nuspec.xsd", "wrong.xsd"),
        format!("<!DOCTYPE package [<!ENTITY x 'test'>]>{STABLE}"),
        format!("{STABLE}{}", " ".repeat(1024 * 1024)),
    ] {
        fs::write(current.join("sq.version"), invalid).unwrap();
        let paths = detect(root, &current);
        assert_eq!(paths.data_root, root.join("local/Deifinu.Dev"));
        assert!(!paths.packaged);
        assert_eq!(
            paths.coordination_root,
            Some(root.join("local/DeifinuDesktop"))
        );
        assert!(!paths.data_root.exists());
    }
}

#[test]
fn extended_executable_paths_match_the_known_folder() {
    let a = Path::new(r"\\?\C:\Żółć\DeifinuDesktop");
    let b = Path::new(r"c:/żółć/DeifinuDesktop");
    assert!(windows::same_path(a, b));
    assert!(windows::same_path(
        Path::new(r"\\?\UNC\server\folder\DeifinuDesktop"),
        Path::new(r"\\server\folder\DeifinuDesktop")
    ));
}

#[test]
fn missing_manifest_still_coordinates_every_directory_inside_the_installation() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let installed = root.join("local/DeifinuDesktop");
    for name in ["current", "CURRENT", "update/staging"] {
        let paths = detect(root, &installed.join(name));
        assert_eq!(paths.coordination_root.as_ref(), Some(&installed));
        assert_eq!(paths.settings_root, root.join("local/Deifinu.Dev"));
    }
    let paths = detect(root, &root.join("local/DeifinuDesktop.backup/current"));
    assert!(paths.coordination_root.is_none());
    assert_eq!(paths.legacy_root, Some(root.join("local/Deifinu")));
    assert!(!root.join("local").exists());
}

#[test]
fn portable_marker_precedes_installation_and_probes_leave_no_files() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let current = install(root);
    for base in [&current as &Path, current.parent().unwrap()] {
        fs::write(base.join(".portable"), []).unwrap();
        let paths = detect(root, &current);
        assert_eq!(paths.portable_root.as_deref(), Some(base));
        assert!(paths.packaged);
        assert_eq!(paths.data_root, base.join("data"));
        assert_eq!(paths.settings_root, paths.data_root);
        assert_eq!(paths.coordination_root.as_ref(), Some(&paths.data_root));
        assert!(paths.legacy_root.is_none());
        assert_eq!(fs::read_dir(&paths.data_root).unwrap().count(), 0);
    }
}

#[test]
fn blocked_portable_data_never_falls_back_to_development() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join(".portable"), []).unwrap();
    fs::write(root.join("data"), b"keep").unwrap();
    let error = Paths::for_directory(root, &root.join("local"), &root.join("roaming"))
        .err()
        .unwrap();
    assert!(error.contains("writable folder"));
    assert_eq!(fs::read(root.join("data")).unwrap(), b"keep");
    assert!(!root.join("local").exists());
}

fn seed_legacy(root: &Path) -> (Paths, PathBuf, PathBuf, Vec<u8>) {
    let paths = detect(root, &root.join("dev"));
    let legacy = paths.legacy_root.as_ref().unwrap();
    fs::create_dir_all(legacy.join("WebView2/EBWebView")).unwrap();
    let source = legacy.join(PREFERENCE);
    let destination = paths.settings_root.join(PREFERENCE);
    let bytes = serde_json::to_vec(&root.join("Żółć")).unwrap();
    fs::write(&source, &bytes).unwrap();
    (paths, source, destination, bytes)
}

#[test]
fn migration_rechecks_profile_before_publishing_and_preserves_a_winner() {
    let dir = tempfile::tempdir().unwrap();
    let (paths, source, destination, bytes) = seed_legacy(dir.path());
    paths.migrate_if_idle(|| true).unwrap();
    assert!(!paths.settings_root.exists());
    let mut calls = 0;
    paths
        .migrate_if_idle(|| {
            calls += 1;
            calls > 1
        })
        .unwrap();
    assert_eq!(fs::read_dir(&paths.settings_root).unwrap().count(), 0);
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| paths.migrate_if_idle(|| false).unwrap());
        }
    });
    assert_eq!(fs::read(&destination).unwrap(), bytes);
    assert_eq!(fs::read(&source).unwrap(), bytes);
    assert_eq!(fs::read_dir(&paths.settings_root).unwrap().count(), 1);
    fs::write(&destination, b"preserve").unwrap();
    paths.migrate_if_idle(|| false).unwrap();
    assert_eq!(fs::read(destination).unwrap(), b"preserve");
}

#[test]
fn migration_defers_while_either_profile_lock_has_a_writer() {
    let dir = tempfile::tempdir().unwrap();
    let (paths, source, destination, bytes) = seed_legacy(dir.path());
    for layout in ["WebView2/lockfile", "WebView2/EBWebView/lockfile"] {
        let lock = source.parent().unwrap().join(layout);
        fs::write(&lock, b"keep").unwrap();
        let _writer = fs::OpenOptions::new()
            .write(true)
            .share_mode(FILE_SHARE_READ)
            .open(&lock)
            .unwrap();
        paths.migrate_if_idle(|| false).unwrap();
        assert!(!destination.exists());
    }
    paths.migrate_if_idle(|| false).unwrap();
    assert_eq!(fs::read(destination).unwrap(), bytes);
}

#[test]
fn locked_source_retries_and_preserves_a_utf16_preference_and_an_interrupted_stage() {
    let dir = tempfile::tempdir().unwrap();
    let (paths, source, destination, bytes) = seed_legacy(dir.path());
    let wide: Vec<u8> = std::iter::once(0xfeff)
        .chain(std::str::from_utf8(&bytes).unwrap().encode_utf16())
        .flat_map(u16::to_le_bytes)
        .collect();
    fs::write(&source, &wide).unwrap();
    fs::create_dir_all(&paths.settings_root).unwrap();
    let old_stage = paths
        .settings_root
        .join(".registry-migration-interrupted.tmp");
    fs::write(&old_stage, b"preserve").unwrap();
    let writer = fs::OpenOptions::new()
        .write(true)
        .share_mode(0)
        .open(&source)
        .unwrap();
    assert!(paths.migrate_if_idle(|| false).is_err());
    assert!(!destination.exists());
    drop(writer);
    paths.migrate_if_idle(|| false).unwrap();
    assert_eq!(fs::read(destination).unwrap(), wide);
    assert_eq!(fs::read(old_stage).unwrap(), b"preserve");
}

#[test]
fn migration_refuses_relative_malformed_and_oversized_preferences() {
    let dir = tempfile::tempdir().unwrap();
    let (paths, source, _, bytes) = seed_legacy(dir.path());
    for invalid in [
        br#""relative/path""#.to_vec(),
        b"null".to_vec(),
        b"{".to_vec(),
        [bytes, vec![b' '; 256 * 1024]].concat(),
    ] {
        fs::write(&source, invalid).unwrap();
        paths.migrate_if_idle(|| false).unwrap();
        assert!(!paths.settings_root.exists());
    }
}
