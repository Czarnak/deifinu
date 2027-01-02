//! Each worker packet is one UTF-8 JSON object, terminated by a newline.
use super::{Body, Fault, Message, Reply};
use serde::de::{Error, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};
use std::fmt;
use std::io::{self, BufRead, Read, Write};

struct Bounded {
    bytes: Vec<u8>,
    limit: usize,
}

impl Write for Bounded {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if data.len() > self.limit - self.bytes.len() {
            return Err(io::Error::other("Oversized worker request."));
        }
        self.bytes.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(super) fn request(
    id: &str,
    method: &str,
    params: &Value,
    limit: usize,
) -> Result<Vec<u8>, Fault> {
    #[derive(Serialize)]
    struct Request<'a> {
        id: &'a str,
        method: &'a str,
        params: &'a Value,
    }
    let mut buffer = Bounded {
        bytes: Vec::new(),
        limit,
    };
    serde_json::to_writer(&mut buffer, &Request { id, method, params })
        .map_err(|_| Fault::Protocol("The worker request exceeds the 32 MiB line limit.".into()))?;
    buffer.bytes.push(b'\n');
    Ok(buffer.bytes)
}

pub(super) fn cancel(id: &str) -> Vec<u8> {
    let line = json!({"method":"cancel","params":{"id":id}});
    format!("{line}\n").into_bytes()
}

pub(super) fn read(input: &mut impl BufRead, limit: usize) -> Result<Message, Fault> {
    let mut line = Vec::new();
    let count = input
        .take(limit as u64 + 2)
        .read_until(b'\n', &mut line)
        .map_err(|_| Fault::Crash(super::BROKEN))?;
    if count == 0 {
        return Err(Fault::Crash("The worker exited without answering."));
    }
    if line.pop() != Some(b'\n') {
        return Err(invalid("The line is too large or incomplete."));
    }
    if line.last() == Some(&b'\r') {
        line.pop();
    }
    if line.len() > limit {
        return Err(invalid("The line is too large or incomplete."));
    }
    let bytes = line.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&line);
    let Incoming(mut value) =
        serde_json::from_slice(bytes).map_err(|_| invalid("The line is not valid JSON."))?;
    if !value.is_object() {
        return Err(invalid("The line is not a JSON object."));
    }
    let is_progress = value.get("progress").is_some();
    let id = value["id"]
        .as_str()
        .ok_or_else(|| {
            invalid(if is_progress {
                "A progress line needs a string \"id\"."
            } else {
                "A response needs a string \"id\"."
            })
        })?
        .to_owned();
    let body = if is_progress {
        if ["ok", "result", "error"]
            .iter()
            .any(|key| !value[*key].is_null())
        {
            return Err(invalid("Progress and final responses must be separate."));
        }
        Body::Progress(progress(&value["progress"])?)
    } else {
        Body::Final(answer(&mut value)?)
    };
    Ok(Message { id, body })
}

// With serde_json's raw_value feature, deserializing Value directly can
// reinterpret an object as a scalar. Read actual tokens at every depth,
// including opaque result payloads, and reject ambiguous fields in one pass.
struct Incoming(Value);

impl<'de> Deserialize<'de> for Incoming {
    fn deserialize<D: Deserializer<'de>>(reader: D) -> Result<Self, D::Error> {
        reader.deserialize_any(Tokens).map(Self)
    }
}

struct Tokens;

impl<'de> Visitor<'de> for Tokens {
    type Value = Value;

    fn expecting(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str("a JSON value")
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_bool<E>(self, value: bool) -> Result<Value, E> {
        Ok(Value::Bool(value))
    }

    fn visit_i64<E>(self, value: i64) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_u64<E>(self, value: u64) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_f64<E>(self, value: f64) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_str<E>(self, value: &str) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(Incoming(value)) = seq.next_element()? {
            items.push(value);
        }
        Ok(Value::Array(items))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut fields = serde_json::Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if key == "$serde_json::private::RawValue" || fields.contains_key(&key) {
                return Err(A::Error::custom("Invalid or duplicate worker field."));
            }
            let Incoming(value) = map.next_value()?;
            fields.insert(key, value);
        }
        Ok(Value::Object(fields))
    }
}

fn invalid(message: &str) -> Fault {
    Fault::Protocol(format!("The worker answer was not understood. {message}"))
}

fn progress(data: &Value) -> Result<Value, Fault> {
    if !data.is_object() {
        return Err(invalid("\"progress\" must be an object."));
    }
    let integer = |number: &Value| number.as_i64().is_some_and(|n| i32::try_from(n).is_ok());
    if !data.get("done").is_none_or(integer)
        || !(data["total"].is_null() || integer(&data["total"]))
        || !(data["message"].is_null() || data["message"].is_string())
    {
        return Err(invalid("Unexpected progress: invalid progress fields."));
    }
    Ok(json!({
        "done":data["done"].as_i64().unwrap_or_default(),
        "total":data["total"], "message":data["message"]
    }))
}

fn answer(value: &mut Value) -> Result<Reply, Fault> {
    match value["ok"].as_bool() {
        Some(true) if !value["error"].is_null() => Err(invalid(
            "A successful response cannot also report an error.",
        )),
        Some(false) if !value["result"].is_null() => {
            Err(invalid("A failed response cannot also report a result."))
        }
        Some(true) => {
            let result = value
                .get_mut("result")
                .ok_or_else(|| invalid("A successful response needs a \"result\"."))?;
            if !result.is_object() {
                return Err(Fault::Protocol("The result is not a JSON object.".into()));
            }
            Ok(Reply::Success(result.take()))
        }
        Some(false) => {
            let error = &value["error"];
            if !error.is_object() {
                return Err(invalid("A failed response needs an \"error\" object."));
            }
            let (Some(code), Some(message)) = (error["code"].as_str(), error["message"].as_str())
            else {
                return Err(invalid("An error needs a string \"code\" and \"message\"."));
            };
            Ok(Reply::Remote(code.to_owned(), message.to_owned()))
        }
        None => Err(invalid("A response needs a boolean \"ok\".")),
    }
}
