//! Local theme and script advice settings. Keep projects, input values, script approvals,
//! window titles and other egui state out of the user's preferences.
use super::*;
use std::io::{Read, Write};

pub(super) fn settings() -> Result<PathBuf> {
    let get = |name| {
        std::env::var_os(name)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    };
    #[cfg(windows)]
    let base = get("LOCALAPPDATA");
    #[cfg(target_os = "macos")]
    let base = get("HOME").map(|p| p.join("Library/Application Support"));
    #[cfg(not(any(windows, target_os = "macos")))]
    let base = get("XDG_CONFIG_HOME").or_else(|| get("HOME").map(|p| p.join(".config")));
    Ok(base
        .context("No local settings folder.")?
        .join("Deifinu")
        .join("native-theme"))
}

fn read(path: &Path) -> Option<bool> {
    let folder = path.parent()?;
    if !folder.symlink_metadata().ok()?.is_dir() || !path.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let mut name = String::new();
    std::fs::File::open(path)
        .ok()?
        .take(16)
        .read_to_string(&mut name)
        .ok()?;
    match name.as_str() {
        "light" => Some(false),
        "dark" => Some(true),
        _ => None,
    }
}

fn save(path: &Path, dark: Option<bool>) -> Result<()> {
    write(
        path,
        match dark {
            Some(true) => b"dark",
            Some(false) => b"light",
            None => b"system",
        },
    )
}

pub(super) fn write(path: &Path, bytes: &[u8]) -> Result<()> {
    let folder = path.parent().context("No settings directory.")?;
    std::fs::create_dir_all(folder)?;
    anyhow::ensure!(
        folder.symlink_metadata()?.is_dir(),
        "Unexpected settings directory."
    );
    if path.try_exists()? {
        anyhow::ensure!(
            path.symlink_metadata()?.is_file(),
            "Unexpected settings file."
        );
    }
    let mut next = tempfile::NamedTempFile::new_in(folder)?;
    next.write_all(bytes)?;
    next.persist(path)?;
    Ok(())
}

fn system_dark(ctx: &egui::Context) -> bool {
    ctx.system_theme() == Some(egui::Theme::Dark)
}

impl Desk {
    pub(super) fn restore_theme(&mut self, ctx: &egui::Context) {
        let saved = settings().ok().and_then(|path| read(&path));
        self.view.system_theme = saved.is_none();
        self.view.dark = saved.unwrap_or_else(|| system_dark(ctx));
        apply_theme(ctx, self.view.dark);
    }

    pub(super) fn follow_system_theme(&mut self, ctx: &egui::Context) {
        if self.view.system_theme && self.view.dark != system_dark(ctx) {
            self.view.dark = system_dark(ctx);
            apply_theme(ctx, self.view.dark);
        }
    }

    pub(super) fn theme_menu(&mut self, ui: &mut egui::Ui) {
        let mut choice = (!self.view.system_theme).then_some(self.view.dark);
        let old = choice;
        ui.menu_button("Theme", |ui| {
            ui.selectable_value(&mut choice, None, "System");
            ui.selectable_value(&mut choice, Some(false), "Light");
            ui.selectable_value(&mut choice, Some(true), "Dark");
        });
        if old != choice {
            self.view.system_theme = choice.is_none();
            self.view.dark = choice.unwrap_or_else(|| system_dark(ui.ctx()));
            apply_theme(ui.ctx(), self.view.dark);
            if settings().and_then(|path| save(&path, choice)).is_err() {
                self.status =
                    "Theme changed for this session. Could not save the preference.".to_owned();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_known_theme_is_reloaded_and_no_document_data_is_saved() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("settings/native-theme");
        assert!(read(&path).is_none());
        for theme in [Some(false), Some(true), None] {
            save(&path, theme)?;
            assert_eq!(read(&path), theme);
            assert!(std::fs::read(&path)?.len() <= 6);
        }
        std::fs::write(&path, "dark\nanything")?;
        assert_eq!(read(&path), None);
        Ok(())
    }
    #[cfg(unix)]
    #[test]
    fn linked_theme_preferences_never_read_or_replace_their_target() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let target = dir.path().join("other");
        let path = dir.path().join("native-theme");
        std::fs::write(&target, "dark")?;
        std::os::unix::fs::symlink(&target, &path)?;
        assert_eq!(read(&path), None);
        assert!(save(&path, Some(false)).is_err());
        assert_eq!(std::fs::read_to_string(&target)?, "dark");
        Ok(())
    }
}
