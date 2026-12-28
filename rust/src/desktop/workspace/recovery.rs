//! Recovery files contain batch requests, never instructions to write raw
//! paths or bytes. Treat them as untrusted project data and re-check them.
use super::*;

const VERSION: u32 = 1;
const MAX_BATCHES: usize = 512;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Record {
    version: u32,
    id: String,
    base: String,
    target: String,
    pub(super) requests: Vec<Value>,
    selection: Selection,
}

pub(super) fn persist<'a>(
    project: &Project,
    expected: Option<&[u8]>,
    steps: impl Iterator<Item = &'a Step>,
    selection: &Selection,
) -> Result<Option<Vec<u8>>> {
    if project.pending().is_empty() {
        project.update_recovery(expected, None)?;
        return Ok(None);
    }
    let bytes = encode(project, steps, selection)?;
    project.update_recovery(expected, Some(&bytes))?;
    Ok(Some(bytes))
}

pub(super) fn encode<'a>(
    project: &Project,
    steps: impl Iterator<Item = &'a Step>,
    selection: &Selection,
) -> Result<Vec<u8>> {
    let record = Record {
        version: VERSION,
        id: uuid::Uuid::new_v4().to_string(),
        base: project.base_revision(),
        target: project.revision(),
        requests: steps.map(|s| s.request.clone()).collect(),
        selection: selection.clone(),
    };
    ensure!(
        record.requests.len() <= MAX_BATCHES,
        "Save this draft before adding more than {MAX_BATCHES} edits."
    );
    Ok(serde_json::to_vec(&record)?)
}

impl Draft {
    pub(super) fn clear_recovery(&mut self, project: &Project) -> Result<()> {
        if let Some(bytes) = &self.recovery {
            project.update_recovery(Some(bytes), None)?;
            self.recovery = None;
        }
        Ok(())
    }

    fn discover(&mut self, project: &Project) -> Result<()> {
        let Some(bytes) = project.read_recovery()? else {
            return Ok(());
        };
        let record: Record =
            serde_json::from_slice(&bytes).context("Unrecognized recovery data")?;
        ensure!(
            record.version == VERSION
                && uuid::Uuid::parse_str(&record.id).is_ok()
                && (1..=MAX_BATCHES).contains(&record.requests.len()),
            "Unknown or empty recovery format"
        );
        self.recovery = Some(bytes);
        if project.base_revision() == record.target {
            // Previous save succeeded but cleanup was interrupted.
            self.clear_recovery(project)?;
            return Ok(());
        }
        ensure!(
            project.base_revision() == record.base,
            "The project changed after this draft was created."
        );
        self.dialog = Some(Dialog::Recover(record));
        Ok(())
    }
}

impl Desk {
    pub(crate) fn check_recovery(&mut self) {
        if let Some(p) = &self.project
            && let Err(e) = self.draft.discover(p)
        {
            self.draft.dialog = Some(Dialog::Conflict(format!("{e:#}")));
        }
    }

    pub(super) fn restore_draft(&mut self, record: &Record) -> Result<()> {
        let original = self.project.as_ref().context("Open a project")?;
        let mut next = Project::open(original.root())?;
        ensure!(
            next.base_revision() == record.base,
            "The project changed during recovery. Reopen to review."
        );
        let mut history = History::default();
        for (index, request) in record.requests.iter().enumerate() {
            let plan = batch::apply(&next, request)
                .with_context(|| format!("Could not check recovered edit {}", index + 1))?;
            let before = Selection {
                screen: text(&request["screen"]).into(),
                items: Vec::new(),
            };
            let (project, step) = stage(&next, request.clone(), plan, before)?;
            history.push(step);
            next = project;
        }
        ensure!(
            next.revision() == record.target,
            "The recovered edits no longer produce the reviewed project"
        );
        let doc = Document::from_project(&next)?;
        ensure!(
            next.read_recovery()? == self.draft.recovery,
            "Another window changed the recovery copy"
        );
        self.draft.history = history;
        self.draft.dialog = None;
        self.show_project(
            next,
            doc,
            &record.selection,
            "Draft restored · Review before saving",
        );
        Ok(())
    }

    pub(super) fn resolve_copy(&mut self, discard: bool) -> Result<()> {
        if discard {
            self.draft
                .clear_recovery(self.project.as_ref().context("Open a project")?)?;
            self.status = "Recovery copy discarded".into();
        } else {
            self.draft.read_only = true;
            self.status = "Read only · Recovery copy kept".into();
        }
        self.draft.dialog = None;
        Ok(())
    }
}
