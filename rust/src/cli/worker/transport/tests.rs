use super::*;
use serde_json::json;
use std::cell::Cell;
use std::io::Cursor;

fn frame(value: Value) -> Result<Message, Fault> {
    let line = format!("{value}\r\n");
    wire::read(&mut Cursor::new(line.as_bytes()), LIMIT)
}

fn fake() -> (Pipes, Receiver<Packet>, SyncSender<Result<Message, Fault>>) {
    let (input, writes) = mpsc::sync_channel(1);
    let (responses, output) = mpsc::sync_channel(4);
    let pipes = Pipes {
        input,
        output,
        sequence: 0,
        grace: Duration::from_secs(2),
    };
    (pipes, writes, responses)
}

fn accept(writes: &Receiver<Packet>) -> Value {
    let packet = writes.recv_timeout(Duration::from_secs(2)).unwrap();
    assert_eq!(packet.line.last(), Some(&b'\n'));
    let request = serde_json::from_slice(&packet.line).unwrap();
    packet.flushed.send(()).unwrap();
    request
}

#[test]
fn request_and_response_limits_include_exact_framing_and_validate_envelopes() {
    let args = json!({"message":"a\nb"});
    let bytes = wire::request("1", "ping", &args, LIMIT).unwrap();
    assert_eq!(bytes.iter().filter(|&&b| b == b'\n').count(), 1);
    assert!(wire::request("1", "ping", &args, bytes.len() - 2).is_err());
    let valid = br#"{"id":"1","ok":true,"result":{}}"#;
    let mut full = valid.to_vec();
    full.extend_from_slice(b"\r\n");
    assert!(wire::read(&mut Cursor::new(&full), valid.len()).is_ok());
    assert!(wire::read(&mut Cursor::new(&full), valid.len() - 1).is_err());
    assert!(wire::read(&mut Cursor::new(valid), LIMIT).is_err());
    assert!(frame(json!({"id":"1","ok":true,"result":{},"error":null})).is_ok());
    assert!(
        frame(json!({"id":"1","ok":false,"result":null,"error":{"code":"bad","message":"error"}}))
            .is_ok()
    );
    assert!(matches!(
        wire::read(&mut Cursor::new([]), LIMIT),
        Err(Fault::Crash(_))
    ));
    for bad in [
        json!([]),
        json!({"id":1,"ok":true,"result":{}}),
        json!({"id":"1","ok":true}),
        json!({"id":"1","ok":true,"result":null}),
        json!({"id":"1","ok":"false"}),
        json!({"id":"1","ok":false,"error":{"code":"bad"}}),
        json!({"id":"1","ok":true,"result":{"saved":true},"error":{"code":"session_lost","message":"lost"}}),
        json!({"id":"1","ok":false,"result":{},"error":{"code":"session_lost","message":"lost"}}),
        json!({"id":"1","progress":{"done":1},"ok":true,"result":{"saved":true}}),
        json!({"id":"1","progress":"late"}),
        json!({"id":"1","progress":{"done":"1"}}),
        json!({"id":"1","progress":{"total":2147483648_u64}}),
    ] {
        assert!(matches!(frame(bad), Err(Fault::Protocol(_))));
    }
}

#[test]
fn incoming_json_cannot_disguise_a_token_or_repeat_a_field() {
    // Keep the wire bytes literal. Building these packets through Value
    // could normalize duplicate keys before the decoder sees them.
    for line in [
        r#"["1",true,{}]"#,
        r#"{"id":{"$serde_json::private::RawValue":"\"1\""},"ok":true,"result":{"portals":[]}}"#,
        r#"{"id":"1","ok":{"$serde_json::private::RawValue":"true"},"result":{}}"#,
        r#"{"id":"1","ok":true,"result":{"portals":[{"pid":{"$serde_json::private::RawValue":"42"}}]}}"#,
        r#"{"id":"1","ok":true,"result":{"\u0024serde_json::private::RawValue":"{}"}}"#,
        r#"{"id":"1","progress":{"done":{"$serde_json::private::RawValue":"1"}}}"#,
        r#"{"id":"1","ok":false,"error":{"code":{"$serde_json::private::RawValue":"\"cancelled\""},"message":"stop"}}"#,
        r#"{"id":"2","id":"1","ok":true,"result":{}}"#,
        r#"{"id":"2","\u0069d":"1","ok":true,"result":{}}"#,
        r#"{"id":"1","ok":false,"ok":true,"result":{}}"#,
        r#"{"id":"1","ok":true,"result":{"portals":[{"pid":0,"pid":42}]}}"#,
    ] {
        let frame = format!("{line}\n");
        assert!(
            matches!(
                wire::read(&mut Cursor::new(frame.as_bytes()), LIMIT),
                Err(Fault::Protocol(_))
            ),
            "{line}"
        );
    }
    let data =
        json!({"portals":[{"pid":42,"other":[null,true,-1,1.5,"$serde_json::private::RawValue"]}]});
    let reply = frame(json!({"id":"1","ok":true,"result":data})).unwrap();
    assert!(matches!(reply.body, Body::Final(Reply::Success(value)) if value == data));
}

