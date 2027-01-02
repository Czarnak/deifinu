use super::*;
use std::time::SystemTime;

const SAVED: &str = "../tests/fixtures/producer-rdf/project/IM/HMI/I/1/Saved";

fn project() -> Result<(tempfile::TempDir, PathBuf, PathBuf)> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let saved = root.join("IM/HMI/I/1/Saved");
    fs::create_dir_all(saved.join("general"))?;
    fs::copy(
        Path::new(SAVED).join(IDENTIFICATION),
        saved.join(IDENTIFICATION),
    )?;
    let engineering = root.join("Synthetic.ap21_1");
    fs::write(&engineering, b"example")?;
    Ok((temp, engineering, saved))
}

#[test]
fn saved_identity_matches_the_managed_binary_writer_and_probe_counts_lists() -> Result<()> {
    let saved = Saved::open_compiled(Path::new(SAVED))?;
    assert_eq!(
        saved.snapshot().id,
        "fbaf1abe0c2afd84456d4cfeb7a213fe263e44d940667278d85bd65c0af73353"
    );
    let report = probe(Path::new(SAVED))?;
    assert_eq!((report.text_lists, report.graphic_lists), (1, 1));
    assert!(report.warnings.is_empty(), "{:?}", report.warnings);
    Ok(())
}

#[test]
fn content_id_uses_utf16_order_and_multibyte_lengths_for_long_names() {
    // Ordinal UTF-16 sorts the surrogate pair before U+E000. Each name is
    // over 127 UTF-8 bytes, requiring two bytes in BinaryWriter's prefix.
    let stamp = FileStamp {
        length: 1,
        modified: SystemTime::UNIX_EPOCH,
        digest: [0xab; 32],
    };
    let inputs = Inputs {
        project: None,
        saved: ['\u{e000}', '\u{10000}']
            .into_iter()
            .map(|ch| {
                (
                    format!("screens/screen_{ch}{}.rdf", "x".repeat(115)),
                    stamp.clone(),
                )
            })
            .collect(),
    };
    assert_eq!(
        inputs.saved_content_id(),
        "600dab4cb57b9a3bdde62e2f3420f123d92b1ac0850087d64a17746d9e3f1760"
    );
}

#[test]
fn content_id_excludes_project_and_modified_times_but_rechecks_both() -> Result<()> {
    let (_temp, project, saved) = project()?;
    let before = Saved::open(&saved)?;
    fs::write(&project, b"changed")?;
    assert!(before.snapshot().verify(Instant::now(), true).is_err());
    let after = Saved::open(&saved)?;
    assert_eq!(before.snapshot().id, after.snapshot().id);
    fs::File::options()
        .write(true)
        .open(saved.join(IDENTIFICATION))?
        .set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(946_684_800))?;
    assert!(after.snapshot().verify(Instant::now(), true).is_err());
    assert_eq!(after.snapshot().id, Saved::open(&saved)?.snapshot().id);
    Ok(())
}

#[test]
fn saved_screen_addition_change_and_removal_invalidate_the_selection() -> Result<()> {
    let (_temp, _, saved) = project()?;
    let before = Saved::open(&saved)?;
    fs::create_dir(saved.join("screens"))?;
    let screen = saved.join("screens/screen_1.rdf");
    fs::write(&screen, b"one")?;
    assert!(before.snapshot().verify(Instant::now(), true).is_err());
    let with_screen = Saved::open(&saved)?;
    assert_ne!(before.snapshot().id, with_screen.snapshot().id);
    fs::write(&screen, b"two")?;
    assert!(with_screen.snapshot().verify(Instant::now(), true).is_err());
    let updated = Saved::open(&saved)?;
    assert_ne!(with_screen.snapshot().id, updated.snapshot().id);
    fs::remove_file(screen)?;
    assert!(updated.snapshot().verify(Instant::now(), true).is_err());
    Ok(())
}

