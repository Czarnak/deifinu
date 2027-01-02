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
fn damaged_identification_is_fatal_but_a_damaged_image_library_is_unavailable() -> Result<()> {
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
            if name == IDENTIFICATION {
                assert!(probe(&path).is_err(), "{name} at {index}");
            } else {
                let report = probe(&path)?;
                assert_eq!(
                    report.warning_codes,
                    ["graphic-library-unavailable"],
                    "{name} at {index}"
                );
                assert_eq!((report.images, report.skipped), (0, 0));
            }
        }
        fs::write(&file, source)?;
    }
    let file = path.join(IMAGES);
    let mut image = fs::read(&file)?;
    image[128] = 0;
    fs::write(file, image)?;
    let stats = probe(&path)?;
    assert_eq!((stats.images, stats.skipped), (0, 1));
    assert_eq!(stats.warning_codes, ["invalid-graphic"]);
    Ok(())
}

#[test]
fn a_valid_catalog_from_another_graphic_collection_is_fatal() -> Result<()> {
    let (_dir, path) = sample()?;
    let mut image = fs::read(path.join(IMAGES))?;
    // Both the root directory key and its record must refer to the other collection.
    for offset in [45, 65] {
        image[offset..offset + 4].copy_from_slice(&42_u32.to_le_bytes());
    }
    fs::write(path.join(IMAGES), image)?;
    assert!(probe(&path).is_err());
    assert!(Saved::open(&path).is_err());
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
    fs::File::create(path.join(IDENTIFICATION))?.set_len((32 * MIB + 1) as u64)?;
    assert!(probe(&path).is_err());
    Ok(())
}

#[test]
fn oversized_image_libraries_are_pinned_without_blocking_the_probe() -> Result<()> {
    let (_dir, path) = sample()?;
    let original = Saved::open_compiled(&path)?;
    let unused = "graphics/imageLibrary_unused.rdf";
    fs::File::create(path.join(unused))?.set_len((32 * MIB + 1) as u64)?;
    let pinned = Saved::open_compiled(&path)?;
    assert_ne!(original.stamp.id, pinned.stamp.id);
    assert!(!pinned.files.contains_key(unused));
    assert_eq!(pinned.report().images, 1);
    assert!(pinned.report().warnings.is_empty());

    let localized = path.join("graphics/imageLibrary_2057.rdf");
    fs::rename(path.join(unused), &localized)?;
    let report = probe(&path)?;
    assert_eq!((report.images, report.skipped), (0, 1));
    assert_eq!(report.warning_codes, ["invalid-image-locale"]);

    fs::remove_file(localized)?;
    fs::File::create(path.join(IMAGES))?.set_len((32 * MIB + 1) as u64)?;
    let report = probe(&path)?;
    assert_eq!((report.images, report.skipped), (0, 0));
    assert_eq!(report.warning_codes, ["graphic-library-unavailable"]);
    assert_eq!(report.warnings, [UNREADABLE_GRAPHICS]);
    Ok(())
}

#[test]
fn oversized_expanded_svg_skips_only_that_image() -> Result<()> {
    fn frame(output: &mut Vec<u8>, bytes: &[u8]) {
        let mut length = bytes.len();
        while length >= 128 {
            output.push((length as u8 & 127) | 128);
            length >>= 7;
        }
        output.push(length as u8);
        output.extend_from_slice(bytes);
    }

    let (_dir, path) = sample()?;
    let mut gzip = flate2::write::GzEncoder::new(vec![], flate2::Compression::fast());
    std::io::copy(
        &mut std::io::repeat(b' ').take((32 * MIB + 1) as u64),
        &mut gzip,
    )?;
    // Append a gzip SVG row to the fixture's valid PNG and update the
    // entry count and three containing catalog lengths.
    let mut image = fs::read(path.join(IMAGES))?;
    let mut row = 8u32.to_le_bytes().to_vec();
    row.extend(6u32.to_le_bytes());
    row.extend([0; 8]);
    row.push(0x15);
    frame(&mut row, &gzip.finish()?);
    frame(&mut image, &row);
    image[105..109].copy_from_slice(&2u32.to_le_bytes());
    for (offset, start) in [(25, 53), (57, 85), (89, 105)] {
        let size = (image.len() - start) as u32;
        image[offset..offset + 4].copy_from_slice(&size.to_le_bytes());
    }
    fs::write(path.join(IMAGES), image)?;
    let report = probe(&path)?;
    assert_eq!((report.images, report.skipped), (1, 1));
    assert_eq!(report.warning_codes, ["invalid-graphic"]);
    assert_eq!(report.warning_ids, [Some(8)]);
    assert_eq!(
        report.warnings,
        ["The image exceeds the 33554432-byte limit."]
    );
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
fn offline_confirmation_requires_catalog_overlap_without_inferring_software_from_a_folder()
-> Result<()> {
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
        let pair = saved.pair(&ws, ws.build(&[], &[])?, true);
        if name == "Overview" {
            assert_eq!(pair?.1["identity"], "user-confirmed");
        } else {
            assert_eq!(
                pair.err().unwrap().to_string(),
                "The VCI workspace and selected Saved folder have no matching screen names."
            );
        }
    }
    Ok(())
}

