use super::*;
use std::fs;
use std::path::PathBuf;

const PICTURE: &[u8] = &[1; 24];
const LAYOUT: &[u8] = br#"{"screens":[]}"#;

struct Fixture {
    _temp: tempfile::TempDir,
    payload: PathBuf,
    image: PathBuf,
    layout: PathBuf,
}

fn fixture() -> Result<Fixture> {
    let dir = tempfile::tempdir()?;
    let payload = dir.path().join("payload");
    fs::create_dir(&payload)?;
    fs::write(payload.join("screen.png"), PICTURE)?;
    fs::write(payload.join("layout.json"), LAYOUT)?;
    Ok(Fixture {
        payload,
        image: dir.path().join("Réservoir.png"),
        layout: dir.path().join("Réservoir.layout.json"),
        _temp: dir,
    })
}

#[test]
fn publishes_both_files_byte_for_byte_and_releases_the_handles() -> Result<()> {
    let f = fixture()?;
    publish(&f.payload, &f.image, &f.layout)?;
    assert_eq!(fs::read(&f.image)?, PICTURE);
    assert_eq!(fs::read(&f.layout)?, LAYOUT);
    fs::rename(&f.image, f.image.with_extension("moved"))?;
    Ok(())
}

#[test]
fn rejected_initial_disposition_never_reserves_either_output_name() -> Result<()> {
    for rejected in [1, 2] {
        let f = fixture()?;
        let mut arms = 0;
        let error = publish_with(&f.payload, &f.image, &f.layout, io::copy, |file| {
            arms += 1;
            assert!(!f.image.exists());
            assert!(!f.layout.exists());
            if arms == rejected {
                return Err(io::Error::other("injected disposition failure"));
            }
            arm(file)
        })
        .unwrap_err();
        assert_eq!(error.to_string(), "injected disposition failure");
        assert_eq!(arms, rejected);
        assert_eq!(fs::read_dir(f._temp.path())?.count(), 1);
        publish(&f.payload, &f.image, &f.layout)?;
    }
    Ok(())
}

#[test]
fn another_writer_claiming_either_output_during_copy_keeps_its_file() -> Result<()> {
    for layout in [false, true] {
        let f = fixture()?;
        let (claimed, free) = if layout {
            (&f.layout, &f.image)
        } else {
            (&f.image, &f.layout)
        };
        let mut copies = 0;
        let result = publish_with(
            &f.payload,
            &f.image,
            &f.layout,
            |source, target| {
                copies += 1;
                if copies == 2 {
                    fs::write(claimed, b"external")?;
                }
                io::copy(source, target)
            },
            arm,
        );
        assert!(result.is_err());
        assert_eq!(copies, 2);
        assert_eq!(fs::read(claimed)?, b"external");
        assert!(!free.exists());
        assert_eq!(fs::read_dir(f._temp.path())?.count(), 2);
        File::create_new(free)?;
    }
    Ok(())
}

#[test]
fn failure_between_writes_discards_both_exclusive_reservations() -> Result<()> {
    let f = fixture()?;
    let mut copies = 0;
    let error = publish_with(
        &f.payload,
        &f.image,
        &f.layout,
        |source, target| {
            copies += 1;
            if copies == 2 {
                for path in [&f.image, &f.layout] {
                    assert!(File::open(path).is_err());
                    assert!(File::options().write(true).open(path).is_err());
                }
                return Err(io::Error::other("injected after image"));
            }
            io::copy(source, target)
        },
        arm,
    )
    .unwrap_err();
    assert_eq!(copies, 2);
    assert_eq!(error.to_string(), "injected after image");
    assert!(!f.image.exists());
    assert!(!f.layout.exists());
    // Prove the names can be reserved again, not just hidden from enumeration.
    publish(&f.payload, &f.image, &f.layout)
}

#[test]
fn collisions_leave_the_other_name_free_and_never_overwrite_existing_files() -> Result<()> {
    for layout_exists in [false, true] {
        let f = fixture()?;
        let (occupied, free) = if layout_exists {
            (&f.layout, &f.image)
        } else {
            (&f.image, &f.layout)
        };
        fs::write(occupied, b"external")?;
        assert!(
            publish_with(
                &f.payload,
                &f.image,
                &f.layout,
                |_, _| { panic!("must reject existing output names before copying") },
                arm
            )
            .is_err()
        );
        assert_eq!(fs::read(occupied)?, b"external");
        assert!(!free.exists());
        File::create_new(free)?;
    }
    Ok(())
}

#[test]
fn incomplete_or_linked_renderer_outputs_are_never_published() -> Result<()> {
    for (name, bytes) in [("screen.png", &PICTURE[..23]), ("layout.json", &[][..])] {
        let f = fixture()?;
        fs::write(f.payload.join(name), bytes)?;
        let error = publish(&f.payload, &f.image, &f.layout).unwrap_err();
        assert_eq!(
            error.to_string(),
            "The desktop renderer produced incomplete output."
        );
        assert!(!f.image.exists());
        assert!(!f.layout.exists());
    }
    let f = fixture()?;
    fs::hard_link(
        f.payload.join("layout.json"),
        f.payload.with_extension("linked"),
    )?;
    assert!(publish(&f.payload, &f.image, &f.layout).is_err());
    assert!(!f.image.exists());
    assert!(!f.layout.exists());
    Ok(())
}

#[test]
fn rejects_device_names_streams_and_missing_parents_before_opening_outputs() -> Result<()> {
    let f = fixture()?;
    for name in ["NUL.png", "LPT¹.png", "COM1.png", "output:stream.png"] {
        assert!(publish(&f.payload, &f.image.with_file_name(name), &f.layout).is_err());
        assert!(publish(&f.payload, &f.image, &f.layout.with_file_name(name)).is_err());
        assert!(!f.image.exists());
        assert!(!f.layout.exists());
    }
    let missing = f.payload.with_extension("absent");
    assert!(
        publish(
            &f.payload,
            &missing.join("view.png"),
            &missing.join("view.layout.json")
        )
        .is_err()
    );
    assert!(!missing.exists());
    Ok(())
}