#[test]
fn list_file_case_does_not_change_the_saved_content_id() -> Result<()> {
    let (_temp, _, saved) = project()?;
    fs::create_dir(saved.join("graphics"))?;
    let names = [
        "general/textListLibrary.rdf",
        "graphics/graphicListLibrary.rdf",
    ];
    for name in names {
        fs::copy(Path::new(SAVED).join(name), saved.join(name))?;
    }
    let before = Saved::open_compiled(&saved)?;
    for name in names {
        let (folder, file) = name.split_once('/').unwrap();
        let renamed = saved.join(folder).join(file.to_ascii_uppercase());
        fs::rename(saved.join(name), renamed)?;
    }
    assert_eq!(
        before.snapshot().id,
        Saved::open_compiled(&saved)?.snapshot().id
    );
    Ok(())
}

#[test]
fn joining_screen_names_only_charges_identification_and_decoded_image_libraries() -> Result<()> {
    let (_temp, _, saved) = project()?;
    fs::create_dir(saved.join("graphics"))?;
    let neutral = "graphics/imageLibrary_127.rdf";
    fs::copy(Path::new(SAVED).join(neutral), saved.join(neutral))?;
    fs::write(saved.join("graphics/imageLibrary_1033.rdf"), b"broken")?;
    fs::write(saved.join("graphics/imageLibrary_unused.rdf"), b"unused")?;
    fs::write(saved.join("graphics/imageLibrary_0127.rdf"), b"ignored")?;
    let text = "general/textListLibrary.rdf";
    fs::copy(Path::new(SAVED).join(text), saved.join(text))?;
    let source = Saved::open_compiled(&saved)?;
    let mut reader = source.snapshot().screens(Instant::now());
    let expected = 128 * MIB as u64
        - saved.join(IDENTIFICATION).metadata()?.len()
        - saved.join(neutral).metadata()?.len()
        - 6;
    assert_eq!(reader.remaining, expected);
    reader.reserve_lists()?;
    assert_eq!(
        reader.remaining,
        expected - saved.join(text).metadata()?.len()
    );
    Ok(())
}

#[test]
fn unreferenced_text_pages_are_pinned_without_depleting_the_list_budget() -> Result<()> {
    let (_temp, _, saved) = project()?;
    let text = "general/textListLibrary.rdf";
    let selected = "general/textLibrary_2_1033.rdf";
    let unused = "general/textLibrary_3_1033.rdf";
    let invalid = "general/textLibrary_2_unused.rdf";
    let wrong_case = "general/TEXTLIBRARY_2_1031.rdf";
    for name in [selected, unused, invalid, wrong_case] {
        fs::copy(Path::new(SAVED).join(selected), saved.join(name))?;
    }
    let identification = saved.join(IDENTIFICATION).metadata()?.len();
    let no_lists = read_with_budget(&saved, ReadMode::Bundle, Instant::now(), identification)?;
    assert!(!no_lists.files.contains_key(selected));
    let budget = identification
        + fs::copy(Path::new(SAVED).join(text), saved.join(text))?
        + saved.join(selected).metadata()?.len();
    let source = read_with_budget(&saved, ReadMode::Bundle, Instant::now(), budget)?;
    assert!(source.files.contains_key(selected));
    for name in [unused, invalid, wrong_case] {
        assert!(!source.files.contains_key(name));
    }
    let mut reader = source.snapshot().screens(Instant::now());
    reader.reserve_lists()?;
    assert_eq!(reader.remaining, 0);
    assert!(read_with_budget(&saved, ReadMode::Bundle, Instant::now(), budget - 1).is_err());
    assert!(Saved::open(&saved)?.files.contains_key(unused));
    fs::write(saved.join(unused), b"changed")?;
    assert!(source.snapshot().verify(Instant::now(), false).is_err());

    // Alternate decimal spellings invalidate the collection without a
    // second page read. The first page in ordinal order consumes the budget.
    let duplicate = "general/textLibrary_02_1033.rdf";
    fs::copy(saved.join(selected), saved.join(duplicate))?;
    let duplicate = read_with_budget(&saved, ReadMode::Bundle, Instant::now(), budget)?;
    let pages = lists::texts(&duplicate.files, Instant::now())?;
    assert!(pages.get(2, 42).is_none());
    Ok(())
}

