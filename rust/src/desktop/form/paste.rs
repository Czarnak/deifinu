//! Excel's tab-separated clipboard syntax. Values and comments are data,
//! including escaped quotes and newlines. Never interpret formulas.
use super::*;
use anyhow::ensure;
use std::collections::BTreeSet;

const COLUMNS: [&str; 4] = ["name", "dataType", "initialValue", "comment"];

fn column(cell: &str) -> Option<&'static str> {
    match cell
        .trim()
        .to_ascii_lowercase()
        .replace([' ', '_', '-'], "")
        .as_str()
    {
        "name" | "tagname" => Some("name"),
        "type" | "datatype" => Some("dataType"),
        "startvalue" | "initialvalue" => Some("initialValue"),
        "comment" => Some("comment"),
        _ => None,
    }
}

fn parse(source: &str) -> Result<Vec<Value>> {
    ensure!(
        source.len() <= 4 * 1024 * 1024,
        "The Excel paste exceeds 4 MiB."
    );
    let mut chars = source.trim_start_matches('\u{feff}').chars().peekable();
    let mut columns = COLUMNS.to_vec();
    let mut first = true;
    let mut result = Vec::new();
    let mut names = BTreeSet::new();
    while chars.peek().is_some() {
        let mut row = Vec::new();
        loop {
            ensure!(
                row.len() < columns.len(),
                "Tag row {} has too many columns.",
                result.len() + 1
            );
            let mut field = String::new();
            if chars.next_if_eq(&'"').is_some() {
                loop {
                    match chars
                        .next()
                        .context("An Excel cell has an unclosed quote.")?
                    {
                        '"' if chars.next_if_eq(&'"').is_none() => break,
                        c => field.push(c),
                    }
                }
                ensure!(
                    matches!(chars.peek(), Some('\t' | '\n' | '\r') | None),
                    "An Excel cell has text after its closing quote."
                );
            } else {
                while let Some(c) = chars.next_if(|c| !matches!(c, '\t' | '\n' | '\r')) {
                    field.push(c);
                }
            }
            row.push(field);
            match chars.next() {
                Some('\t') => continue,
                Some('\r') => {
                    chars.next_if_eq(&'\n');
                }
                _ => {}
            }
            break;
        }
        if row.iter().all(|cell| cell.trim().is_empty()) {
            continue;
        }
        if first {
            first = false;
            let fields = row.iter().map(|s| column(s)).collect::<Vec<_>>();
            if fields.contains(&Some("name"))
                && (fields.len() == 1 || fields.iter().flatten().count() > 1)
            {
                let unique = fields.iter().flatten().collect::<BTreeSet<_>>();
                ensure!(
                    unique.len() == fields.len(),
                    "Use distinct Name, DataType, InitialValue and Comment columns."
                );
                columns = fields.into_iter().flatten().collect();
                continue;
            }
        }
        let mut tag = json!({});
        for (key, cell) in columns.iter().copied().zip(&row) {
            let value = if matches!(key, "name" | "dataType") {
                cell.trim()
            } else {
                cell.as_str()
            };
            if !value.is_empty() {
                tag[key] = json!(value);
            }
        }
        let name = tag["name"]
            .as_str()
            .with_context(|| format!("Tag row {} has no name.", result.len() + 1))?;
        ensure!(
            names.insert(name.to_lowercase()),
            "Duplicate tag name {name}."
        );
        result.push(tag);
    }
    ensure!(!result.is_empty(), "Paste at least one internal tag row.");
    Ok(result)
}

#[derive(Default)]
pub(super) struct Paste {
    source: String,
    error: Option<String>,
    reviewed: bool,
}

fn preview(ui: &mut egui::Ui, rows: &[Value], tags: &[Value]) {
    let known = tags
        .iter()
        .map(|t| (text(&t["name"]).to_lowercase(), t))
        .collect::<BTreeMap<_, _>>();
    let updates = rows
        .iter()
        .filter(|row| known.contains_key(&text(&row["name"]).to_lowercase()))
        .count();
    ui.strong(format!("{} new · {updates} existing", rows.len() - updates));
    ui.small(
        "A dash means the existing value will be kept. Check changes validates every row together.",
    );
    ui.horizontal(|ui| {
        for (label, width) in [
            ("Action", 55.),
            ("Name", 135.),
            ("Data type", 75.),
            ("Initial value", 112.),
            ("Comment", 132.),
        ] {
            ui.add_sized([width, 20.], egui::Label::new(Text::new(label).strong()));
        }
    });
    egui::ScrollArea::vertical()
        .id_salt("tag changes")
        .max_height(220.)
        .show_rows(ui, 22., rows.len(), |ui, range| {
            for row in &rows[range] {
                let change = match known.get(&text(&row["name"]).to_lowercase()) {
                    Some(t) if t["readOnly"] == true => "Locked",
                    Some(_) => "Update",
                    None => "Add",
                };
                ui.horizontal(|ui| {
                    ui.add_sized([55., 20.], egui::Label::new(change));
                    for (field, width) in COLUMNS.iter().zip([135., 75., 112., 132.]) {
                        let content = row[*field].as_str().unwrap_or("—");
                        ui.add_sized(
                            [width, 20.],
                            egui::Label::new(content.replace(['\r', '\n'], " ")).truncate(),
                        )
                        .on_hover_text(content);
                    }
                });
            }
        });
}

