//! Local support surfaces. No host requests, project data, file chooser,
//! update calls or project script capabilities are involved.
use super::*;
use std::io::Read;

const GUIDE: &str = include_str!("../../README.md");
const NOTICES: &str = "THIRD-PARTY-NOTICES.txt";
const MAX_NOTICES: u64 = 8 * 1024 * 1024;

#[derive(Default)]
pub(super) struct Support {
    report: Option<Value>,
    topics: Vec<(String, String)>,
    topic: String,
    query: String,
    notices: Option<Result<Vec<String>>>,
    page: usize,
    notice_query: String,
}

fn diagnostic_report() -> Value {
    // Whitelist the same offline checks as the CLI. Never copy a path or
    // project error from the main desk, even when a document failed to open.
    let doctor = deifinu::doctor::doctor();
    let checks: Vec<_> = array(&doctor["checks"])
        .iter()
        .filter(|c| matches!(text(&c["id"]), "os" | "editor" | "worker"))
        .collect();
    serde_json::json!({"version":env!("CARGO_PKG_VERSION"),"checks":checks})
}

fn topics() -> Vec<(String, String)> {
    let mut chapters = Vec::new();
    let mut body = String::new();
    let mut title = String::new();
    let mut code = false;
    for line in GUIDE.lines() {
        if line.starts_with("~~~") || line.starts_with("\x60\x60\x60") {
            code = !code;
        } else if !code && line.starts_with("##") {
            if !title.is_empty() {
                chapters.push((title, std::mem::take(&mut body)));
            }
            title = line.trim_start_matches('#').trim().to_owned();
        } else if !title.is_empty() {
            if code {
                body.push_str(line);
            } else {
                body.push_str(&line.replace("**", "").replace('\x60', ""));
            }
            body.push('\n');
        }
    }
    if !title.is_empty() {
        chapters.push((title, body));
    }
    chapters
}

fn contains(s: &str, query: &str) -> bool {
    if query.trim().is_empty() {
        return true;
    }
    let content = s.to_lowercase();
    query
        .split_whitespace()
        .all(|word| content.contains(&word.to_lowercase()))
}

fn read_notices(dir: &Path) -> Result<Vec<String>> {
    let path = dir.join(NOTICES);
    let meta = std::fs::symlink_metadata(&path)?;
    anyhow::ensure!(
        meta.is_file() && meta.len() <= MAX_NOTICES,
        "Invalid notices file"
    );
    let mut input = String::new();
    std::fs::File::open(path)?
        .take(MAX_NOTICES + 1)
        .read_to_string(&mut input)?;
    anyhow::ensure!(
        !input.is_empty() && input.len() <= MAX_NOTICES as usize && !input.contains('\0'),
        "Invalid notices file"
    );
    // Limit the displayed text per frame even for a single very long line.
    let mut pages = Vec::new();
    let mut rest = input.as_str();
    while rest.len() > 8192 {
        let mut end = 8192;
        while !rest.is_char_boundary(end) {
            end -= 1;
        }
        if let Some(i) = rest[..end].rfind('\n').filter(|i| *i > 4096) {
            end = i + 1;
        }
        pages.push(rest[..end].to_owned());
        rest = &rest[end..];
    }
    pages.push(rest.to_owned());
    Ok(pages)
}

impl Support {
    pub fn system(&mut self, ui: &mut egui::Ui) {
        ui.heading("System check");
        ui.label(
            "Checks run on this computer. They do not start a worker or connect to a project.",
        );
        let report = self.report.get_or_insert_with(diagnostic_report);
        ui.horizontal_wrapped(|ui| {
            if ui.button("Check again").clicked() {
                *report = diagnostic_report();
            }
            if ui
                .button("Copy diagnostics")
                .on_hover_text("Copy the version and these checks as JSON")
                .clicked()
            {
                ui.ctx()
                    .copy_text(serde_json::to_string_pretty(report).expect("JSON report"));
            }
            ui.weak(format!("Native preview {}", env!("CARGO_PKG_VERSION")));
        });
        for (live, title) in [
            (false, "Offline viewing and editing"),
            (true, "Optional TIA integration"),
        ] {
            section(ui, title);
            for check in array(&report["checks"])
                .iter()
                .filter(|c| (c["id"] == "worker") == live)
            {
                ui.group(|ui| {
                    ui.horizontal_wrapped(|ui| {
                        let (status, color) = match text(&check["status"]) {
                            "pass" => ("Ready", accent(ui)),
                            "warn" => ("Unavailable", ui.visuals().warn_fg_color),
                            _ => ("Check failed", ui.visuals().error_fg_color),
                        };
                        ui.strong(text(&check["title"]));
                        ui.colored_label(color, status);
                    });
                    ui.label(text(&check["detail"]));
                    if let Some(fix) = check["fix"].as_str() {
                        ui.label(fix);
                    }
                });
            }
        }
        ui.weak("Matching files alone cannot verify Portal installation, group membership, licensing or access to a device. See Help for the Windows verification steps.");
    }

