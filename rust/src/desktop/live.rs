//! Live TIA reads are explicit, one-shot requests. No worker starts when the
//! menu opens and no attachment, approval or device selection is persisted.
use super::*;
use anyhow::ensure;
use deifinu::worker;
use serde::Deserialize;
use std::sync::mpsc::{self, Receiver, TryRecvError};

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Portal {
    process_id: u32,
    project_path: Option<String>,
    #[serde(default)]
    mode: String,
}

impl Portal {
    fn project(&self) -> Result<&Path> {
        let project = self
            .project_path
            .as_deref()
            .map(Path::new)
            .context("No project open in this portal.")?;
        ensure!(
            (1..=i32::MAX as u32).contains(&self.process_id)
                && project.is_absolute()
                && project.file_name().is_some(),
            "Choose a running process with a saved project path."
        );
        Ok(project)
    }
    fn show(&self, ui: &mut egui::Ui) {
        ui.strong(format!("Process {}  {}", self.process_id, self.mode));
        ui.monospace(self.project_path.as_deref().unwrap_or("No project open"));
    }
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Device {
    device_name: String,
    software_name: String,
    screen_count: usize,
    type_identifier: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Inspection {
    #[serde(flatten)]
    portal: Portal,
    devices: Vec<Device>,
    is_modified: bool,
    warnings: Vec<String>,
}

impl Inspection {
    fn checked(selected: &Portal, value: Value) -> Result<Self> {
        let found: Self = serde_json::from_value(value)?;
        let same = if cfg!(windows) {
            let norm = |path: &Path| path.to_string_lossy().replace('/', "\\").to_lowercase();
            norm(found.portal.project()?) == norm(selected.project()?)
        } else {
            found.portal.project()? == selected.project()?
        };
        ensure!(
            found.portal.process_id == selected.process_id && same,
            "The process or project changed. List portals again."
        );
        Ok(found)
    }

    fn target(&self, i: usize) -> Result<Target> {
        let device = self.devices.get(i).context("Select a device first.")?;
        ensure!(
            !device.device_name.trim().is_empty() && !device.software_name.trim().is_empty(),
            "This target has an empty name."
        );
        ensure!(
            (1..=8192).contains(&device.screen_count),
            "Select a device with 1 to 8192 screens."
        );
        // The worker export resolves either name. A second software alias
        // colliding with this device name must not make the target ambiguous.
        ensure!(
            self.devices
                .iter()
                .filter(|d| d.device_name == device.device_name
                    || d.software_name == device.device_name)
                .count()
                == 1,
            "This device name is ambiguous in the selected project."
        );
        Ok(Target {
            portal: self.portal.clone(),
            device: device.clone(),
        })
    }
}

struct Target {
    portal: Portal,
    device: Device,
}

impl Target {
    fn checked(self, capture: worker::Capture) -> Result<Stage> {
        let report = &capture.report;
        ensure!(
            report["deviceName"] == self.device.device_name
                && report["softwareName"] == self.device.software_name
                && report["screens"] == self.device.screen_count
                && report["isModified"].is_boolean()
                && report["warnings"]
                    .as_array()
                    .is_some_and(|a| a.iter().all(Value::is_string)),
            "The read no longer matches the reviewed target. Inspect the project again."
        );
        Ok(Stage::Ready(self, Box::new(capture)))
    }
}

#[derive(Default)]
enum Stage {
    #[default]
    Start,
    Portals(Vec<Portal>),
    Devices {
        inspection: Inspection,
        selected: Option<usize>,
        include_saved: bool,
    },
    Ready(Target, Box<worker::Capture>),
}

impl Stage {
    fn devices(inspection: Inspection) -> Self {
        Self::Devices {
            inspection,
            selected: None,
            include_saved: true,
        }
    }
}

enum Request {
    List,
    Inspect(Portal),
    Read { target: Target, include_saved: bool },
}

impl Request {
    fn run(self, control: worker::ReadControl) -> Result<Stage> {
        match self {
            Request::List => {
                let mut value = control.list_portals()?;
                Ok(Stage::Portals(serde_json::from_value(
                    value["portals"].take(),
                )?))
            }
            Request::Inspect(portal) => {
                let result = control.devices(portal.process_id, Some(portal.project()?))?;
                Ok(Stage::devices(Inspection::checked(&portal, result)?))
            }
            Request::Read {
                target,
                include_saved,
            } => {
                let read = if include_saved {
                    worker::ReadControl::capture
                } else {
                    worker::ReadControl::capture_vci_only
                };
                let capture = read(
                    &control,
                    target.portal.process_id,
                    target.portal.project()?,
                    &target.device.device_name,
                    &target.device.software_name,
                )?;
                target.checked(capture)
            }
        }
    }
}

#[derive(Default)]
pub(super) struct Panel {
    visible: bool,
    stage: Stage,
    pending: Option<Receiver<Result<Stage>>>,
    control: worker::ReadControl,
    error: Option<String>,
    status: &'static str,
}

impl Panel {
    pub fn open(&self) -> bool {
        self.visible
    }

    fn start(&mut self, ctx: &egui::Context, request: Request) {
        if self.pending.is_some() {
            return;
        }
        self.status = match &request {
            Request::List => "Listing TIA Portal processes…",
            Request::Inspect(_) => "Inspecting devices in the selected project…",
            Request::Read { .. } => "Reading and verifying the entire HMI device…",
        };
        self.control = worker::ReadControl::default();
        let control = self.control.clone();
        self.launch(ctx, move || request.run(control));
    }

    fn launch(
        &mut self,
        ctx: &egui::Context,
        task: impl FnOnce() -> Result<Stage> + Send + 'static,
    ) {
        self.stage = Stage::Start;
        self.error = None;
        let (sender, receiver) = mpsc::channel();
        let ctx = ctx.clone();
        let thread = std::thread::Builder::new()
            .name("TIA read".into())
            .spawn(move || {
                let _ = sender.send(task());
                ctx.request_repaint();
            });
        match thread {
            Ok(_) => self.pending = Some(receiver),
            Err(error) => self.error = Some(format!("Cannot start the TIA request. {error}")),
        }
    }

    fn poll(&mut self) {
        let Some(pending) = &self.pending else { return };
        let result = match pending.try_recv() {
            Err(TryRecvError::Empty) => return,
            Err(TryRecvError::Disconnected) => Err(anyhow::anyhow!(
                "The TIA request stopped before returning a result."
            )),
            Ok(value) => value,
        };
        self.pending = None;
        match result {
            Ok(_) if self.control.cancelled() => {
                self.error = Some("Read cancelled. Start again to select a target.".into())
            }
            Ok(stage) => self.stage = stage,
            Err(error) => self.error = Some(format!("{error:#}")),
        }
    }

    fn view(&mut self, ui: &mut egui::Ui) -> Option<Action> {
        ui.heading("Read from TIA Portal");
        ui.label("Use the open project in TIA Portal V21.1 on Windows. Deifinu reads through Siemens Openness and leaves the project unchanged.");
        if self.pending.is_some() {
            ui.horizontal(|ui| {
                ui.spinner();
                ui.strong(self.status);
            });
            let (done, total) = self.control.progress();
            if total > 0 {
                ui.add(
                    egui::ProgressBar::new((done as f32 / total as f32).min(1.))
                        .text(format!("{done} / {total}")),
                );
            }
            if self.control.cancelled() {
                ui.label("Stopping the read and closing the worker…");
            } else {
                ui.label("Check TIA Portal for an access prompt.");
                if ui.button("Cancel read").clicked() {
                    self.control.cancel();
                }
            }
            ui.ctx().request_repaint_after(Duration::from_millis(150));
            return None;
        }
        let mut action = None;
        if let Some(error) = &self.error {
            ui.colored_label(ui.visuals().error_fg_color, error);
        }
        if !cfg!(windows) {
            ui.small("Live access requires Windows. To work offline, open an exported VCI folder or bundle.");
        }
        ui.horizontal(|ui| {
            if ui
                .add_enabled(cfg!(windows), egui::Button::new("List running portals"))
                .on_hover_text("List processes without attaching. This clears earlier selections.")
                .clicked()
            {
                action = Some(Action::Run(Request::List));
            }
            if ui.button("Close").clicked() {
                action = Some(Action::Close);
            }
        });
        ui.separator();
        let content = egui::ScrollArea::vertical()
            .id_salt("tia target")
            .max_height((ui.ctx().content_rect().height() - 224.).max(170.))
            .show(ui, |ui| self.content(ui));
        action.or(content.inner)
    }

    fn content(&mut self, ui: &mut egui::Ui) -> Option<Action> {
        let mut action = None;
        match &mut self.stage {
            Stage::Start => {}
            Stage::Portals(portals) => {
                if portals.is_empty() {
                    ui.label("No running TIA Portal processes found.");
                }
                for portal in portals.iter() {
                    portal.show(ui);
                    let selectable = portal.project().is_ok()
                        && portals
                            .iter()
                            .filter(|p| p.process_id == portal.process_id)
                            .count()
                            == 1;
                    if ui
                        .add_enabled(selectable, egui::Button::new("Inspect devices"))
                        .on_disabled_hover_text(
                            "Choose a process with a unique ID and an open project.",
                        )
                        .clicked()
                    {
                        action = Some(Action::Run(Request::Inspect(portal.clone())));
                    }
                    ui.separator();
                }
            }
            Stage::Devices {
                inspection,
                selected,
                include_saved,
            } => {
                inspection.portal.show(ui);
                warnings(
                    ui,
                    inspection.is_modified,
                    inspection.warnings.iter().map(String::as_str),
                );
                if inspection.devices.is_empty() {
                    ui.label("No Unified HMI devices found.");
                }
                for (i, d) in inspection.devices.iter().enumerate() {
                    let label = format!(
                        "{}  /  {}  ·  {} screens  {}",
                        d.device_name,
                        d.software_name,
                        d.screen_count,
                        d.type_identifier.as_deref().unwrap_or("")
                    );
                    let check = inspection.target(i);
                    let row = ui.add_enabled(
                        check.is_ok(),
                        egui::RadioButton::new(*selected == Some(i), label),
                    );
                    if row.clicked() {
                        *selected = Some(i);
                    }
                    if let Err(e) = check {
                        row.on_disabled_hover_text(e.to_string());
                    }
                }
                if let Some(i) = *selected
                    && let Ok(target) = inspection.target(i)
                {
                    ui.separator();
                    ui.strong(format!(
                        "Device {} · Software {}",
                        target.device.device_name, target.device.software_name
                    ));
                    ui.label(format!("This reads all {} screens, tags and scripts in this HMI into a temporary workspace. You can choose screens for preview or export after the read.",target.device.screen_count));
                    ui.checkbox(include_saved, "Include matching Saved resources");
                    ui.small("Look for compiled faceplates and images for this device. They may be older than the open project. Clear this option to read VCI files only.");
                    if primary(ui, "Read entire HMI") {
                        action = Some(Action::Run(Request::Read {
                            target,
                            include_saved: *include_saved,
                        }));
                    }
                }
            }
            Stage::Ready(target, capture) => {
                target.portal.show(ui);
                ui.strong(format!(
                    "Read complete · {} / {} · {} screens",
                    target.device.device_name,
                    target.device.software_name,
                    target.device.screen_count
                ));
                let report = &capture.report;
                if let Some(summary) = worker::compiled_summary(report) {
                    ui.label(summary);
                }
                warnings(
                    ui,
                    report["isModified"] == true,
                    array(&report["warnings"]).iter().filter_map(Value::as_str),
                );
                ui.label("The worker detached. Choose screens from the offline capture.");
                if primary(ui, "Select screens…") {
                    action = Some(Action::Select);
                }
            }
        }
        action
    }
}

fn warnings<'a>(ui: &mut egui::Ui, modified: bool, messages: impl Iterator<Item = &'a str>) {
    let color = ui.visuals().warn_fg_color;
    if modified {
        ui.colored_label(
            color,
            "The open project has unsaved changes. A live read includes them.",
        );
    }
    for warning in messages {
        ui.colored_label(color, warning);
    }
}

enum Action {
    Close,
    Run(Request),
    Select,
}

impl Desk {
    pub(super) fn live_menu(&mut self, ui: &mut egui::Ui) {
        let enabled = !self.workspace_modal()
            && self.edit.is_none()
            && self.path.is_none()
            && self.workspace.is_none();
        if ui
            .add_enabled(enabled, egui::Button::new("Read from TIA Portal…"))
            .on_disabled_hover_text(
                "Finish the current operation or close the VCI workspace first.",
            )
            .clicked()
        {
            self.stop_scripts();
            self.live = Panel {
                visible: true,
                ..Default::default()
            };
            ui.close();
        }
    }

