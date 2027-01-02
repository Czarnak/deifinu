//! Match the desktop's compact System.Text.Json files. Array and member
//! order matter because the editor compares retained bytes across hosts.
use serde::Serialize;
use serde_json::ser::{CharEscape, CompactFormatter, Formatter};
use std::io::{self, Write};

struct Desktop;

impl Formatter for Desktop {
    fn write_string_fragment<W: Write + ?Sized>(
        &mut self,
        out: &mut W,
        text: &str,
    ) -> io::Result<()> {
        // serde has already split out quotes, backslashes and C0 controls.
        // Copy runs of ordinary ASCII together, including on size-limited writers.
        let mut start = 0;
        for (index, c) in text.char_indices() {
            if (' '..='~').contains(&c) && !matches!(c, '&' | '\'' | '+' | '<' | '>' | '\x60') {
                continue;
            }
            out.write_all(&text.as_bytes()[start..index])?;
            for unit in c.encode_utf16(&mut [0; 2]) {
                write!(out, "\\u{unit:04X}")?;
            }
            start = index + c.len_utf8();
        }
        out.write_all(&text.as_bytes()[start..])
    }

    fn write_char_escape<W: Write + ?Sized>(
        &mut self,
        out: &mut W,
        escape: CharEscape,
    ) -> io::Result<()> {
        match escape {
            CharEscape::Quote => out.write_all(br"\u0022"),
            CharEscape::AsciiControl(byte) => write!(out, "\\u{byte:04X}"),
            _ => CompactFormatter.write_char_escape(out, escape),
        }
    }

    fn write_f64<W: Write + ?Sized>(&mut self, out: &mut W, value: f64) -> io::Result<()> {
        if value == 0.0 || (1e-4..1e17).contains(&value.abs()) {
            return write!(out, "{value}");
        }
        let scientific = format!("{value:e}");
        let (digits, power) = scientific.split_once('e').expect("finite JSON number");
        let power: i32 = power.parse().expect("decimal exponent");
        write!(out, "{digits}E{power:+03}")
    }
}

pub(crate) fn write(writer: impl Write, value: &impl Serialize) -> serde_json::Result<()> {
    value.serialize(&mut serde_json::Serializer::with_formatter(writer, Desktop))
}

pub(crate) fn bytes(value: &impl Serialize) -> serde_json::Result<Vec<u8>> {
    let mut buffer = Vec::new();
    write(&mut buffer, value)?;
    Ok(buffer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn desktop_escapes_special_ascii_and_utf16_without_sorting() {
        let data = json!({"ζ":"Ā🚀\"", "a":"\\\t\n\u{001f}\u{007f}'&+<>§"});
        assert_eq!(
            bytes(&data).unwrap(),
            br#"{"\u03B6":"\u0100\uD83D\uDE80\u0022","a":"\\\t\n\u001F\u007F\u0027\u0026\u002B\u003C\u003E\u00A7"}"#
        );
    }

    #[test]
    fn geometry_uses_short_roundtrip_numbers_and_uppercase_exponents() {
        let data = json!([0.0, -0.0, 100.0, 1.25, 0.0001, 1.2e-5, 1e16, 1e17, 1e100]);
        assert_eq!(
            bytes(&data).unwrap(),
            b"[0,-0,100,1.25,0.0001,1.2E-05,10000000000000000,1E+17,1E+100]"
        );
    }
}
