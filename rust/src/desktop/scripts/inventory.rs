//! A read-only view over the same source snapshot offered for review.
//! This path must never construct an engine, evaluate JS, or grant Run.
mod rules;
mod scan;
#[cfg(test)]
mod tests;

use super::*;
use rules::{Class, Context as Kind};
use serde::Serialize;
use std::sync::{Arc, Weak, mpsc};

type Counts = BTreeMap<(String, Class), usize>;

#[derive(Default)]
pub(super) struct Panel {
    pub active: bool,
    report: Option<Inventory>,
    job: Option<mpsc::Receiver<Inventory>>,
    alive: Arc<()>,
    message: String,
    page: usize,
}

struct Row {
    module: usize,
    function: scan::Function,
    targets: Vec<usize>,
}

#[derive(Default)]
struct Inventory {
    modules: Vec<String>,
    totals: Counts,
    rows: Vec<Row>,
    problems: Vec<String>,
}

impl Inventory {
    fn scan(modules: BTreeMap<String, String>, alive: Weak<()>) -> Self {
        let mut result = Self::default();
        let mut remaining = 1_000_000;
        for (path, source) in modules {
            if alive.strong_count() == 0 {
                break;
            }
            if remaining == 0 {
                result
                    .problems
                    .push("Inventory limit reached. Remaining modules were skipped.".into());
                break;
            }
            let kind = if path.to_ascii_lowercase().starts_with("faceplates/") {
                Kind::Faceplate
            } else if device(&path, "scripts").is_some() {
                Kind::Global
            } else {
                Kind::Screen
            };
            let Ok(functions) = scan::analyze(&source, kind, &mut remaining) else {
                result.problems.push(format!(
                    "Could not analyze {path} within the inventory limits."
                ));
                continue;
            };
            let module = result.modules.len();
            result.modules.push(path);
            for function in functions {
                for (key, n) in &function.uses {
                    *result.totals.entry(key.clone()).or_default() += n;
                }
                result.rows.push(Row {
                    module,
                    function,
                    targets: vec![],
                });
            }
        }
        result
    }

    fn link(&mut self, catalog: &Catalog) {
        let mut targets = BTreeMap::new();
        let mut unique = BTreeSet::new();
        for (i, binding) in catalog.bindings.iter().enumerate() {
            let key = (binding.module.as_str(), binding.function.as_str());
            if unique.insert((key, binding.screen, binding.address(&vec![]))) {
                targets.entry(key).or_insert_with(Vec::new).push(i);
            }
        }
        for row in &mut self.rows {
            let path = self.modules[row.module].as_str();
            for export in &row.function.exports {
                if let Some(indices) = targets.get(&(path, export.as_str())) {
                    row.targets.extend_from_slice(indices);
                }
            }
        }
    }

    // Deliberately separate the download schema from on-screen details.
    // Include one list per function. Combine all operations on the same
    // public API, even when their support classifications differ.
    fn serialize(&self) -> Result<Vec<u8>> {
        #[derive(Serialize)]
        struct Count<'a> {
            api: &'a str,
            count: usize,
        }
        #[derive(Serialize)]
        struct Download<'a> {
            scripts: Vec<Vec<Count<'a>>>,
        }
        let scripts = self
            .rows
            .iter()
            .map(|row| {
                let mut list: Vec<Count<'_>> = vec![];
                for ((api, _), count) in &row.function.uses {
                    if let Some(previous) = list.last_mut().filter(|v| v.api == api) {
                        previous.count += count;
                    } else {
                        list.push(Count { api, count: *count });
                    }
                }
                list
            })
            .collect();
        Ok(serde_json::to_vec_pretty(&Download { scripts })?)
    }

    fn save(&self, path: &Path, protected: Option<&Path>) -> Result<()> {
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .context("Choose a JSON filename.")?;
        deifinu::vci::validate_path(name)?;
        ensure!(
            name.to_ascii_lowercase().ends_with(".json"),
            "Choose a new JSON file."
        );
        let parent = std::path::absolute(path)?
            .parent()
            .context("Choose an existing folder.")?
            .canonicalize()?;
        if let Some(root) = protected {
            let root = root.canonicalize()?;
            for ancestor in parent.ancestors() {
                ensure!(
                    !ancestor
                        .to_string_lossy()
                        .eq_ignore_ascii_case(&root.to_string_lossy()),
                    "Export outside the open project or bundle."
                );
            }
        }
        deifinu::bundle::write_new(&parent.join(name), &self.serialize()?)
    }
}

fn table(ui: &mut egui::Ui, uses: &Counts) {
    if uses.is_empty() {
        ui.weak("No direct API references.");
        return;
    }
    egui::Grid::new(ui.scope_id().with("counts"))
        .striped(true)
        .show(ui, |ui| {
            ui.strong("API");
            ui.strong("Status");
            ui.strong("Count");
            ui.end_row();
            for ((path, class), count) in uses {
                ui.monospace(path);
                if class.stops() {
                    ui.colored_label(ui.visuals().warn_fg_color, class.label());
                } else {
                    ui.label(class.label());
                }
                ui.label(count.to_string());
                ui.end_row();
            }
        });
}