    pub(super) fn live_dialog(&mut self, ctx: &egui::Context) {
        if !self.live.open() {
            return;
        }
        self.live.poll();
        if self.live.pending.is_some() && ctx.input(|i| i.viewport().close_requested()) {
            ctx.send_viewport_cmd(egui::ViewportCommand::CancelClose);
        }
        let modal = egui::Modal::new(egui::Id::unique("TIA read")).show(ctx, |ui| {
            ui.set_width((ctx.content_rect().width() - 70.).clamp(340., 635.));
            self.live.view(ui)
        });
        let close = modal.should_close().then_some(Action::Close);
        if self.live.pending.is_some() {
            return;
        }
        match modal.inner.or(close) {
            Some(Action::Close) => self.live = Panel::default(),
            Some(Action::Run(request)) => self.live.start(ctx, request),
            Some(Action::Select) => self.use_capture(),
            None => {}
        }
    }

    fn use_capture(&mut self) {
        if let Stage::Ready(_, capture) = std::mem::take(&mut self.live.stage) {
            match self.select_workspace(capture.workspace) {
                Ok(()) => self.live = Panel::default(),
                Err(error) => self.live.error = Some(format!("{error:#}")),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use deifinu::vci::Workspace;
    use serde_json::json;

    fn sample() -> (Portal, Value) {
        let project = if cfg!(windows) {
            r"C:\Example\Panel.ap21_1"
        } else {
            "/Example/Panel.ap21_1"
        };
        let portal = json!({"processId":317,"projectPath":project,"mode":"WithUserInterface"});
        let inspected = json!({"processId":317,"projectPath":project,"isModified":true,"warnings":["Example warning"],"devices":[
            {"deviceName":"PC","softwareName":"Line 1","screenCount":5,"typeIdentifier":"Station"}
        ]});
        (serde_json::from_value(portal).unwrap(), inspected)
    }

    #[test]
    fn exact_process_project_and_unique_device_pair_are_required() -> Result<()> {
        let (portal, mut inspected) = sample();
        let data = Inspection::checked(&portal, inspected.clone())?;
        let target = data.target(0)?;
        assert_eq!(target.device.device_name, "PC");
        assert_eq!(target.device.software_name, "Line 1");
        assert!(data.target(1).is_err());
        for (key, value) in [
            ("processId", json!(316)),
            ("projectPath", Value::Null),
            ("projectPath", json!("relative.ap21_1")),
        ] {
            let mut changed = inspected.clone();
            changed[key] = value;
            assert!(Inspection::checked(&portal, changed).is_err());
        }
        inspected["devices"]
            .as_array_mut()
            .unwrap()
            .push(json!({"deviceName":"Other","softwareName":"PC","screenCount":5}));
        assert!(
            Inspection::checked(&portal, inspected.clone())?
                .target(0)
                .is_err()
        );
        inspected["devices"][1]["screenCount"] = json!(0);
        assert!(Inspection::checked(&portal, inspected)?.target(1).is_err());
        Ok(())
    }

    fn draw(panel: &mut Panel) -> Vec<String> {
        let ctx = egui::Context::default();
        let mut output = ctx.run_ui(Default::default(), |ui| {
            egui::CentralPanel::default().show(ui, |ui| {
                // Inspect the form only. Never dispatch a request from a test.
                assert!(panel.view(ui).is_none());
            });
        });
        output.textures_delta.clear();
        output
            .shapes
            .iter()
            .filter_map(|s| match &s.shape {
                egui::Shape::Text(t) => Some(t.galley.text().into()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn opening_the_dialog_and_finding_one_device_never_imply_a_read() -> Result<()> {
        let (portal, inspected) = sample();
        let mut panel = Panel {
            visible: true,
            ..Default::default()
        };
        draw(&mut panel);
        assert!(panel.pending.is_none());
        panel.stage = Stage::devices(Inspection::checked(&portal, inspected)?);
        let text = draw(&mut panel);
        assert!(text.iter().any(|label| label == "Example warning"));
        assert!(!text.iter().any(|label| label == "Read entire HMI"));
        let Stage::Devices {
            selected,
            include_saved,
            ..
        } = &mut panel.stage
        else {
            panic!("Expected device selection");
        };
        assert!(*include_saved);
        *selected = Some(0);
        let text = draw(&mut panel);
        assert!(
            text.iter()
                .any(|label| label == "Include matching Saved resources")
        );
        assert!(text.iter().any(|label| label == "Read entire HMI"));
        assert!(
            text.iter()
                .any(|label| label.contains("Device PC · Software Line 1"))
        );
        assert!(panel.pending.is_none());
        Ok(())
    }

    #[test]
    fn pending_tasks_do_not_block_ui_or_keep_an_old_selection() -> Result<()> {
        let (portal, inspected) = sample();
        let mut panel = Panel {
            visible: true,
            stage: Stage::Devices {
                inspection: Inspection::checked(&portal, inspected)?,
                selected: Some(0),
                include_saved: false,
            },
            ..Default::default()
        };
        let ctx = egui::Context::default();
        let (sender, ready) = mpsc::channel();
        panel.launch(&ctx, move || {
            ready.recv_timeout(Duration::from_secs(10))?;
            anyhow::bail!("Synthetic read failure")
        });
        panel.poll();
        assert!(matches!(panel.stage, Stage::Start) && panel.pending.is_some());
        draw(&mut panel);
        sender.send(())?;
        let deadline = Instant::now() + Duration::from_secs(10);
        while panel.pending.is_some() && Instant::now() < deadline {
            std::thread::yield_now();
            panel.poll();
        }
        assert_eq!(panel.error.as_deref(), Some("Synthetic read failure"));
        assert!(matches!(panel.stage, Stage::Start));
        Ok(())
    }

    #[test]
    fn cancelled_read_cannot_reopen_a_late_result() {
        let (sender, receiver) = mpsc::channel();
        let mut panel = Panel {
            visible: true,
            pending: Some(receiver),
            ..Default::default()
        };
        panel.control.cancel();
        sender.send(Ok(Stage::Portals(vec![sample().0]))).unwrap();
        panel.poll();
        assert!(matches!(panel.stage, Stage::Start));
        assert!(panel.pending.is_none());
        assert!(panel.error.as_ref().unwrap().contains("cancelled"));
    }

    #[test]
    fn completed_capture_shows_the_matched_saved_resources_before_selection() -> Result<()> {
        let (portal, inspected) = sample();
        let target = Inspection::checked(&portal, inspected)?.target(0)?;
        let report = json!({
            "deviceName":"PC", "softwareName":"Line 1", "screens":5, "warnings":[], "isModified":false,
            "compiled":{"identity":"verified","freshness":"unverified","device":"I/1",
                "compiledAt":null,"faceplateTypes":2,"images":3}
        });
        let summary = worker::compiled_summary(&report).expect("matched Saved resources");
        let mut panel = Panel {
            stage: target.checked(worker::Capture {
                workspace: Workspace::default(),
                report,
            })?,
            ..Default::default()
        };
        let text = draw(&mut panel);
        assert!(text.contains(&summary));
        assert!(text.iter().any(|s| s == "Select screens…"));
        Ok(())
    }

    #[test]
    fn validated_offline_capture_requires_a_separate_workspace_handoff() -> Result<()> {
        let (portal, inspected) = sample();
        let inspection = Inspection::checked(&portal, inspected)?;
        let report = json!({"deviceName":"PC","softwareName":"Line 1","screens":5,"warnings":["Capture warning"],"isModified":true});
        let mut changed = report.clone();
        changed["softwareName"] = json!("Line 2");
        assert!(
            inspection
                .target(0)?
                .checked(worker::Capture {
                    report: changed,
                    workspace: Workspace::default()
                })
                .is_err()
        );
        let root =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/script-demo.deifinu/source");
        let workspace = Workspace::read(&root)?;
        let read = inspection
            .target(0)?
            .checked(worker::Capture { workspace, report })?;
        let mut desk = Desk::default();
        desk.live.visible = true;
        desk.live.stage = read;
        let text = draw(&mut desk.live);
        assert!(text.iter().any(|s| s == "Capture warning"));
        assert!(text.iter().any(|s| s.contains("unsaved changes")));
        assert!(desk.workspace.is_none());
        desk.use_capture();
        assert!(desk.workspace.is_some());
        assert!(!desk.live.open());
        Ok(())
    }
}
