//! Context contains unsaved changes. Inspect it only to warn about a possible
//! difference; never use its bytes to produce a Saved bundle.
use super::*;

pub(in crate::rdf) fn has_unsaved_context(saved: &Path, start: Instant) -> Result<bool> {
    let context = saved
        .parent()
        .context("Missing device directory.")?
        .join("Context");
    if !context.is_dir() || linked(&context.symlink_metadata()?) {
        return Ok(false);
    }
    let mut remaining = 128 * MIB as u64;
    let mut count = 0;
    let mut stack = vec![(context.clone(), 0)];
    while let Some((folder, depth)) = stack.pop() {
        unlinked(&folder)?;
        for entry in fs::read_dir(folder)? {
            check(start)?;
            let path = entry?.path();
            let metadata = path.symlink_metadata()?;
            if linked(&metadata) {
                continue;
            }
            if metadata.is_dir() {
                if depth < 8 {
                    stack.push((path, depth + 1));
                }
                continue;
            }
            count += 1;
            if count > 100_000 {
                return Ok(true);
            }
            let relative = path.strip_prefix(&context)?;
            if relative
                .as_os_str()
                .eq_ignore_ascii_case(Path::new("config").join("config.levelDelta").as_os_str())
            {
                continue;
            }
            let other = saved.join(relative);
            if metadata.len() > remaining / 2
                || !other.is_file()
                || unlinked(&other).is_err()
                || other.metadata()?.len() != metadata.len()
            {
                return Ok(true);
            }
            let current = fingerprint(&path, false, &mut remaining, start, None)?;
            let previous = fingerprint(&other, false, &mut remaining, start, None)?;
            if current.digest != previous.digest {
                return Ok(true);
            }
        }
    }
    Ok(false)
}
