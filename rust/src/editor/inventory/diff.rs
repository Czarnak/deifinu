use super::*;

impl Project {
    pub fn diff(&self, selector: Option<&str>) -> Result<Vec<Value>> {
        let selected = selector.map(|s| self.screen(s)).transpose()?;
        let mut baseline = BTreeMap::new();
        let mut paths = BTreeMap::new();
        for entry in &self.view.state.baseline {
            let key = crate::ordinal_path_key(&entry.path);
            paths.insert(key.clone(), entry.path.as_str());
            baseline.insert(key, entry);
        }
        // A path differing only in case is one file. Report the spelling in
        // the current manifest but read the original using its own spelling.
        for path in self.sources() {
            paths.insert(crate::ordinal_path_key(path), path.as_str());
        }
        let mut paths: Vec<_> = paths.into_iter().collect();
        paths.sort_unstable_by(|(_, a), (_, b)| a.encode_utf16().cmp(b.encode_utf16()));
        let mut result = Vec::new();
        for (key, path) in paths {
            if selected.is_some_and(|s| !s.contains(path)) {
                continue;
            }
            let original = baseline.get(&key);
            let before = original.map(|entry| entry.hash.as_str());
            let baseline_path = original.map(|entry| format!("{BASELINE}{}", entry.path));
            if let (Some(stamp), Some(file)) = (before, &baseline_path) {
                let version = self
                    .files()
                    .get(file)
                    .with_context(|| format!("Missing project file '{file}'."))?;
                ensure!(
                    version.version.eq_ignore_ascii_case(stamp),
                    Problem(
                        "baseline_changed",
                        format!("The original snapshot for '{path}' was modified.")
                    )
                );
            }
            let after = self
                .files()
                .get(path)
                .filter(|_| self.sources().contains(path))
                .map(|file| file.version.to_ascii_lowercase());
            let status = match (before, after.as_deref()) {
                (Some(a), Some(b)) if a.eq_ignore_ascii_case(b) => continue,
                (None, None) => continue,
                (None, Some(_)) => "added",
                (Some(_), None) => "removed",
                (Some(_), Some(_)) => "modified",
            };
            let lines = if let Some(file) = baseline_path
                && after.is_some()
                && path.to_ascii_lowercase().ends_with(".hmi.yml")
            {
                diff_lines(text(&self.read(&file)?)?, text(&self.read(path)?)?)
            } else {
                Value::Null
            };
            result.push(json!({"path":path,"status":status,"beforeHash":before,"afterHash":after,"lines":lines}));
        }
        Ok(result)
    }
}

pub(super) fn diff_lines(before: &str, after: &str) -> Value {
    fn normalize(text: &str) -> String {
        text.replace("\r\n", "\n")
            .replace(['\r', '\u{c}', '\u{85}', '\u{2028}', '\u{2029}'], "\n")
    }
    let before = normalize(before);
    let after = normalize(after);
    let old = before.split('\n');
    let new = after.split('\n');
    let start = old
        .clone()
        .zip(new.clone())
        .take_while(|(a, b)| a == b)
        .count();
    let old_count = old.clone().count() - start;
    let new_count = new.clone().count() - start;
    let suffix = old
        .rev()
        .zip(new.rev())
        .take(old_count.min(new_count))
        .take_while(|(a, b)| a == b)
        .count();
    let mut truncated = old_count.max(new_count) - suffix > 100;
    let mut clip = |source: &str, count: usize| {
        source
            .split('\n')
            .skip(start)
            .take((count - suffix).min(100))
            .map(|line| {
                // String.Length and slicing in the managed CLI count UTF-16
                // units. Its JSON writer replaces a lone high surrogate.
                let mut chars = line.encode_utf16();
                let units: Vec<_> = chars.by_ref().take(400).collect();
                truncated |= chars.next().is_some();
                String::from_utf16_lossy(&units)
            })
            .collect::<Vec<_>>()
    };
    json!({"firstLine":start+1,"before":clip(&before, old_count),"after":clip(&after,new_count),"truncated":truncated})
}
