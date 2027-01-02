use anyhow::{Result, anyhow, bail, ensure};
use serde_json::{Map, Value};
use yaml_rust2::{
    parser::{Event, Parser},
    scanner::TScalarStyle,
};

/// Parse one SIMATIC SD mapping after the caller has checked file size and header.
/// All sources in a workspace share the same event budget.
pub fn parse(yaml: &str, remaining_events: &mut usize) -> Result<Value> {
    parse_with(yaml, remaining_events, scalar)
}

type ScalarReader = fn(&str, String, TScalarStyle) -> Value;

pub(crate) fn parse_with(
    yaml: &str,
    remaining_events: &mut usize,
    read_scalar: ScalarReader,
) -> Result<Value> {
    if let Some(offset) = yaml.find('\0') {
        bail!(
            "Invalid SIMATIC SD YAML at line {}.",
            1 + yaml[..offset].matches('\n').count()
        );
    }
    let mut reader = Reader {
        parser: Parser::new_from_str(yaml.trim_start_matches('\u{feff}')),
        remaining: remaining_events,
        line: 1,
        read_scalar,
    };
    const EXPECTED: &str = "Expected one YAML mapping document.";
    ensure!(
        reader.next()? == Event::StreamStart && reader.next()? == Event::DocumentStart,
        EXPECTED
    );
    let root = reader.next()?;
    ensure!(matches!(root, Event::MappingStart(..)), EXPECTED);
    let mapping = reader.value(root, "", 0)?;
    ensure!(
        reader.next()? == Event::DocumentEnd && reader.next()? == Event::StreamEnd,
        EXPECTED
    );
    Ok(mapping)
}

struct Reader<'a> {
    parser: Parser<std::str::Chars<'a>>,
    remaining: &'a mut usize,
    line: usize,
    read_scalar: ScalarReader,
}

impl Reader<'_> {
    fn next(&mut self) -> Result<Event> {
        // Scanner messages can contain project text. Keep only the line number.
        let (event, location) = self.parser.next_token().map_err(|error| {
            anyhow!("Invalid SIMATIC SD YAML at line {}.", error.marker().line())
        })?;
        self.line = location.line();
        ensure!(
            *self.remaining > 0,
            "SIMATIC SD workspace exceeds the 2,000,000 YAML event limit."
        );
        *self.remaining -= 1;
        Ok(event)
    }

    fn value(&mut self, event: Event, key: &str, depth: usize) -> Result<Value> {
        match event {
            Event::Scalar(text, style, ..) => Ok((self.read_scalar)(key, text, style)),
            Event::MappingStart(..) if depth < 100 => {
                let mut map = Map::new();
                loop {
                    match self.next()? {
                        Event::MappingEnd => return Ok(Value::Object(map)),
                        Event::Scalar(key, ..) if !map.contains_key(&key) => {
                            let next = self.next()?;
                            let value = self.value(next, &key, depth + 1)?;
                            map.insert(key, value);
                        }
                        _ => bail!("Invalid SIMATIC SD YAML at line {}.", self.line),
                    }
                }
            }
            Event::SequenceStart(..) if depth < 100 => {
                let mut items = Vec::new();
                loop {
                    let event = self.next()?;
                    if event == Event::SequenceEnd {
                        return Ok(Value::Array(items));
                    }
                    items.push(self.value(event, "", depth + 1)?);
                }
            }
            Event::Alias(_) => bail!("YAML aliases are unsupported."),
            _ => bail!("Invalid SIMATIC SD YAML at line {}.", self.line),
        }
    }
}

// SIMATIC retains exact spellings for quoted values, names and non-canonical
// numbers. Wider integers would lose precision on their way to the web viewer.
fn scalar(key: &str, text: String, style: TScalarStyle) -> Value {
    if style != TScalarStyle::Plain {
        return Value::String(text);
    }
    if text.is_empty() || text == "~" {
        return Value::Null;
    }
    if matches!(key, "Tag" | "ResourceList") {
        return Value::String(text);
    }
    if text.eq_ignore_ascii_case("null") {
        return Value::Null;
    }
    if text.eq_ignore_ascii_case("true") || text.eq_ignore_ascii_case("false") {
        return Value::Bool(text.eq_ignore_ascii_case("true"));
    }
    if let Ok(number @ -9_007_199_254_740_991..=9_007_199_254_740_991) = text.parse::<i64>()
        && number.to_string() == text
    {
        return number.into();
    }
    Value::String(text)
}
