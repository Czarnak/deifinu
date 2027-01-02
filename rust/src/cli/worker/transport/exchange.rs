//! One in-flight call per worker. The same stdout reader spans the ordinary
//! deadline and cancel grace so a late answer cannot be lost between waits.
use super::{BROKEN, Body, Fault, LIMIT, Packet, Pipes, Reply, wire};
use serde_json::Value;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

struct Deadline<'a> {
    start: Instant,
    timeout: Duration,
    cancelled: &'a dyn Fn() -> bool,
}

impl<'a> Deadline<'a> {
    fn new(timeout: Duration, cancelled: &'a dyn Fn() -> bool) -> Self {
        Self {
            start: Instant::now(),
            timeout,
            cancelled,
        }
    }

    fn remaining(&self) -> Result<Duration, Fault> {
        let remaining = self.timeout.saturating_sub(self.start.elapsed());
        if (self.cancelled)() || remaining.is_zero() {
            Err(Fault::Interrupted { stopped: true })
        } else {
            Ok(remaining)
        }
    }

    fn receive<T>(&self, channel: &Receiver<T>) -> Result<T, Fault> {
        loop {
            let wait = self.remaining()?.min(Duration::from_millis(40));
            match channel.recv_timeout(wait) {
                Ok(item) => return Ok(item),
                Err(RecvTimeoutError::Disconnected) => return Err(Fault::Crash(BROKEN)),
                Err(RecvTimeoutError::Timeout) => continue,
            }
        }
    }
}

impl Pipes {
    fn write(&self, line: Vec<u8>, deadline: &Deadline<'_>) -> Result<(), Fault> {
        let (flushed, acknowledgement) = mpsc::sync_channel(1);
        deadline.remaining()?;
        self.input
            .try_send(Packet { line, flushed })
            .map_err(|_| Fault::Crash(BROKEN))?;
        deadline.receive(&acknowledgement)
    }

    fn answer(
        &self,
        id: &str,
        deadline: &Deadline<'_>,
        progress: &mut dyn FnMut(&Value),
    ) -> Result<Reply, Fault> {
        loop {
            let message = deadline.receive(&self.output)??;
            if message.id != id {
                return Err(Fault::Protocol(format!(
                    "The worker answered with id '{}' but id '{id}' was expected.",
                    message.id
                )));
            }
            match message.body {
                Body::Progress(data) => progress(&data),
                Body::Final(reply) => return Ok(reply),
            }
        }
    }

    pub(super) fn exchange(
        &mut self,
        operation: &str,
        payload: Value,
        timeout: Duration,
        progress: &mut dyn FnMut(&Value),
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Reply, Fault> {
        let deadline = Deadline::new(timeout, cancelled);
        self.sequence += 1;
        let id = self.sequence.to_string();
        let line = wire::request(&id, operation, &payload, LIMIT)?;
        drop(payload);
        // Never replay a possibly written mutation. Until the write has
        // flushed, even a cancel could be appended to an incomplete line.
        self.write(line, &deadline)?;
        match self.answer(&id, &deadline, progress) {
            // A console cancellation may arrive while the final packet is
            // being received. The answer is consumed, so no cancel is due.
            Ok(_) if cancelled() => return Err(Fault::Interrupted { stopped: false }),
            Err(Fault::Interrupted { .. }) => {}
            outcome => return outcome,
        }

        let grace = Deadline::new(self.grace, &|| false);
        let late = self
            .write(wire::cancel(&id), &grace)
            .and_then(|_| self.answer(&id, &grace, &mut |_| {}));
        match late {
            Ok(success @ Reply::Success(_)) if !cancelled() => Ok(success),
            Ok(_) => Err(Fault::Interrupted { stopped: false }),
            Err(_) => Err(Fault::Interrupted { stopped: true }),
        }
    }
}