#[test]
fn unused_locales_stay_pinned_without_reserving_bytes_for_unavailable_graphics() -> Result<()> {
    let (_temp, _, saved) = project()?;
    fs::create_dir(saved.join("graphics"))?;
    let text = "general/textListLibrary.rdf";
    fs::copy(Path::new(SAVED).join(text), saved.join(text))?;
    for locale in 1033..1037 {
        fs::write(
            saved.join(format!("graphics/imageLibrary_{locale}.rdf")),
            [0; 256],
        )?;
    }
    let available =
        saved.join(IDENTIFICATION).metadata()?.len() + saved.join(text).metadata()?.len();
    for malformed in [false, true] {
        if malformed {
            fs::write(saved.join("graphics/imageLibrary_127.rdf"), b"broken")?;
        }
        let source = read_with_budget(&saved, ReadMode::Bundle, Instant::now(), available + 6)?;
        assert_eq!(
            source.report().warning_codes,
            ["graphic-library-unavailable"]
        );
        assert!(source.files.contains_key(text));
        let locale = saved.join("graphics/imageLibrary_1033.rdf");
        fs::write(locale, [u8::from(!malformed); 256])?;
        assert!(source.snapshot().verify(Instant::now(), false).is_err());
    }
    Ok(())
}

#[test]
fn unrelated_faceplates_are_pinned_without_charge_to_the_decode_budget() -> Result<()> {
    let (_temp, _, saved) = project()?;
    let original = Saved::open_compiled(&saved)?;
    fs::create_dir(saved.join("faceplates"))?;
    let file = saved.join("faceplates/faceplate_33.rdf");
    fs::File::create(&file)?.set_len((32 * MIB + 1) as u64)?;
    let current = Saved::open_compiled(&saved)?;
    assert_ne!(original.snapshot().id, current.snapshot().id);
    assert!(!current.files.contains_key("faceplates/faceplate_33.rdf"));
    probe(&saved)?;
    // Explicit faceplate capture still enforces the per-file decode limit.
    assert!(Saved::open(&saved).is_err());
    fs::write(file, "changed")?;
    assert!(current.snapshot().verify(Instant::now(), false).is_err());
    Ok(())
}

#[test]
fn review_only_decodes_the_selected_type_and_its_children_but_pins_every_file() -> Result<()> {
    let (_temp, _, saved) = project()?;
    let plates = saved.join("faceplates");
    fs::create_dir(&plates)?;
    for id in [17, 18] {
        fs::copy(
            Path::new(SAVED).join(format!("faceplates/faceplate_{id}.rdf")),
            plates.join(format!("FACEPLATE_{id}.RDF")),
        )?;
    }
    let oversized = plates.join("faceplate_19.rdf");
    fs::File::create(&oversized)?.set_len((32 * MIB + 1) as u64)?;
    let source = Saved::open_for_review(&saved)?;
    assert!(
        source
            .files
            .keys()
            .all(|key| !key.starts_with("faceplates/"))
    );
    let captured = source.capture_with_evidence(&["Outer_V_1_0".into()])?;
    assert!(
        captured.diagnostics.is_empty(),
        "{:?}",
        captured.diagnostics
    );
    assert_eq!(
        captured.definitions,
        ["Outer/v1.0/Outer.json", "Inner/v1.1/Inner.json"]
    );
    assert_eq!(captured.evidence.len(), 2);
    let (files, diagnostics) = source.capture(&["Outer_V_2_0".into()])?;
    assert!(files.is_empty());
    assert_eq!(diagnostics.len(), 1);
    assert_eq!(diagnostics[0]["code"], "rdf-faceplate-invalid");
    assert_eq!(diagnostics[0]["path"], "faceplate_19.rdf");
    assert_eq!(
        diagnostics[0]["message"],
        "RDF input exceeds the 32 MiB file limit."
    );
    fs::write(&oversized, b"broken")?;
    assert!(source.capture(&["Outer_V_1_0".into()]).is_err());
    let changed = Saved::open_for_review(&saved)?;
    assert_ne!(source.snapshot().id, changed.snapshot().id);
    assert!(changed.capture(&["Outer_V_1_0".into()])?.1.is_empty());
    let (files, diagnostics) = changed.capture(&[])?;
    assert_eq!(files.len(), 2);
    assert_eq!(diagnostics[0]["path"], "faceplate_19.rdf");
    Ok(())
}

