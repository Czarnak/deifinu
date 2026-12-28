//! Advisory display preferences. The syntax error list and mandatory project
//! checks do not pass through this filter. No draft text is persisted.
use super::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::io::Read;
use std::sync::LazyLock;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Profile {
    Essential,
    #[default]
    Recommended,
    Strict,
}

#[derive(Deserialize)]
struct Rule {
    id: &'static str,
    profile: Profile,
    severity: &'static str,
    origin: &'static str,
    description: String,
    applies: String,
    incorrect: String,
    corrected: String,
}

static RULES: LazyLock<Vec<Rule>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("rules.json")).expect("checked rule reference")
});

fn rule(id: &str) -> Option<&'static Rule> {
    RULES.iter().find(|r| r.id == id)
}

#[derive(Default, Deserialize, Serialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Settings {
    profile: Profile,
    overrides: BTreeMap<String, bool>,
    hidden: BTreeSet<String>,
    #[serde(skip)]
    notice: String,
}

impl Settings {
    fn enabled(&self, rule: &Rule) -> bool {
        self.overrides
            .get(rule.id)
            .copied()
            .unwrap_or(rule.profile <= self.profile)
    }

    fn accepts(&self, id: &str) -> bool {
        rule(id).is_none_or(|r| {
            self.enabled(r) && !self.hidden.contains(r.severity) && !self.hidden.contains(r.origin)
        })
    }

    fn load(path: &Path) -> Option<Self> {
        if !path.parent()?.symlink_metadata().ok()?.is_dir()
            || !path.symlink_metadata().ok()?.is_file()
        {
            return None;
        }
        let mut bytes = vec![];
        std::fs::File::open(path)
            .ok()?
            .take(8193)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() > 8192 {
            return None;
        }
        let result: Self = serde_json::from_slice(&bytes).ok()?;
        (result.overrides.keys().all(|id| rule(id).is_some())
            && result
                .hidden
                .iter()
                .all(|s| RULES.iter().any(|r| r.severity == s || r.origin == s)))
        .then_some(result)
    }

    fn path() -> Result<PathBuf> {
        Ok(preferences::settings()?.with_file_name("native-checks.json"))
    }

    pub fn session(ui: &egui::Ui) -> Self {
        ui.data_mut(|d| {
            d.get_temp_mut_or_insert_with(egui::Id::unique("native checks"), || {
                Self::path()
                    .ok()
                    .and_then(|path| Self::load(&path))
                    .unwrap_or_default()
            })
            .clone()
        })
    }

    pub fn visible<'a>(&self, review: &'a diagnostics::Review) -> Vec<&'a diagnostics::Finding> {
        let mut rows: Vec<_> = review
            .findings
            .iter()
            .chain(&review.advisories)
            .filter(|f| self.accepts(f.rule))
            .collect();
        rows.sort_by_key(|row| row.range.start);
        rows
    }

    pub fn menu(&mut self, ui: &mut egui::Ui) {
        let old = self.clone();
        ui.menu_button("Checks", |ui| {
            ui.set_max_width(380.);
            ui.small("Applies to script advice. Syntax errors and Check changes stay enabled.");
            ui.horizontal(|ui| {
                for (value, label) in [
                    (Profile::Essential, "Essential"),
                    (Profile::Recommended, "Recommended"),
                    (Profile::Strict, "Strict"),
                ] {
                    ui.selectable_value(&mut self.profile, value, label);
                }
            });
            for values in [
                RULES.iter().map(|r| r.severity).collect::<BTreeSet<_>>(),
                RULES.iter().map(|r| r.origin).collect(),
            ] {
                ui.horizontal_wrapped(|ui| {
                    for key in values {
                        let mut show = !self.hidden.contains(key);
                        if ui.checkbox(&mut show, key).changed() {
                            if show {
                                self.hidden.remove(key);
                            } else {
                                self.hidden.insert(key.to_owned());
                            }
                        }
                    }
                });
            }
            ui.separator();
            ui.small(
                "Choose a rule for examples. Changes to individual rules override the profile.",
            );
            egui::ScrollArea::vertical()
                .id_salt("native rule settings")
                .max_height(225.)
                .show(ui, |ui| {
                    for r in RULES.iter() {
                        let mut enabled = self.enabled(r);
                        ui.horizontal(|ui| {
                            if ui.checkbox(&mut enabled, "").changed() {
                                if enabled == (r.profile <= self.profile) {
                                    self.overrides.remove(r.id);
                                } else {
                                    self.overrides.insert(r.id.into(), enabled);
                                }
                            }
                            ui.collapsing(r.id, |ui| help(ui, r));
                            if self.overrides.contains_key(r.id)
                                && ui.small_button("Reset").clicked()
                            {
                                self.overrides.remove(r.id);
                            }
                        });
                    }
                });
            ui.horizontal(|ui| {
                if ui.button("Restore defaults").clicked() {
                    *self = Self::default();
                }
                if ui.button("Save settings").clicked() {
                    self.notice = if Self::path()
                        .and_then(|path| preferences::write(&path, &serde_json::to_vec(self)?))
                        .is_ok()
                    {
                        "Saved locally."
                    } else {
                        "Could not save. Using these settings for this session."
                    }
                    .to_owned();
                } else if old != *self {
                    self.notice = "Session only".into();
                }
                ui.small(&self.notice);
            });
        });
        if old != *self {
            ui.data_mut(|d| d.insert_temp(egui::Id::unique("native checks"), self.clone()));
        }
    }
}

fn help(ui: &mut egui::Ui, rule: &Rule) {
    ui.small(format!("{} · {}", rule.origin, rule.severity));
    ui.label(&rule.description);
    ui.small(&rule.applies);
    ui.label("Example");
    ui.monospace(&rule.incorrect);
    ui.label("Consider");
    ui.monospace(&rule.corrected);
}

pub(super) fn explain(ui: &mut egui::Ui, rule_id: &str) {
    if let Some(rule) = rule(rule_id) {
        ui.collapsing(
            format!("{} · {} · Help", rule.origin, rule.severity),
            |ui| help(ui, rule),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rule_filters_stay_advisory_and_round_trip_only_known_settings() -> Result<()> {
        let mut prefs = Settings::default();
        assert_eq!(RULES.len(), 34);
        assert!(prefs.accepts("project.reference"));
        assert!(!prefs.accepts("project.dynamic"));
        prefs.profile = Profile::Essential;
        assert!(!prefs.accepts("project.reference"));
        assert!(prefs.accepts("js.duplicate"));
        prefs.overrides.insert("project.dynamic".into(), true);
        assert!(prefs.accepts("project.dynamic"));
        prefs.hidden.insert("hint".into());
        assert!(!prefs.accepts("project.dynamic"));
        prefs.hidden.insert("JavaScript".into());
        assert!(!prefs.accepts("js.duplicate"));
        assert!(prefs.accepts("syntax"));
        let target = tempfile::tempdir()?;
        let path = target.path().join("checks");
        prefs.notice = "private text".to_string();
        preferences::write(&path, &serde_json::to_vec(&prefs)?)?;
        prefs.notice.clear();
        assert!(Settings::load(&path).unwrap() == prefs);
        prefs.hidden.insert("unknown".into());
        preferences::write(&path, &serde_json::to_vec(&prefs)?)?;
        assert!(Settings::load(&path).is_none());
        Ok(())
    }
}