    pub fn help(&mut self, ui: &mut egui::Ui) {
        if self.topics.is_empty() {
            self.topics = topics();
            self.topic = "Try it offline".into();
        }
        ui.heading("Offline guide");
        ui.add(
            egui::TextEdit::singleline(&mut self.query)
                .hint_text("Search topics and instructions")
                .char_limit(128),
        );
        let found: Vec<_> = self
            .topics
            .iter()
            .filter(|(title, body)| contains(title, &self.query) || contains(body, &self.query))
            .collect();
        if found.is_empty() {
            ui.weak("No matching topics.");
            return;
        }
        if !found.iter().any(|(title, _)| title == &self.topic) {
            self.topic.clone_from(&found[0].0);
        }
        egui::ComboBox::from_id_salt("native-guide")
            .selected_text(&self.topic)
            .show_ui(ui, |ui| {
                for (name, _) in &found {
                    ui.selectable_value(&mut self.topic, name.clone(), name);
                }
            });
        if let Some((_, body)) = found.into_iter().find(|(t, _)| t == &self.topic) {
            ui.separator();
            ui.label(body.trim());
        }
    }

    pub fn about(&mut self, ui: &mut egui::Ui) {
        ui.heading(concat!("Deifinu ", env!("CARGO_PKG_VERSION")));
        ui.label(
            "Native offline preview. Verify behavior in the target Runtime before commissioning.",
        );
        ui.horizontal_wrapped(|ui| {
            if ui
                .selectable_label(self.notices.is_none(), "License")
                .clicked()
            {
                self.notices = None;
            }
            if ui
                .selectable_label(self.notices.is_some(), "Dependency notices")
                .clicked()
            {
                self.page = 0;
                self.notice_query.clear();
                self.notices = Some(
                    std::env::current_exe()
                        .map_err(anyhow::Error::from)
                        .and_then(|path| {
                            read_notices(path.parent().context("Missing installation folder")?)
                        }),
                );
            }
        });
        ui.separator();
        match &self.notices {
            None => {
                ui.label(include_str!("../../../LICENSE"));
            }
            Some(Err(_)) => {
                ui.label("Cannot open THIRD-PARTY-NOTICES.txt beside this executable. Extract the complete native preview archive to read it.");
            }
            Some(Ok(pages)) => {
                ui.label("The archive also contains RUST-STD.html for standard library notices.");
                if ui
                    .add(
                        egui::TextEdit::singleline(&mut self.notice_query)
                            .char_limit(96)
                            .hint_text("Search notices"),
                    )
                    .changed()
                {
                    self.page = 0;
                }
                let pages: Vec<_> = pages
                    .iter()
                    .filter(|p| contains(p, &self.notice_query))
                    .collect();
                if let Some(p) = pages.get(self.page) {
                    ui.horizontal_wrapped(|ui| {
                        if ui
                            .add_enabled(self.page > 0, egui::Button::new("Previous"))
                            .clicked()
                        {
                            self.page -= 1;
                        }
                        ui.label(format!("Page {} of {}", self.page + 1, pages.len()));
                        if ui
                            .add_enabled(self.page + 1 < pages.len(), egui::Button::new("Next"))
                            .clicked()
                        {
                            self.page += 1;
                        }
                    });
                    ui.label(p.as_str());
                } else {
                    ui.weak("No matching pages.");
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn embedded_instructions_are_searchable_without_an_external_reader() {
        let chapters = topics();
        assert!(
            chapters
                .iter()
                .any(|(title, body)| title == "Try it offline" && contains(body, "save Scenario"))
        );
        assert!(
            chapters
                .iter()
                .any(|(title, body)| title == "CLI examples" && body.contains("deifinu-cli"))
        );
        assert!(!chapters.iter().any(|(title, _)| title.trim().is_empty()));
    }

    #[test]
    fn local_diagnostics_have_no_project_or_user_fields() {
        let report = diagnostic_report();
        assert_eq!(report.as_object().unwrap().len(), 2);
        let ids: Vec<_> = array(&report["checks"])
            .iter()
            .map(|c| text(&c["id"]))
            .collect();
        assert_eq!(ids, ["os", "editor", "worker"]);
    }

    #[test]
    fn notice_pages_preserve_utf8_and_reject_large_or_linked_files() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join(NOTICES);
        assert!(read_notices(dir.path()).is_err());
        let body = "内容Łódź✔".repeat(1800);
        std::fs::write(&path, &body)?;
        let pages = read_notices(dir.path())?;
        assert!(pages.len() > 1 && pages.iter().all(|page| page.len() <= 8192));
        assert_eq!(pages.concat(), body);
        std::fs::File::create(path)?.set_len(MAX_NOTICES + 1)?;
        assert!(read_notices(dir.path()).is_err());
        #[cfg(unix)]
        {
            let other = tempfile::tempdir()?;
            std::fs::write(dir.path().join(NOTICES), "license")?;
            std::os::unix::fs::symlink(dir.path().join(NOTICES), other.path().join(NOTICES))?;
            assert!(read_notices(other.path()).is_err());
        }
        Ok(())
    }
}