pub(super) fn fields(ui: &mut egui::Ui, table: &mut TagTable, op: &mut Value) -> bool {
    if table.paste.is_none() && ui.button("Paste from Excel…").clicked() {
        table.paste = Some(Paste::default());
    }
    let Some(state) = &mut table.paste else {
        if op["op"] == "upsertInternalTags" && array(&op["rows"]).len() > 1 {
            preview(ui, array(&op["rows"]), &table.tags);
            return true;
        }
        return false;
    };
    if state.reviewed && op["op"] == "upsertInternalTags" {
        preview(ui, array(&op["rows"]), &table.tags);
        if ui.button("Edit pasted text").clicked() {
            state.reviewed = false;
            table.conflict = true;
        }
    } else {
        table.conflict = true;
        ui.label("Use tab-separated Name, DataType, InitialValue and Comment columns. A header is optional. Leave cells blank to preserve existing values.");
        let changed = ui
            .add(
                egui::TextEdit::multiline(&mut state.source)
                    .desired_rows(6)
                    .desired_width(f32::INFINITY)
                    .hint_text("Name    DataType    InitialValue    Comment"),
            )
            .changed();
        if changed {
            state.error = None;
        }
        if ui.button("Review rows").clicked() {
            match parse(&state.source) {
                Ok(rows) => {
                    *op = json!({"op":"upsertInternalTags","path":table.path,"rows":rows});
                    state.reviewed = true;
                    table.conflict = false;
                }
                Err(e) => state.error = Some(e.to_string()),
            }
        }
        if let Some(message) = &state.error {
            ui.colored_label(ui.visuals().warn_fg_color, message);
        }
    }
    if ui.button("Back to one tag").clicked() {
        table.paste = None;
        table.selected = None;
        *op = tag_op(&table.path, None, "upsertInternalTags");
        table.conflict = false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use deifinu::{batch, editor};

    #[test]
    fn spreadsheet_cells_keep_quotes_newlines_and_numerical_spelling() {
        let data = "\u{feff}Tag Name\tComment\tType\tStart_value\r\n  Label \t\" A\"\"B\r\nC \"\t String \t=1+1\r\nRun\t\tBool\t";
        assert_eq!(
            parse(data).unwrap(),
            [
                json!({"name":"Label","comment":" A\"B\r\nC ","dataType":"String","initialValue":"=1+1"}),
                json!({"name":"Run","dataType":"Bool"}),
            ]
        );
        assert_eq!(
            parse("Level\tInt\t16#0012\t test ").unwrap(),
            [json!({"name":"Level","dataType":"Int","initialValue":"16#0012","comment":" test "})]
        );
        for bad in [
            "",
            "Name\n",
            "Name\tName\nx\ty",
            "Name\tUnknown\tType\nx\ty\tBool",
            "x\tBool\nX",
            "A\tB\tC\tD\tE",
            "a\t\"b",
            "a\t\"b\"extra",
            "\tBool",
        ] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn checked_paste_updates_comments_and_keeps_unedited_cells() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?.join("Paste.deifinu");
        editor::create(&root, None)?;
        let p = Project::open(&root)?;
        let table = new_table(None);
        let path = text(&table["path"]);
        let p = p.save(batch::apply(&p, &json!({"operations":[table]}))?.changes)?;
        let paste = |p: &Project, source: &str| -> Result<batch::Plan> {
            batch::apply(
                p,
                &json!({"operations":[{"op":"upsertInternalTags","path":path,"rows":parse(source)?}]}),
            )
        };
        let plan = paste(
            &p,
            "Run\tBool\tTrue\tStart\nLevel\tULInt\t18446744073709551615\tMax",
        )?;
        assert!(plan.success(), "{:?}", plan.diagnostics);
        let first = p.stage(plan.changes)?;
        let plan = paste(&first, "Name\tComment\nRun\tRunning\nLevel\t")?;
        assert!(plan.success(), "{:?}", plan.diagnostics);
        let updated = first.stage(plan.changes)?;
        let loaded = TagTable::load(&updated, path)?;
        let find = |name: &str| loaded.tags.iter().find(|row| row["name"] == name).unwrap();
        assert_eq!(find("Run")["comment"], "Running");
        assert_eq!(find("Level")["startValue"], "18446744073709551615");
        assert_eq!(find("Level")["comment"], "Max");
        assert!(!paste(&updated, "Extra\tInt\t40000\nNewTag\tBool\tTrue")?.success());
        assert!(
            TagTable::load(&Project::open(&root)?, path)?
                .tags
                .is_empty()
        );
        Ok(())
    }
}
