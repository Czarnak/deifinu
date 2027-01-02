use super::*;
use std::env;
use std::fs::{self, File};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::process::CommandExt;
use std::process::Command;
use std::time::Instant;

const CHILD: &str = "render::process::tests::renderer_child";

// Run a single test in this executable as a stand-in for the adjacent renderer.
// The extra exact test filters carry arguments without changing the environment.
#[test]
fn renderer_child() -> io::Result<()> {
    let mut args = env::args_os().skip_while(|arg| arg != CHILD).skip(1);
    let (Some(mode), Some(folder)) = (args.next(), args.next()) else {
        return Ok(());
    };
    if !matches!(
        mode.to_str(),
        Some("tree" | "leaf" | "ok" | "fail" | "exit-ok" | "exit-fail")
    ) {
        return Ok(());
    }
    let folder = Path::new(&folder);
    assert_eq!(env::current_dir()?, env::current_exe()?.parent().unwrap());
    if matches!(mode.to_str(), Some("tree" | "exit-ok" | "exit-fail")) {
        let mut child = Command::new(env::current_exe()?)
            .args(["--exact", CHILD, "leaf"])
            .arg(folder)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()?;
        if mode != "tree" {
            wait_ready(folder)?;
            std::process::exit(if mode == "exit-ok" { 0 } else { 5 });
        }
        child.wait()?;
    } else if mode == "leaf" {
        let _held = File::options()
            .write(true)
            .create_new(true)
            .share_mode(0)
            .open(folder.join("held"))?;
        fs::write(folder.join("starting"), std::process::id().to_string())?;
        fs::rename(folder.join("starting"), folder.join("ready"))?;
        std::thread::sleep(Duration::from_secs(30));
    } else {
        fs::write(folder.join("received"), mode.to_string_lossy().as_bytes())?;
        if mode == "fail" {
            std::process::exit(5);
        }
    }
    Ok(())
}

fn fixture(mode: &str, folder: &Path) -> io::Result<Renderer> {
    Renderer::start(
        &env::current_exe()?,
        &[
            OsStr::new("--exact"),
            OsStr::new(CHILD),
            OsStr::new(mode),
            folder.as_os_str(),
        ],
    )
}

#[test]
fn renderer_receives_a_single_unicode_path_and_reports_its_exit_status() -> io::Result<()> {
    let temp = tempfile::Builder::new()
        .prefix("Snímek & obraz ")
        .tempdir()?;
    for (mode, outcome) in [("ok", Outcome::Success), ("fail", Outcome::Failed)] {
        assert_eq!(
            fixture(mode, temp.path())?.wait(Duration::from_secs(10))?,
            outcome
        );
        assert_eq!(fs::read_to_string(temp.path().join("received"))?, mode);
    }
    Ok(())
}

fn running(mode: &str, folder: &Path) -> io::Result<Renderer> {
    let renderer = fixture(mode, folder)?;
    wait_ready(folder)?;
    Ok(renderer)
}

fn wait_ready(folder: &Path) -> io::Result<()> {
    let start = Instant::now();
    while !folder.join("ready").try_exists()? {
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "fixture did not start"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    Ok(())
}

fn leaf_process(renderer: &Renderer, folder: &Path) -> io::Result<OwnedHandle> {
    let pid = fs::read_to_string(folder.join("ready"))?.parse().unwrap();
    Ok(job_member(&renderer.job, pid)?.expect("fixture child left the job"))
}

fn assert_exited(process: &OwnedHandle) {
    // SAFETY: the test holds the handle through this nonblocking state check.
    let state = unsafe { WaitForSingleObject(process.as_raw_handle(), 0) };
    assert_eq!(state, WAIT_OBJECT_0, "renderer descendant still active");
}

#[test]
fn closing_the_last_job_handle_alone_terminates_the_renderer() -> io::Result<()> {
    let temp = tempfile::tempdir()?;
    let Renderer { job, process } = running("leaf", temp.path())?;
    drop(job);
    // SAFETY: the process handle remains valid after closing the job.
    let result = unsafe { WaitForSingleObject(process.as_raw_handle(), 5_000) };
    assert_eq!(result, WAIT_OBJECT_0);
    fs::remove_file(temp.path().join("held"))?;
    Ok(())
}

#[test]
fn timeout_stops_the_renderer_and_releases_a_descendants_open_file() -> io::Result<()> {
    let temp = tempfile::tempdir()?;
    let renderer = running("tree", temp.path())?;
    let leaf = leaf_process(&renderer, temp.path())?;
    let held = temp.path().join("held");
    assert!(File::open(&held).is_err());
    assert_eq!(renderer.wait(Duration::ZERO)?, Outcome::TimedOut);
    assert_exited(&leaf);
    fs::remove_file(held)?;
    Ok(())
}

#[test]
fn renderer_exit_drains_descendants_before_returning_its_status() -> io::Result<()> {
    for (mode, outcome) in [
        ("exit-ok", Outcome::Success),
        ("exit-fail", Outcome::Failed),
    ] {
        let temp = tempfile::tempdir()?;
        let renderer = running(mode, temp.path())?;
        let leaf = leaf_process(&renderer, temp.path())?;
        // Keep the job open so kill-on-close cannot mask missing explicit cleanup.
        let _job = renderer.job.try_clone()?;
        let held = temp.path().join("held");
        assert!(File::open(&held).is_err());
        assert_eq!(renderer.wait(Duration::from_secs(10))?, outcome);
        assert_exited(&leaf);
        fs::remove_file(held)?;
    }
    Ok(())
}

#[test]
fn launch_rejects_malformed_paths_and_does_not_fall_back_to_search() -> io::Result<()> {
    let temp = tempfile::tempdir()?;
    let missing = temp.path().join("Deifinu.exe");
    assert_eq!(
        run(&missing, temp.path(), Duration::ZERO)
            .unwrap_err()
            .kind(),
        io::ErrorKind::NotFound
    );
    for bad in ["bad\0path", "bad\"path"] {
        assert_eq!(
            run(&env::current_exe()?, Path::new(bad), Duration::ZERO)
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidInput
        );
    }
    Ok(())
}