#[test]
fn pairing_uses_the_entire_selected_scope_for_overlap_and_freshness() -> Result<()> {
    let (dir, path) = sample()?;
    let root = dir.path().join("workspace");
    let screens = root.join("Renamed/Screens");
    fs::create_dir_all(&screens)?;
    let screen = |name: &str, seconds| -> Result<()> {
        let file = screens.join(format!("{name}.screen.hmi.yml"));
        fs::write(
            &file,
            format!(
                "#Version: 2.0\nScreens:\n  {name}:\n    ObjectType: HmiScreen\n    Width: 240\n    Height: 120\n"
            ),
        )?;
        fs::File::options()
            .write(true)
            .open(file)?
            .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(seconds))?;
        Ok(())
    };
    screen("Other", 100_000)?;
    screen("Overview", 200_000)?;
    let selected = ["Renamed/Screens/Other.screen.hmi.yml".to_owned()];
    let ws = crate::vci::Workspace::read(&root)?;
    fs::create_dir(path.join("config"))?;
    fs::write(path.join(STAMP), "1970-01-03T07:33:19+00:00")?;
    let saved = Saved::open(&path)?;
    let (bundle, report) = saved.pair(&ws, ws.build(&selected, &[])?, true)?;
    assert_eq!(report["freshness"], "stale");
    assert_eq!(report["diagnostics"], 2);
    assert_eq!(report["truncated"], false);
    assert_eq!(report["lists"]["diagnostics"], 0);
    let graphics: serde_json::Value = serde_json::from_slice(&bundle.files["graphics/index.json"])?;
    assert_eq!(
        graphics["diagnostics"][0]["code"],
        "compiled-identity-user-confirmed"
    );
    assert_eq!(graphics["diagnostics"][1]["code"], "stale-compiled");
    let inventory: serde_json::Value =
        serde_json::from_slice(&bundle.files["reports/inventory.json"])?;
    assert!(
        crate::bundle::array(&inventory["diagnostics"])
            .iter()
            .any(|d| d["code"] == "stale-compiled")
    );
    // Only the unselected screen mtime changes.
    screen("Overview", 199_999)?;
    let output = dir.path().join("stale.deifinu");
    assert!(bundle.publish(&output, true).is_err());
    assert!(!output.exists());
    let (bundle, report) = saved.pair(&ws, ws.build(&selected, &[])?, true)?;
    assert_eq!(report["freshness"], "current");
    assert_eq!(report["diagnostics"], 1);
    screen("New", 300_000)?;
    assert!(bundle.publish(&output, true).is_err());
    assert!(!output.exists());
    assert!(saved.pair(&ws, ws.build(&selected, &[])?, true).is_err());
    Ok(())
}

