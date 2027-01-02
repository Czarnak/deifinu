use super::super::Status;
use super::*;

fn synthetic_identity(path: &Path) -> Option<String> {
    let name = path.file_stem()?.to_str()?;
    let version = std::fs::read_to_string(path).ok()?;
    Some(format!(
        "{name}, Version={version}, Culture=neutral, PublicKeyToken=29bfe5fdf4ba5d3b"
    ))
}

#[test]
fn one_directory_must_supply_both_matching_assemblies() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let first = temp.path().join("old");
    let second = temp.path().join("partial");
    std::fs::create_dir(&first)?;
    std::fs::create_dir(&second)?;
    std::fs::write(first.join(FILES[0]), API_VERSION)?;
    std::fs::write(first.join(FILES[1]), "21.0.0.0")?;
    std::fs::write(second.join(FILES[1]), API_VERSION)?;
    let inputs = || {
        [
            Ok(Candidate::api(first.clone())),
            Ok(Candidate::api(second.clone())),
        ]
    };
    assert_eq!(
        installation(inputs(), synthetic_identity)?.status,
        Status::Fail
    );
    let incompatible = assemblies(inputs(), synthetic_identity)?;
    assert_eq!(incompatible.status, Status::Fail);
    assert!(incompatible.detail.contains("21.0.0.0"));
    assert!(incompatible.detail.contains(FILES[1]));
    assert!(!incompatible.detail.contains(FILES[0]));

    std::fs::write(second.join(FILES[0]), API_VERSION)?;
    let installed = installation(inputs(), synthetic_identity)?;
    assert_eq!(installed.status, Status::Pass);
    assert!(installed.detail.contains(second.to_str().unwrap()));
    assert_eq!(
        assemblies(inputs(), synthetic_identity)?.status,
        Status::Pass
    );
    Ok(())
}

#[test]
fn a_root_is_an_installation_even_when_the_api_is_incomplete() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().to_owned();
    let candidate = Candidate::root(root.clone());
    std::fs::create_dir_all(&candidate.api)?;
    std::fs::write(candidate.api.join(FILES[0]), API_VERSION)?;
    let inputs = || [Ok(Candidate::root(root.clone()))];
    assert_eq!(
        installation(inputs(), synthetic_identity)?.status,
        Status::Pass
    );
    let api = assemblies(inputs(), synthetic_identity)?;
    assert_eq!(api.status, Status::Fail);
    assert!(
        api.detail
            .contains("Siemens.Engineering.WinCCUnified.dll is missing")
    );
    assert!(!api.detail.contains(FILES[0]));
    Ok(())
}

#[test]
fn a_broken_later_registry_entry_does_not_hide_an_earlier_match() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = Candidate::root(temp.path().to_owned());
    let inputs = [Ok(root), Err(anyhow::anyhow!("registry unavailable"))];
    assert_eq!(
        installation(inputs, synthetic_identity)?.status,
        Status::Pass
    );
    Ok(())
}
