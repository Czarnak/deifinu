use super::*;
use serde_json::json;
use std::thread;

fn batch() -> Request {
    Request {
        batch: json!({"screen":"Main","operations":[]}),
        dry_run: true,
    }
}

fn exchange(
    root: &Path,
    server: &mut Server,
    token: &str,
    request: Request,
) -> Result<Option<Reply>> {
    let path = root.to_owned();
    let token = token.to_owned();
    let client = thread::spawn(move || send_with(&path, request, &token));
    let deadline = Instant::now() + Duration::from_secs(8);
    while !client.is_finished() {
        if let Some(pending) = server.poll()? {
            assert!(pending.request.dry_run);
            assert_eq!(pending.request.batch, batch().batch);
            pending.answer(Reply {
                hash: Some("a".repeat(64)),
                ..Default::default()
            });
        }
        ensure!(Instant::now() < deadline, "Live test did not finish");
        thread::sleep(Duration::from_millis(2));
    }
    Ok(client.join().unwrap().ok())
}

#[test]
fn link_authenticates_the_specific_open_project_and_pause_is_reversible() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let other = tempfile::tempdir()?;
    let mut server = Server::start(&root)?;
    let token = server.capability();
    assert!(server.listener.local_addr()?.ip().is_loopback());
    assert!(!token.contains(root.to_string_lossy().as_ref()));
    let unrelated = Binding::new(&root, server.binding.port)?.capability();
    assert!(exchange(&root, &mut server, &unrelated, batch())?.is_none());
    assert!(exchange(other.path(), &mut server, &token, batch())?.is_none());
    server.toggle_pause();
    let reply = exchange(&root, &mut server, &token, batch())?.unwrap();
    assert_eq!(reply.diagnostics[0]["code"], "live_link_paused");
    server.toggle_pause();
    let reply = exchange(&root, &mut server, &token, batch())?.unwrap();
    assert_eq!(reply.hash, Some("a".repeat(64)));
    assert!(reply.diagnostics.is_empty());
    assert_eq!(root.read_dir()?.count(), 0);
    Ok(())
}

#[test]
fn malformed_frames_editor_expiry_and_close_never_yield_work() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let mut server = Server::start(&root)?;
    let token = server.capability();
    let mut malformed = batch();
    malformed.batch["expectHash"] = json!("broken");
    let reply = exchange(&root, &mut server, &token, malformed)?.unwrap();
    assert_eq!(reply.diagnostics[0]["code"], "invalid_batch");
    let mut oversized = batch();
    oversized.batch["screen"] = json!("x".repeat(MAX_BYTES));
    assert!(exchange(&root, &mut server, &token, oversized)?.is_none());
    assert!(Binding::parse(&root, "localhost:2222.unused").is_err());
    assert!(Binding::parse(&root, "1234.short").is_err());
    server.expires = Instant::now();
    assert!(server.poll().is_err());
    drop(server);
    let mut fresh = Server::start(&root)?;
    assert_ne!(fresh.capability(), token);
    assert!(exchange(&root, &mut fresh, &token, batch())?.is_none());
    Ok(())
}

#[test]
fn a_pause_during_delivery_cancels_the_in_flight_request_even_after_resume() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let mut server = Server::start(&root)?;
    let token = server.capability();
    let client = thread::spawn(move || send_with(&root, batch(), &token));
    let deadline = Instant::now() + Duration::from_secs(8);
    while server.transfer.is_none() {
        assert!(server.poll()?.is_none());
        ensure!(Instant::now() < deadline, "Live request did not arrive");
        thread::sleep(Duration::from_millis(2));
    }
    server.toggle_pause();
    server.toggle_pause();
    while !client.is_finished() {
        assert!(server.poll()?.is_none());
        ensure!(
            Instant::now() < deadline,
            "Pause did not cancel pending request"
        );
        thread::sleep(Duration::from_millis(2));
    }
    let reply = client.join().unwrap()?;
    assert_eq!(reply.diagnostics[0]["code"], "live_link_paused");
    Ok(())
}