#[test]
fn other_scopes_cannot_supply_a_missing_overlap() -> Result<()> {
    let (dir, path) = sample()?;
    let root = dir.path().join("workspace");
    let saved = Saved::open(&path)?;
    for (device, name) in [("First", "Other"), ("Second", "Overview")] {
        let folder = root.join(device).join("Screens");
        fs::create_dir_all(&folder)?;
        fs::write(
            folder.join(format!("{name}.screen.hmi.yml")),
            format!(
                "#Version: 2.0\nScreens:\n  {name}:\n    ObjectType: HmiScreen\n    Width: 240\n    Height: 120\n"
            ),
        )?;
    }
    let ws = crate::vci::Workspace::read(&root)?;
    let selected = ["First/Screens/Other.screen.hmi.yml".to_owned()];
    assert_eq!(
        saved
            .pair(&ws, ws.build(&selected, &[])?, false)
            .err()
            .unwrap()
            .to_string(),
        "The VCI workspace and selected Saved folder have no matching screen names."
    );
    assert_eq!(
        saved
            .pair(&ws, ws.build(&[], &[])?, true)
            .err()
            .unwrap()
            .to_string(),
        "Choose screens from one VCI HMI device when including compiled graphics."
    );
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
    let mut broken_neutral = fs::read(path.join(IMAGES))?;
    // A readable catalog with an impossible payload length must not publish
    // partially decoded entries.
    broken_neutral[127] ^= 0x80;
    let mut broken_localized = broken_neutral.clone();
    for offset in [77, 97] {
        broken_localized[offset..offset + 4].copy_from_slice(&2057_u32.to_le_bytes());
    }
    let neutral = path.join(IMAGES);
    for (corrupt, data, keep_index) in [
        (&localized, b"unreadable image library".to_vec(), true),
        (&localized, broken_localized, true),
        (&neutral, broken_neutral, false),
        (&neutral, b"unreadable image library".to_vec(), false),
    ] {
        fs::write(corrupt, data)?;
        let report = probe(&path)?;
        let warning = if keep_index {
            "invalid-image-locale"
        } else {
            "graphic-library-unavailable"
        };
        assert_eq!(
            (report.images, report.skipped),
            (0, usize::from(keep_index))
        );
        assert_eq!((report.text_lists, report.graphic_lists), (1, 0));
        assert!(report.warning_codes.contains(&warning));
        let saved = Saved::open(&path)?;
        assert!(saved.images.is_empty());
        let (bundle, summary) = saved.pair(&text, text.build(&[], &[])?, true)?;
        assert_eq!(summary["skipped"], usize::from(keep_index));
        assert_eq!(bundle.files.contains_key("graphics/index.json"), keep_index);
        let report_path = if keep_index {
            "graphics/index.json"
        } else {
            "reports/inventory.json"
        };
        let diagnostics: Value = serde_json::from_slice(&bundle.files[report_path])?;
        assert!(
            crate::bundle::array(&diagnostics["diagnostics"])
                .iter()
                .any(|issue| issue["code"] == warning)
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
fn whitespace_graphic_name_keeps_its_identity_but_uses_a_generated_filename() -> Result<()> {
    let (_dir, path) = sample_with_lists()?;
    let file = path.join(IDENTIFICATION);
    let mut data = fs::read(&file)?;
    let offset = data.windows(6).position(|w| w == b"Marker").unwrap();
    data[offset..offset + 6].fill(b' ');
    fs::write(file, data)?;
    let saved = Saved::open(&path)?;
    assert_eq!(probe(&path)?.images, 1);
    assert_eq!(saved.images[&7].name.as_deref(), Some("      "));
    let ws = with_graphics()?;
    let (bundle, report) = saved.pair(&ws, ws.build(&[], &[])?, true)?;
    assert_eq!(report["written"], 1);
    let doc = crate::bundle::Document::from_files(bundle.files)?;
    assert_eq!(report["named"], 1);
    assert_eq!(report["unnamed"], 0);
    assert_eq!(doc.graphics["      "], "graphics/graphic-7.png");
    assert!(!doc.graphics.contains_key("graphic-7"));
    Ok(())
}

#[test]
fn absent_graphic_name_uses_the_same_generated_key_in_probe_and_bundle() -> Result<()> {
    let (dir, path) = sample()?;
    let source = Path::new("../tests/fixtures/producer-rdf/graphic-identity");
    fs::copy(source.join("available.rdf"), path.join(IMAGES))?;
    fs::copy(
        source.join("ChromIdentification.rdf"),
        path.join(IDENTIFICATION),
    )?;
    let saved = Saved::open(&path)?;
    assert_eq!(probe(&path)?.images, 3);
    assert!(!saved.identity.names.contains_key(&8));
    assert!(saved.images[&8].name.is_none());
    let workspace = dir.path().join("workspace");
    fs::create_dir_all(workspace.join("Panel/Screens"))?;
    fs::copy(
        "../tests/fixtures/producer-rdf/plain-screen.hmi.yml",
        workspace.join("Panel/Screens/Overview.screen.hmi.yml"),
    )?;
    let ws = crate::vci::Workspace::read(&workspace)?;
    let (bundle, report) = saved.pair(&ws, ws.build(&[], &[])?, true)?;
    assert_eq!(report["named"], 1);
    assert_eq!(report["unnamed"], 2);
    let doc = crate::bundle::Document::from_files(bundle.files)?;
    assert_eq!(doc.graphics["graphic-8"], "graphics/graphic-8.png");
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