impl Panel {
    fn poll(&mut self, ui: &egui::Ui, catalog: &Catalog) {
        if self.job.is_none() && self.report.is_none() {
            let (send, recv) = mpsc::channel();
            let alive = Arc::downgrade(&self.alive);
            let modules = catalog.modules.clone();
            // The UI can keep reviewing or close the project while scanning.
            // Dropping this panel retires the job and its private result.
            let _ = std::thread::Builder::new()
                .name("script-inventory".into())
                .spawn(move || {
                    let _ = send.send(Inventory::scan(modules, alive));
                });
            self.job = Some(recv);
        }
        if let Some(job) = &self.job {
            match job.try_recv() {
                Ok(mut report) => {
                    report.link(catalog);
                    self.report = Some(report);
                    self.job = None;
                }
                Err(mpsc::TryRecvError::Empty) => {
                    ui.ctx().request_repaint_after(Duration::from_millis(100))
                }
                Err(mpsc::TryRecvError::Disconnected) => {
                    self.message = "Static inventory could not complete.".into()
                }
            }
        }
    }

    pub(super) fn show(
        &mut self,
        ui: &mut egui::Ui,
        height: f32,
        catalog: &Catalog,
        screens: &[Value],
        protected: Option<&Path>,
        inspect: bool,
    ) -> Option<usize> {
        self.poll(ui, catalog);
        egui::ScrollArea::vertical()
            .id_salt(("inventory", &catalog.digest, self.page))
            .auto_shrink(false)
            .max_height(height)
            .show(ui, |ui| {
                self.contents(ui, catalog, screens, protected, inspect)
            })
            .inner
    }

    fn contents(
        &mut self,
        ui: &mut egui::Ui,
        catalog: &Catalog,
        screens: &[Value],
        protected: Option<&Path>,
        inspect: bool,
    ) -> Option<usize> {
        let mut target = None;
        let Some(report) = &self.report else {
            if self.message.is_empty() {
                ui.horizontal(|ui| {
                    ui.spinner();
                    ui.label("Checking API references without running scripts…");
                });
            } else {
                ui.label(&self.message);
            }
            return None;
        };
        ui.small("Static counts in retained source. Dynamic calls can be missed. Exports include only public API paths and counts per function.");
        for problem in catalog.problems.iter().chain(&report.problems) {
            ui.colored_label(ui.visuals().warn_fg_color, problem);
        }
        if ui.button("Export API inventory…").clicked()
            && let Some(path) = rfd::FileDialog::new()
                .set_title("Export script API counts to a new file")
                .set_file_name("script-api-inventory.json")
                .add_filter("JSON", &["json"])
                .save_file()
        {
            self.message = match report.save(&path, protected) {
                Ok(()) => "Inventory exported.".into(),
                Err(e) => format!("Export failed · {e}"),
            };
        }
        if !self.message.is_empty() {
            ui.label(&self.message);
        }
        ui.strong("By API");
        table(ui, &report.totals);
        ui.separator();
        const PAGE: usize = 80;
        ui.horizontal(|ui| {
            ui.strong(format!("By script ({})", report.rows.len()));
            let pages = report.rows.len().div_ceil(PAGE);
            if pages > 1 {
                if ui
                    .add_enabled(self.page > 0, egui::Button::new("Previous"))
                    .clicked()
                {
                    self.page -= 1;
                }
                ui.label(format!("{} / {pages}", self.page + 1));
                if ui
                    .add_enabled(self.page + 1 < pages, egui::Button::new("Next"))
                    .clicked()
                {
                    self.page += 1;
                }
            }
        });
        for (i, row) in report
            .rows
            .iter()
            .enumerate()
            .skip(self.page * PAGE)
            .take(PAGE)
        {
            let name = row.function.name.as_deref().unwrap_or("Initialization");
            let warning = if row.function.stops {
                " · May stop"
            } else {
                ""
            };
            let module = &report.modules[row.module];
            let title = format!("{name}{warning} · {module}");
            egui::CollapsingHeader::new(title)
                .id_salt(i)
                .show(ui, |ui| {
                    for &index in &row.targets {
                        let binding = &catalog.bindings[index];
                        let mut label = format!(
                            "{} / {}",
                            text(&screens[binding.screen]["name"]),
                            binding.name
                        );
                        if let Some(faceplate) = &binding.faceplate {
                            label.push_str(&format!(" / {}", faceplate.name));
                        }
                        if ui
                            .add_enabled(inspect, egui::Link::new(label))
                            .on_disabled_hover_text("Switch to Inspect to select this item.")
                            .clicked()
                        {
                            target = Some(index);
                        }
                    }
                    table(ui, &row.function.uses);
                });
        }
        target
    }
}
