//! Standalone, std-only test peer. It has no connection to Siemens software.
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::time::{Duration, Instant};
use std::{env, fs, thread};

fn main() -> io::Result<()> {
    let dir = PathBuf::from(env::var_os("DEIFINU_TEST_WORKER_EXCHANGE").expect("test harness"));
    fs::write(
        dir.join("executable"),
        env::current_exe()?.to_string_lossy().as_bytes(),
    )?;
    fs::write(
        dir.join("cwd"),
        env::current_dir()?.to_string_lossy().as_bytes(),
    )?;
    for (i, request) in io::stdin().lock().lines().enumerate() {
        fs::write(dir.join("request.tmp"), request?)?;
        fs::rename(dir.join("request.tmp"), dir.join(format!("request-{i}")))?;
        let reply = dir.join(format!("reply-{i}"));
        let start = Instant::now();
        while !reply.try_exists()? {
            if start.elapsed() > Duration::from_secs(10) {
                return Err(io::Error::other("test harness did not reply"));
            }
            thread::sleep(Duration::from_millis(5));
        }
        let line = fs::read_to_string(reply)?;
        if line.is_empty() {
            eprintln!("fixture stopped");
            break;
        }
        let mut stdout = io::stdout().lock();
        writeln!(stdout, "{line}")?;
        stdout.flush()?;
    }
    Ok(())
}
