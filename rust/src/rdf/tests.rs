use super::*;
use std::io::Write;

const FIXTURE: &str = "../tests/fixtures/producer-rdf/project/IM/HMI/I/1/Saved";
const IMAGES: &str = "graphics/imageLibrary_127.rdf";

fn sample() -> Result<(tempfile::TempDir, PathBuf)> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?.join("I/42/Saved");
    fs::create_dir_all(root.join("general"))?;
    fs::create_dir_all(root.join("graphics"))?;
    for relative in [IDENTIFICATION, IMAGES, "DownloadTask.xml"] {
        fs::copy(Path::new(FIXTURE).join(relative), root.join(relative))?;
    }
    Ok((dir, root))
}

#[test]
fn reads_synthetic_saved_device_and_excludes_localized_variants() -> Result<()> {
    let (_dir, path) = sample()?;
    let stats = probe(&path)?;
    assert_eq!(stats.device, "I/42");
    assert_eq!((stats.images, stats.skipped), (1, 0));
    assert!(stats.warnings.is_empty());
    let mut image = fs::read(path.join(IMAGES))?;
    let local = path.join("graphics/imageLibrary_1033.rdf");
    fs::write(&local, &image)?;
    assert!(probe(&path).is_err());
    image[77..81].copy_from_slice(&1033u32.to_le_bytes());
    image[97..101].copy_from_slice(&1033u32.to_le_bytes());
    fs::write(&local, &image)?;
    let stats = probe(&path)?;
    assert_eq!((stats.images, stats.skipped), (0, 1));
    assert!(!stats.warnings.is_empty());
    Ok(())
}

#[test]
fn rejects_broken_container_layouts_and_payload_frames() -> Result<()> {
    let (_dir, path) = sample()?;
    for (name, indices) in [
        (IDENTIFICATION, &[0, 4, 21, 25, 37, 49, 65, 94][..]),
        (
            IMAGES,
            &[
                0, 4, 21, 25, 37, 49, 53, 57, 65, 69, 81, 85, 101, 105, 109, 127,
            ][..],
        ),
    ] {
        let file = path.join(name);
        let source = fs::read(&file)?;
        for index in indices {
            let mut changed = source.clone();
            changed[*index] ^= 0x80;
            fs::write(&file, changed)?;
            assert!(probe(&path).is_err(), "{name} at {index}");
        }
        fs::write(&file, source)?;
    }
    let file = path.join(IMAGES);
    let mut image = fs::read(&file)?;
    image[128] = 0;
    fs::write(file, image)?;
    let stats = probe(&path)?;
    assert_eq!((stats.images, stats.skipped), (0, 1));
    Ok(())
}

#[test]
fn rejects_ambiguous_metadata_links_and_oversized_files() -> Result<()> {
    let (_dir, path) = sample()?;
    assert!(probe(path.parent().unwrap()).is_err());
    fs::write(
        path.join("DownloadTask.xml"),
        "<DownloadTask><ProjectInfo/><ProjectInfo/></DownloadTask>",
    )?;
    assert!(probe(&path).is_err());
    fs::remove_file(path.join("DownloadTask.xml"))?;
    #[cfg(unix)]
    {
        let link = path.join("general/main.rdf");
        std::os::unix::fs::symlink(path.join(IDENTIFICATION), &link)?;
        assert!(probe(&path).is_err());
        fs::remove_file(link)?;
    }
    fs::File::create(path.join(IMAGES))?.set_len((32 * MIB + 1) as u64)?;
    assert!(probe(&path).is_err());
    Ok(())
}

#[test]
fn svg_gzip_is_bounded_and_validated_as_xml() -> Result<()> {
    let mut gzip = flate2::write::GzEncoder::new(vec![], flate2::Compression::fast());
    gzip.write_all(b"<svg width='12' height='20'/>")?;
    let bytes = gzip.finish()?;
    let mut remaining = 128;
    assert!(valid_svg(&bytes, &mut remaining)?);
    assert!(remaining < 128);
    assert!(!valid_svg(b"<other/>", &mut remaining)?);
    assert!(!valid_svg(&bytes[..bytes.len() - 1], &mut remaining)?);
    assert!(valid_svg(&bytes, &mut 2).is_err());
    Ok(())
}

#[test]
fn validates_the_optional_main_catalog_against_the_saved_manifest() -> Result<()> {
    let (_dir, path) = sample()?;
    let mut main = fs::read(path.join(IDENTIFICATION))?;
    main.truncate(21);
    // One root at offset 57, with zero external references.
    for value in [
        0x01030024_u32,
        35,
        0,
        0,
        1,
        1,
        0,
        57,
        0,
        0x03000010,
        19,
        1,
        0,
    ] {
        main.extend_from_slice(&value.to_le_bytes());
    }
    main.extend_from_slice(b"\x05Panel");
    main.extend_from_slice(&3u32.to_le_bytes());
    main.extend_from_slice(&[0; 9]);
    fs::write(path.join(MAIN), &main)?;
    fs::create_dir(path.join("config"))?;
    fs::write(path.join(STAMP), "2026-01-02T03:04:05Z\n")?;
    let stats = probe(&path)?;
    assert_eq!(
        stats.compiled_at.as_deref(),
        Some("2026-01-02T03:04:05+00:00")
    );
    main[74] = b'F';
    fs::write(path.join(MAIN), &main)?;
    assert!(probe(&path).is_err());
    main[74] = b'P';
    main[79] = 0;
    fs::write(path.join(MAIN), &main)?;
    assert!(probe(&path).is_err());
    Ok(())
}
