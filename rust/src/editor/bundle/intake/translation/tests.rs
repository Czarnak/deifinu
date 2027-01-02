use super::*;

const HEADER: &str = "#Version: 2.0
Screens:
  Pump:
    Layers:
      'Léft 🟢':
        Items:
          Main:";

fn check(before: &str, after: &str) -> Result<()> {
    validate("Pump.screen.hmi.yml", "Pump", before, after)
}

#[test]
fn replaces_only_numeric_tokens_and_preserves_surrounding_bytes() -> Result<()> {
    let before = format!(
        "{HEADER}
            ObjectType: HmiButton
            Left: '9e2'  # keep
            Top: -3.2
            Width: 40
"
    );
    let after = before.replace("'9e2'", "\"300\"").replace("-3.2", "'-2'");
    check(&before, &after)?;
    for modified in [
        before.clone(),
        after.replace("# keep", "# moved"),
        after.replace("Width: 40", "Width: 41"),
        after.replace("Pump:", "Mains:"),
        after.replace("  # keep", " # keep"),
        after.replace("-2", "-3.2"),
        after.replace("\"300\"", "900"),
        after.replace("300", "+300"),
        after.replace("300", "0300"),
        after.replace("300", "300.0"),
        after.replace("300", "2147483648"),
        after.replace("#Version: 2.0", "#Version: 2.0\n#DirectExport"),
    ] {
        assert!(check(&before, &modified).is_err(), "{modified}");
    }
    Ok(())
}

#[test]
fn permits_flow_prefixes_and_whole_block_lines_at_eof() -> Result<()> {
    let flow = format!("{HEADER} {{ ObjectType: HmiButton, Width: 12 }} # x\n");
    let updated = flow.replace("ObjectType:", "Left: -30, Top: 100, ObjectType:");
    check(&flow, &updated)?;
    for modified in [
        updated.replace("Top: 100, ", "Top: 100,"),
        updated.replace("Top: 100", "Top: 0"),
        updated.replace("Top: 100", "Top:  100"),
        updated.replace("Width: 12", "Width: 19"),
    ] {
        assert!(check(&flow, &modified).is_err(), "{modified}");
    }
    for nl in ["\n", "\r\n"] {
        let block = format!("{HEADER}\n            ObjectType: HmiButton # note").replace('\n', nl);
        let updated = format!("{block}{nl}            Top: 12{nl}            Left: 99{nl}");
        check(&block, &updated)?;
        assert!(check(&block, updated.trim_end()).is_err());
        assert!(check(&block, &updated.replace("Top: 12", "Top: 12 # extra")).is_err());
        assert!(check(&block, &updated.replace("# note", "# changed")).is_err());
    }
    Ok(())
}

#[test]
fn respects_centered_shapes_and_ignores_nested_items() -> Result<()> {
    for kind in [
        "HmiCircle",
        "HmiEllipse",
        "HmiCircularArc",
        "HmiEllipticalArc",
        "HmiCircleSegment",
        "HmiEllipseSegment",
    ] {
        let before =
            format!("{HEADER} {{ ObjectType: {kind}, CenterX: 100, CenterY: 200, Left: 12 }}");
        check(&before, &before.replace("100", "90").replace("200", "0"))?;
        assert!(check(&before, &before.replace("Left: 12", "Left: 7")).is_err());
    }
    let rect = format!("{HEADER} {{ ObjectType: HmiEllipse, Left: 30, Width: 50 }}");
    check(&rect, &rect.replace("30", "12"))?;
    assert!(check(&rect, &rect.replace("Left: ", "CenterY: 30, Left: ")).is_err());
    let unpositioned = format!("{HEADER} {{ ObjectType: HmiCircle, Width: 50 }}");
    check(
        &unpositioned,
        &unpositioned.replace("Width:", "Top: 10, Width:"),
    )?;
    assert!(
        check(
            &unpositioned,
            &unpositioned.replace("Width:", "CenterX: 10, Width:")
        )
        .is_err()
    );
    let radial = format!("{HEADER} {{ ObjectType: HmiCircle, Radius: 50 }}");
    check(&radial, &radial.replace("Radius:", "CenterX: 10, Radius:"))?;
    assert!(check(&radial, &radial.replace("Radius:", "Top: 10, Radius:")).is_err());
    let group = format!(
        "{HEADER}
            ObjectType: HmiGroup
            Left: 50
            Items:
              Child: {{ Left: 10 }}
"
    );
    let shifted = group.replace("50", "30");
    check(&group, &shifted)?;
    assert!(check(&group, &shifted.replace("10", "20")).is_err());
    Ok(())
}