#[test]
fn review_charges_list_pages_twice_and_other_unique_pages_once() -> Result<()> {
    let (_temp, _, saved) = project()?;
    fs::create_dir(saved.join("faceplates"))?;
    let table = "general/textListLibrary.rdf";
    let listed = "general/textLibrary_2_1033.rdf";
    let other = "general/textLibrary_3_1033.rdf";
    let plate = "faceplates/faceplate_18.rdf";
    let budget = saved.join(IDENTIFICATION).metadata()?.len()
        + fs::copy(Path::new(SAVED).join(table), saved.join(table))?
        + 2 * fs::copy(Path::new(SAVED).join(listed), saved.join(listed))?
        + fs::copy(Path::new(SAVED).join(listed), saved.join(other))?
        + fs::copy(Path::new(SAVED).join(plate), saved.join(plate))?;
    let selected = ["Inner_V_1_1".into()];
    let source = read_with_budget(&saved, ReadMode::Review, Instant::now(), budget)?;
    assert!(source.files.contains_key(other));
    assert!(source.capture(&selected)?.1.is_empty());
    let short = read_with_budget(&saved, ReadMode::Review, Instant::now(), budget - 1)?;
    let (_, diagnostics) = short.capture(&selected)?;
    assert_eq!(diagnostics.len(), 1);
    assert_eq!(diagnostics[0]["message"], READ_LIMIT);

    // Both passes use only the ordinal-first spelling of a numeric page ID.
    let first = "general/textLibrary_02_1033.rdf";
    let invalid = "general/textLibrary_2_unused.rdf";
    let wrong_case = "general/TEXTLIBRARY_2_1031.rdf";
    for name in [first, invalid, wrong_case] {
        fs::copy(saved.join(listed), saved.join(name))?;
    }
    let source = read_with_budget(&saved, ReadMode::Review, Instant::now(), budget)?;
    assert!(source.capture(&selected)?.1.is_empty());
    assert!(!source.files[first].is_empty());
    assert!(source.files[listed].is_empty());
    assert!(!source.files.contains_key(invalid));
    assert!(!source.files.contains_key(wrong_case));
    assert!(
        lists::texts(&source.files, Instant::now())?
            .get(2, 42)
            .is_none()
    );
    fs::write(saved.join(invalid), b"changed")?;
    assert!(source.snapshot().verify(Instant::now(), true).is_err());
    Ok(())
}

#[test]
fn review_charges_the_shared_budget_once_per_reachable_id() -> Result<()> {
    let (_temp, _, saved) = project()?;
    fs::create_dir(saved.join("faceplates"))?;
    let mut budget = saved.join(IDENTIFICATION).metadata()?.len();
    for id in [17, 18, 19] {
        let file = format!("faceplates/faceplate_{id}.rdf");
        budget += fs::copy(Path::new(SAVED).join(&file), saved.join(&file))?;
    }
    let source = read_with_budget(&saved, ReadMode::Review, Instant::now(), budget)?;
    assert!(source.capture(&[])?.1.is_empty());
    let source = read_with_budget(&saved, ReadMode::Review, Instant::now(), budget - 1)?;
    let (_, diagnostics) = source.capture(&[])?;
    assert_eq!(diagnostics.len(), 1);
    assert_eq!(diagnostics[0]["path"], "faceplate_19.rdf");
    assert_eq!(diagnostics[0]["message"], READ_LIMIT);
    Ok(())
}