#[test]
fn one_connection_correlates_progress_results_and_remote_failures() {
    let (mut pipes, writes, responses) = fake();
    let worker = thread::spawn(move || {
        assert_eq!(
            accept(&writes),
            json!({"id":"1","method":"ping","params":null})
        );
        responses
            .send(frame(
                json!({"id":"1","progress":{"done":3,"total":null,"message":"Ready"}}),
            ))
            .unwrap();
        responses
            .send(frame(json!({"id":"1","ok":true,"result":{"answer":42}})))
            .unwrap();
        assert_eq!(accept(&writes)["id"], "2");
        responses.send(frame(json!({"id":"2","ok":false,"error":{"code":"not_attached","message":"Attach first."}}))).unwrap();
        assert_eq!(accept(&writes)["id"], "3");
        responses
            .send(frame(json!({"id":"2","ok":true,"result":{}})))
            .unwrap();
    });
    let mut seen = Vec::new();
    let timeout = Duration::from_secs(2);
    let reply = pipes
        .exchange(
            "ping",
            Value::Null,
            timeout,
            &mut |v| seen.push(v.clone()),
            &|| false,
        )
        .unwrap();
    assert!(matches!(reply, Reply::Success(v) if v["answer"] == 42));
    assert_eq!(seen, [json!({"done":3,"total":null,"message":"Ready"})]);
    let remote = pipes
        .exchange("read", json!({}), timeout, &mut |_| {}, &|| false)
        .unwrap();
    assert!(
        matches!(remote, Reply::Remote(code, message) if code == "not_attached" && message == "Attach first.")
    );
    let wrong = pipes.exchange("read", json!({}), timeout, &mut |_| {}, &|| false);
    assert!(
        matches!(wrong, Err(Fault::Protocol(message)) if message.contains("id '3' was expected"))
    );
    worker.join().unwrap();
}

#[test]
fn late_success_can_win_a_timeout_but_never_overrides_user_cancellation() {
    for cancel in [false, true] {
        let (mut pipes, writes, responses) = fake();
        let worker = thread::spawn(move || {
            assert_eq!(accept(&writes)["id"], "1");
            responses
                .send(frame(json!({"id":"1","progress":{"done":1}})))
                .unwrap();
            assert_eq!(
                accept(&writes),
                json!({"method":"cancel","params":{"id":"1"}})
            );
            responses
                .send(frame(json!({"id":"1","progress":{"done":2}})))
                .unwrap();
            responses
                .send(frame(
                    json!({"id":"1","ok":true,"result":{"completed":true}}),
                ))
                .unwrap();
        });
        let requested = Cell::new(false);
        let mut count = 0;
        let result = pipes.exchange(
            "work",
            json!({}),
            Duration::from_millis(300),
            &mut |_| {
                count += 1;
                requested.set(cancel);
            },
            &|| requested.get(),
        );
        assert_eq!(count, 1);
        if cancel {
            assert!(matches!(result, Err(Fault::Interrupted { stopped: false })));
        } else {
            assert!(matches!(result, Ok(Reply::Success(v)) if v["completed"] == true));
        }
        worker.join().unwrap();
    }
}

#[test]
fn cooperative_cancel_finishes_the_request_before_the_next_id() {
    let (mut pipes, writes, responses) = fake();
    let worker = thread::spawn(move || {
        assert_eq!(accept(&writes)["id"], "1");
        responses
            .send(frame(json!({"id":"1","progress":{"done":1}})))
            .unwrap();
        assert_eq!(
            accept(&writes),
            json!({"method":"cancel","params":{"id":"1"}})
        );
        responses
            .send(frame(json!({"id":"1","ok":false,
            "error":{"code":"cancelled","message":"Cancelled."}})))
            .unwrap();
        assert_eq!(accept(&writes)["id"], "2");
        responses
            .send(frame(json!({"id":"2","ok":true,"result":{}})))
            .unwrap();
    });
    let cancel = Cell::new(false);
    let timeout = Duration::from_secs(2);
    let result = pipes.exchange(
        "work",
        Value::Null,
        timeout,
        &mut |_| cancel.set(true),
        &|| cancel.get(),
    );
    assert!(matches!(result, Err(Fault::Interrupted { stopped: false })));
    let result = pipes.exchange("ping", Value::Null, timeout, &mut |_| {}, &|| false);
    assert!(matches!(result, Ok(Reply::Success(_))));
    worker.join().unwrap();
}

#[test]
fn stalled_write_never_gets_a_cancel_or_retry_and_unanswered_cancel_stops() {
    let (mut pipes, writes, _responses) = fake();
    let result = pipes.exchange(
        "blocked",
        Value::Null,
        Duration::from_millis(25),
        &mut |_| {},
        &|| false,
    );
    assert!(matches!(result, Err(Fault::Interrupted { stopped: true })));
    assert_eq!(writes.try_iter().count(), 1);

    let (mut pipes, writes, responses) = fake();
    pipes.grace = Duration::from_millis(40);
    let worker = thread::spawn(move || {
        accept(&writes);
        responses
            .send(frame(json!({"id":"1","progress":{"done":1}})))
            .unwrap();
        assert_eq!(accept(&writes)["method"], "cancel");
    });
    let cancel = Cell::new(false);
    let result = pipes.exchange(
        "work",
        Value::Null,
        Duration::from_secs(2),
        &mut |_| cancel.set(true),
        &|| cancel.get(),
    );
    assert!(matches!(result, Err(Fault::Interrupted { stopped: true })));
    worker.join().unwrap();
}

#[test]
fn stderr_is_drained_even_for_long_lines_and_only_the_latest_twenty_are_kept() {
    let tail = Mutex::new(Tail::default());
    let mut bytes = vec![b'x'; 100_000];
    bytes.extend_from_slice(b"\n   \nfirst\n");
    for i in 1..=20 {
        bytes.extend_from_slice(format!(" line {i} \r\n").as_bytes());
    }
    drain_errors(Cursor::new(bytes), &tail);
    let tail = tail.lock().unwrap();
    assert!(tail.observed);
    assert_eq!(tail.lines.len(), 20);
    assert_eq!(tail.lines[0], "line 1");
    assert_eq!(tail.lines[19], "line 20");
}
