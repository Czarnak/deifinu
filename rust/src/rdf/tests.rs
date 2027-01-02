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
fn compile_timestamp_preserves_the_offset_and_fractional_precision() {
    for (input, expected) in [
        (
            "2024-02-29T03:04:05.12+02:30",
            Some("2024-02-29T03:04:05.120+02:30"),
        ),
        (
            "2026-01-02 03:04:05.12345",
            Some("2026-01-02T03:04:05.123450+00:00"),
        ),
        (
            "2026-01-02T03:04:05.123456789-04:00",
            Some("2026-01-02T03:04:05.123456789-04:00"),
        ),
        ("2016-12-31T23:59:60Z", Some("2016-12-31T23:59:60+00:00")),
        (
            "2024-01-02T03:04:05.1234567890Z",
            Some("2024-01-02T03:04:05.123456789+00:00"),
        ),
        ("2026-1-2 3:04:05", Some("2026-01-02T03:04:05+00:00")),
        ("2026-01-02  03:04:05", Some("2026-01-02T03:04:05+00:00")),
        ("9999-12-31T23:59:59Z", Some("9999-12-31T23:59:59+00:00")),
        (
            "2026-01-02T03:04:05−02:30",
            Some("2026-01-02T03:04:05-02:30"),
        ),
        ("2026-02-29 03:04:05", None),
        ("2026-01-02T03:04:05", None),
        ("2026-01-02T03:04:61Z", None),
        ("2026-01-02T03:04:05+24:00", None),
        ("2026-01-02", None),
        ("2026-01-02T03:04:05Z[Europe/Paris]", None),
    ] {
        assert_eq!(
            crate::timestamps::parse_compile_time(input).as_deref(),
            expected,
            "{input}"
        );
    }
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
    fs::write(path.join(STAMP), "\u{feff}2026-01-02T03:04:05Z\n")?;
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

#[test]
fn offline_pair_requires_a_confirmed_device_and_a_stable_compile() -> Result<()> {
    let (dir, path) = sample()?;
    let saved = Saved::open(&path)?;
    let root = dir.path().canonicalize()?.join("workspace/Panel/Screens");
    fs::create_dir_all(&root)?;
    fs::copy(
        "../tests/fixtures/producer-rdf/plain-screen.hmi.yml",
        root.join("Overview.screen.hmi.yml"),
    )?;
    let ws = crate::vci::Workspace::read(&dir.path().canonicalize()?.join("workspace"))?;
    assert!(saved.pair(&ws, ws.build(&[], &[])?, false).is_err());
    let (bundle, report) = saved.pair(&ws, ws.build(&[], &[])?, true)?;
    assert_eq!(report["identity"], "user-confirmed");
    assert_eq!(report["freshness"], "unverified");
    assert_eq!(report["written"], 1);
    assert!(bundle.files.contains_key("graphics/Marker.png"));
    assert!(bundle.publish(&path.join("bad.deifinu"), true).is_err());
    let output = dir.path().canonicalize()?.join("created.deifinu");
    let source = root.join("Overview.screen.hmi.yml");
    let bytes = fs::read(&source)?;
    fs::write(&source, [bytes.as_slice(), b"\n# Updated"].concat())?;
    assert!(bundle.publish(&output, true).is_err());
    assert!(!output.exists());
    fs::write(source, bytes)?;
    fs::write(path.join("general/textListLibrary.rdf"), "changed")?;
    assert!(bundle.publish(&output, true).is_err());
    assert!(!output.exists());
    assert!(saved.pair(&ws, ws.build(&[], &[])?, true).is_err());
    Ok(())
}

#[test]
fn confirmation_never_overrides_an_explicit_device_or_screen_mismatch() -> Result<()> {
    let saved = Saved::open(Path::new(FIXTURE))?;
    for (device, name) in [("Wrong", "Overview"), ("Panel", "Other")] {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?.join(device).join("Screens");
        fs::create_dir_all(&root)?;
        fs::write(
            root.join(format!("{name}.screen.hmi.yml")),
            format!(
                "#Version: 2.0\nScreens:\n  {name}:\n    ObjectType: HmiScreen\n    Width: 240\n    Height: 120\n"
            ),
        )?;
        let ws = crate::vci::Workspace::read(&dir.path().canonicalize()?)?;
        assert!(saved.pair(&ws, ws.build(&[], &[])?, true).is_err());
    }
    Ok(())
}

fn sample_with_lists() -> Result<(tempfile::TempDir, PathBuf)> {
    let sample = sample()?;
    for relative in [
        "general/textLibrary_2_1033.rdf",
        "general/textListLibrary.rdf",
        "graphics/graphicListLibrary.rdf",
    ] {
        fs::copy(Path::new(FIXTURE).join(relative), sample.1.join(relative))?;
    }
    Ok(sample)
}

fn with_graphics() -> Result<crate::vci::Workspace> {
    crate::vci::Workspace::read(
        &Path::new("../tests/fixtures/producer-rdf/workspace").canonicalize()?,
    )
}

#[test]
fn an_unreadable_image_library_preserves_only_independent_selections() -> Result<()> {
    use serde_json::Value;
    let (dir, path) = sample_with_lists()?;
    let root = dir.path().canonicalize()?.join("workspace");
    fs::create_dir_all(root.join("Panel/Screens"))?;
    fs::copy(
        "../tests/fixtures/producer-rdf/text-only-screen.hmi.yml",
        root.join("Panel/Screens/Overview.screen.hmi.yml"),
    )?;
    let text = crate::vci::Workspace::read(&root)?;
    let graphics = with_graphics()?;
    // A damaged locale makes even a valid neutral image ambiguous.
    let localized = path.join("graphics/imageLibrary_2057.rdf");
    fs::copy(path.join(IMAGES), &localized)?;
    assert!(
        Saved::open(&path).is_err(),
        "locale mismatch must remain fatal"
    );
    for corrupt in [&localized, &path.join(IMAGES)] {
        fs::write(corrupt, "unreadable image library")?;
        assert!(probe(&path).is_err());
        let saved = Saved::open(&path)?;
        assert!(saved.images.is_empty());
        let (bundle, _) = saved.pair(&text, text.build(&[], &[])?, true)?;
        assert!(!bundle.files.contains_key("graphics/index.json"));
        let inventory: Value = serde_json::from_slice(&bundle.files["reports/inventory.json"])?;
        assert!(
            crate::bundle::array(&inventory["diagnostics"])
                .iter()
                .any(|issue| issue["code"] == "graphic-library-unavailable")
        );
        let doc = crate::bundle::Document::from_files(bundle.files)?;
        assert!(doc.lists.contains(&Value::from("Mode"), false));
        let err = saved
            .pair(&graphics, graphics.build(&[], &[])?, true)
            .err()
            .context("Required graphic list was not rejected")?;
        assert!(
            err.downcast_ref::<Incomplete>()
                .unwrap()
                .0
                .iter()
                .any(|issue| issue["code"] == "required-graphic-list")
        );
        fs::remove_file(corrupt)?;
    }
    Ok(())
}

#[test]
fn images_must_fit_the_renderer_after_expansion() -> Result<()> {
    let (_dir, path) = sample()?;
    let file = path.join(IMAGES);
    let mut image = fs::read(&file)?;
    let start = image
        .windows(8)
        .position(|w| w == b"\x89PNG\r\n\x1a\n")
        .unwrap();
    for width in [4096u32, 4097, u32::MAX] {
        let png = &mut image[start..];
        png[16..20].copy_from_slice(&width.to_be_bytes());
        png[20..24].copy_from_slice(&4096u32.to_be_bytes());
        let crc = crc32fast::hash(&png[12..29]);
        png[29..33].copy_from_slice(&crc.to_be_bytes());
        fs::write(&file, &image)?;
        let saved = Saved::open(&path)?;
        let ok = width == 4096;
        assert_eq!(saved.report().images, usize::from(ok));
        assert_eq!(saved.images.contains_key(&7), ok);
    }
    let oversized = format!("<svg>{}</svg>", " ".repeat(4 * MIB));
    let mut gzip = flate2::write::GzEncoder::new(vec![], flate2::Compression::fast());
    gzip.write_all(oversized.as_bytes())?;
    let mut remaining = 8 * MIB;
    assert!(!valid_svg(&gzip.finish()?, &mut remaining)?);
    assert_eq!(remaining, 8 * MIB - oversized.len());
    Ok(())
}

#[test]
fn blank_graphic_name_uses_the_same_generated_key_in_probe_and_bundle() -> Result<()> {
    let (_dir, path) = sample_with_lists()?;
    let file = path.join(IDENTIFICATION);
    let mut data = fs::read(&file)?;
    let offset = data.windows(6).position(|w| w == b"Marker").unwrap();
    data[offset..offset + 6].fill(b' ');
    fs::write(file, data)?;
    let saved = Saved::open(&path)?;
    assert_eq!(probe(&path)?.images, 1);
    assert!(saved.images[&7].name.is_none());
    let ws = with_graphics()?;
    let (bundle, report) = saved.pair(&ws, ws.build(&[], &[])?, true)?;
    assert_eq!(report["written"], 1);
    let doc = crate::bundle::Document::from_files(bundle.files)?;
    assert_eq!(doc.graphics["graphic-7"], "graphics/graphic-7.png");
    Ok(())
}

#[test]
fn faceplate_lookup_uses_the_snapshot_case_rules() -> Result<()> {
    let (_dir, path) = sample()?;
    let folder = path.join("faceplates");
    fs::create_dir(&folder)?;
    for id in [17, 18] {
        fs::copy(
            Path::new(FIXTURE).join(format!("faceplates/faceplate_{id}.rdf")),
            folder.join(format!("FACEPLATE_{id}.RDF")),
        )?;
    }
    let saved = Saved::open(&path)?;
    assert!(saved.files.contains_key("faceplates/FACEPLATE_17.RDF"));
    let (files, warnings) = saved.capture(&["Outer_V_1_0".into()])?;
    assert!(warnings.is_empty(), "{warnings:?}");
    assert!(files.contains_key("Outer/v1.0/Outer.json"));
    assert!(files.contains_key("Inner/v1.1/Inner.json"));
    Ok(())
}

#[test]
fn bounded_projection_accounts_for_json_escapes_before_writing() -> Result<()> {
    let value = serde_json::Value::from("\u{0}\u{1}");
    let expected = serde_json::to_vec(&value)?;
    assert_eq!(json_bytes(&value)?, expected);
    let mut bytes = vec![];
    let cap = expected.len() - 1;
    assert!(serde_json::to_writer(JsonLimit(cap, &mut bytes), &value).is_err());
    assert!(bytes.len() <= cap);
    Ok(())
}