#[test]
fn saved_screen_reads_check_the_pinned_input_and_share_the_decode_budget() -> Result<()> {
    let (_temp, _, saved) = project()?;
    fs::create_dir(saved.join("screens"))?;
    let file = saved.join("screens/screen_123.rdf");
    fs::write(&file, b"record")?;
    fs::write(saved.join("screens/screen_124.rdf"), b"next")?;
    let source = Saved::open_compiled(&saved)?;
    let mut reader = source.snapshot().screens(Instant::now());
    assert_eq!(reader.screen_bytes(123)?.as_deref(), Some(&b"record"[..]));
    assert_eq!(reader.screen_bytes(1)?, None);
    reader.remaining = 5;
    assert_eq!(reader.screen_bytes(123)?, None);
    assert_eq!(reader.screen_bytes(124)?, None);
    fs::write(file, b"update")?;
    // A changed screen would fail pin verification if we read it. Reject a
    // combined overrun before allocating or touching that screen instead.
    let mut reader = source.snapshot().screens(Instant::now());
    reader.remaining = 8;
    reader.list_bytes = 3;
    assert_eq!(
        reader.screen_bytes(123).unwrap_err().to_string(),
        "RDF input exceeds the 128 MiB cumulative read limit."
    );
    let mut reader = source.snapshot().screens(Instant::now());
    assert!(reader.screen_bytes(123).is_err());
    Ok(())
}

#[test]
fn timestamp_reader_assumes_utc_and_honors_utf16_bom() -> Result<()> {
    let (_temp, _, saved) = project()?;
    fs::create_dir(saved.join("config"))?;
    let timestamp = saved.join(STAMP);
    let plain = "2026-01-02T03:04:05";
    let zoned = format!("{plain}Z");
    let mut little = vec![0xff, 0xfe];
    little.extend(zoned.encode_utf16().flat_map(u16::to_le_bytes));
    let mut big = vec![0xfe, 0xff];
    big.extend(zoned.encode_utf16().flat_map(u16::to_be_bytes));
    for data in [plain.as_bytes().to_vec(), little, big] {
        fs::write(&timestamp, data)?;
        assert_eq!(
            probe(&saved)?.compiled_at_display().as_deref(),
            Some("2026-01-02T03:04:05.0000000+00:00")
        );
    }
    Ok(())
}

#[test]
fn project_selection_requires_the_explicit_saved_folder_offline() -> Result<()> {
    let (_temp, project, saved) = project()?;
    for path in [&project as &Path, project.parent().unwrap()] {
        let error = Saved::open_compiled(path).err().unwrap();
        assert_eq!(
            error.to_string(),
            "Compiled HMI identity is unverified. Choose its Saved folder directly."
        );
    }
    let second = saved.parent().unwrap().parent().unwrap().join("2/Saved");
    fs::create_dir_all(second.join("general"))?;
    fs::copy(saved.join(IDENTIFICATION), second.join(IDENTIFICATION))?;
    let error = Saved::open_compiled(&project).err().unwrap();
    assert_eq!(
        error.to_string(),
        "The compiled HMI device is ambiguous. Choose its Saved folder directly."
    );
    Ok(())
}

#[test]
fn unsaved_context_is_reported_but_does_not_replace_the_saved_timestamp() -> Result<()> {
    let (_temp, _, saved) = project()?;
    fs::create_dir(saved.join("config"))?;
    fs::write(saved.join(STAMP), "2026-02-01T10:11:12.123+02:30")?;
    let context = saved.parent().unwrap().join("Context");
    fs::create_dir_all(context.join("config"))?;
    fs::write(context.join("config/config.levelDelta"), "ignored")?;
    fs::copy(saved.join(STAMP), context.join(STAMP))?;
    assert!(!probe(&saved)?.warning_codes.contains(&"unsaved-compile"));
    fs::write(context.join(STAMP), "2026-02-02T10:11:12.123+02:30")?;
    let report = probe(&saved)?;
    assert!(report.warning_codes.contains(&"unsaved-compile"));
    assert_eq!(report.warning_codes.len(), report.warnings.len());
    assert_eq!(
        report.compiled_at_display().as_deref(),
        Some("2026-02-01T10:11:12.1230000+02:30")
    );
    Ok(())
}
