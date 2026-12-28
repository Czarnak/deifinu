//! Unified expressions are a small, closed grammar. Compile to a bounded
//! postfix sequence so neither very long chains nor tag data become code.
use super::{Kind, display, integer_value, number};
use regex::Regex;
use serde_json::{Value, json};
use std::cmp::Ordering;
use std::sync::LazyLock;

const SOURCE_LIMIT: usize = 64 * 1024;
const TOKEN_LIMIT: usize = 2048;
const DEPTH_LIMIT: usize = 48;
const MAX_SAFE: f64 = 9_007_199_254_740_991.;

// Anchored at the cursor. A bad character can never be silently skipped.
static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i-u)\A(?:0x[0-9a-f]+|0b[01]+|0o[0-7]+|(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?|[a-z][a-z0-9_]*|[<>!=]=|[<>+*/^%(),-])"#).unwrap()
});
static QUOTED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\A(?:'(?:[^']|'')*'|"(?:[^"]|"")*"|@[^<>@]+<[^<>]+>@)"#).unwrap()
});

#[derive(Debug)]
enum Op {
    Literal(Value),
    Tag(String),
    Binary(String),
    Unary(String),
    Bits(String, u32),
}

pub(super) struct Program(Vec<Op>);

fn precedence(op: &str) -> Option<u8> {
    Some(match op {
        "OR" => 1,
        "XOR" => 2,
        "AND" => 3,
        "==" | "!=" => 4,
        ">" | ">=" | "<" | "<=" => 5,
        "+" | "-" => 6,
        "*" | "/" => 7,
        "^" | "%" => 8,
        _ => return None,
    })
}

struct Parser<'a> {
    source: &'a str,
    token: String,
    remaining: usize,
    ops: Vec<Op>,
}

impl Parser<'_> {
    fn advance(&mut self) -> Option<String> {
        self.remaining = self.remaining.checked_sub(1)?;
        let s = self.source.trim_start();
        let token = if s.is_empty() {
            String::new()
        } else if s.starts_with(['\'', '"', '@']) {
            let raw = QUOTED.find(s)?.as_str();
            self.source = &s[raw.len()..];
            raw.to_owned()
        } else {
            let raw = TOKEN.find(s)?.as_str();
            self.source = &s[raw.len()..];
            raw.to_ascii_uppercase()
        };
        Some(std::mem::replace(&mut self.token, token))
    }

    fn expect(&mut self, symbol: &str) -> Option<()> {
        (self.advance()? == symbol).then_some(())
    }

    fn binary(&mut self, minimum: u8, depth: usize) -> Option<()> {
        self.operand(depth)?;
        // All binary operators of a given rank are left associative, including ^.
        while let Some(rank) = precedence(&self.token).filter(|r| *r >= minimum) {
            let op = self.advance()?;
            self.binary(rank + 1, depth + 1)?;
            self.ops.push(Op::Binary(op));
        }
        Some(())
    }

    fn operand(&mut self, depth: usize) -> Option<()> {
        if depth >= DEPTH_LIMIT {
            return None;
        }
        let raw = self.advance()?;
        let instruction = match raw.as_str() {
            "(" => {
                self.binary(1, depth + 1)?;
                return self.expect(")");
            }
            "+" | "-" => {
                self.operand(depth + 1)?;
                Op::Unary(raw)
            }
            "NOT" => {
                self.expect("(")?;
                self.binary(1, depth + 1)?;
                self.expect(")")?;
                Op::Unary(raw)
            }
            "TRUE" | "FALSE" => Op::Literal(json!(raw == "TRUE")),
            s if s.starts_with('@') => Op::Tag(raw),
            s if s.starts_with('\'') && s.len() > 2 => {
                Op::Tag(s[1..s.len() - 1].replace("''", "'"))
            }
            s if s.starts_with('"') => {
                Op::Literal(Value::String(s[1..s.len() - 1].replace("\"\"", "\"")))
            }
            s if s.starts_with(|c: char| c.is_ascii_digit() || c == '.') => {
                let v = Value::String(s.to_owned());
                let value = if let Some(n) = integer_value(&v) {
                    integer(n)?
                } else {
                    if s.bytes().all(|b| b.is_ascii_digit()) {
                        return None;
                    }
                    finite(number(&v)?)?
                };
                Op::Literal(value)
            }
            _ => {
                let (name, width) = raw.split_at(raw.find(|c: char| c.is_ascii_digit())?);
                if !matches!(name, "AND" | "OR" | "XOR" | "SL" | "SR" | "NOT")
                    || !matches!(width, "8" | "16" | "32")
                {
                    return None;
                }
                self.expect("(")?;
                self.binary(1, depth + 1)?;
                if name != "NOT" {
                    self.expect(",")?;
                    self.binary(1, depth + 1)?;
                }
                self.expect(")")?;
                Op::Bits(name.into(), width.parse().ok()?)
            }
        };
        self.ops.push(instruction);
        Some(())
    }
}

pub(super) fn compile(source: &str) -> Option<Program> {
    if source.len() > SOURCE_LIMIT {
        return None;
    }
    let mut parser = Parser {
        source,
        token: String::new(),
        remaining: TOKEN_LIMIT,
        ops: vec![],
    };
    parser.advance()?;
    parser.binary(1, 0)?;
    parser.token.is_empty().then_some(Program(parser.ops))
}

/// Return the literal tag operands, in source order. Keep explicit @ references
/// intact for callers to resolve against the device and owning placement.
pub fn expression_tags(source: &str) -> Option<Vec<String>> {
    Some(
        compile(source)?
            .0
            .into_iter()
            .filter_map(|op| match op {
                Op::Tag(name) => Some(name),
                _ => None,
            })
            .collect(),
    )
}

fn integer(n: i128) -> Option<Value> {
    serde_json::Number::from_i128(n).map(Value::Number)
}

fn finite(n: f64) -> Option<Value> {
    if n.fract() == 0. && n.abs() <= MAX_SAFE {
        integer(n as i128)
    } else {
        serde_json::Number::from_f64(n).map(Value::Number)
    }
}

pub(super) fn truth(v: &Value) -> Option<bool> {
    Some(number(v)? != 0.)
}

fn exact(v: &Value) -> Option<i128> {
    // Rust casts saturate outside the i128 range. Such a float must
    // remain a float, otherwise distinct large exponents compare equal.
    if v.is_f64() && number(v)?.abs() >= i128::MAX as f64 {
        return None;
    }
    integer_value(v)
}

fn compare(a: &Value, b: &Value) -> Option<Ordering> {
    // Decimal integer strings, including unsigned 64-bit maxima, must
    // never go through f64 when compared to another integer.
    match (exact(a), exact(b)) {
        (Some(a), Some(b)) => Some(a.cmp(&b)),
        _ => number(a)?.partial_cmp(&number(b)?),
    }
}

fn binary(op: &str, a: &Value, b: &Value) -> Option<Value> {
    Some(match op {
        "AND" => json!(truth(a)? && truth(b)?),
        "OR" => json!(truth(a)? || truth(b)?),
        "XOR" => json!(truth(a)? != truth(b)?),
        "==" | "!=" => {
            let equal = if a.is_string() || b.is_string() {
                display(a) == display(b)
            } else {
                compare(a, b)?.is_eq()
            };
            json!(equal == (op == "=="))
        }
        "<" => json!(compare(a, b)?.is_lt()),
        ">" => json!(compare(a, b)?.is_gt()),
        "<=" => json!(compare(a, b)?.is_le()),
        ">=" => json!(compare(a, b)?.is_ge()),
        _ => {
            let (x, y) = (number(a)?, number(b)?);
            return finite(match op {
                "+" => x + y,
                "-" => x - y,
                "*" => x * y,
                "/" => x / y,
                "%" => x % y,
                "^" => x.powf(y),
                _ => return None,
            });
        }
    })
}

fn bits(op: &str, width: u32, stack: &mut Vec<Value>) -> Option<Value> {
    let mask = (1_u64 << width) - 1;
    let mut pop = || {
        let v = stack.pop()?;
        let i = exact(&v)
            .or_else(|| number(&v).map(|x| x.trunc().rem_euclid((mask + 1) as f64) as i128))?;
        Some(i as u64 & mask)
    };
    let b = if op == "NOT" { 0 } else { pop()? };
    let a = pop()?;
    let result = match op {
        "AND" => a & b,
        "OR" => a | b,
        "XOR" => a ^ b,
        "NOT" => !a,
        "SL" | "SR" if b >= u64::from(width) => 0,
        "SL" => a << b,
        "SR" => a >> b,
        _ => return None,
    };
    Some(json!(result & mask))
}

impl Program {
    pub(super) fn evaluate(self, read: &dyn Fn(&str) -> Option<(Value, Kind)>) -> Option<Value> {
        self.evaluate_with_budget(read, &mut (1024 * 1024))
    }

    pub(super) fn evaluate_with_budget(
        self,
        read: &dyn Fn(&str) -> Option<(Value, Kind)>,
        remaining: &mut usize,
    ) -> Option<Value> {
        let bare = self.0.len() == 1;
        let mut stack = vec![];
        for op in self.0 {
            let value = match op {
                Op::Literal(v) => v,
                Op::Tag(name) => {
                    let (v, kind) = read(&name)?;
                    if let Some(s) = v.as_str() {
                        *remaining = remaining.checked_sub(s.len())?;
                    } else if !v.is_number() && !v.is_boolean() {
                        return None;
                    }
                    if !bare && kind == Kind::Integer && v.is_string() {
                        integer(integer_value(&v)?)?
                    } else {
                        v
                    }
                }
                Op::Unary(op) => {
                    let v = stack.pop()?;
                    match op.as_str() {
                        "NOT" => json!(!truth(&v)?),
                        "+" | "-" => {
                            let negative = op == "-";
                            if let Some(n) = integer_value(&v).filter(|_| !v.is_f64()) {
                                integer(if negative { n.checked_neg()? } else { n })?
                            } else {
                                let v = number(&v)?;
                                finite(if negative { -v } else { v })?
                            }
                        }
                        _ => return None,
                    }
                }
                Op::Binary(op) => {
                    let b = stack.pop()?;
                    let a = stack.pop()?;
                    binary(&op, &a, &b)?
                }
                Op::Bits(op, width) => bits(&op, width, &mut stack)?,
            };
            stack.push(value);
        }
        stack.pop()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn evaluate(source: &str) -> Option<Value> {
        compile(source)?.evaluate(&|_| None)
    }

    #[test]
    fn unified_precedence_literals_and_bit_widths() {
        for (expr, expected) in [
            ("10 + 100 / 2", json!(60)),
            ("(10 + 100) / 2", json!(55)),
            ("10 * 2 < 50", json!(true)),
            ("2 * 10 % 3", json!(2)),
            ("2 ^ 3 ^ 2", json!(64)),
            ("0 OR -2 AND NOT(0)", json!(true)),
            ("(True or false) aNd false XoR true", json!(true)),
            ("TRUE == 1 AND FALSE != 1", json!(true)),
            ("1 <= 1 AND 2 >= 1 AND 2 > 1 AND 1 < 2", json!(true)),
            ("0b01 + 0o10 + 0x10", json!(25)),
            ("AND32(-1,512)", json!(512)),
            ("AND8(-1,257)", json!(1)),
            ("OR16(0x10000, 256)", json!(256)),
            ("XOR8(0xff, 1)", json!(254)),
            ("NOT32(0)", json!(4294967295u64)),
            ("SL8(0x81, 1)", json!(2)),
            ("SR32(0x80000000, 31)", json!(1)),
            ("SL32(1, 32)", json!(0)),
            ("AND16(SL16(1, 12), 0x1000)", json!(4096)),
            ("9007199254740993 != 9007199254740992", json!(true)),
            ("18446744073709551615 > 18446744073709551614", json!(true)),
            ("-9223372036854775808 < -9223372036854775807", json!(true)),
            ("+1e-1 * 5 + .5", json!(1)),
            ("1e100 < 1e200", json!(true)),
            (r#""A""B""#, json!("A\"B")),
            (r#""01" != 1"#, json!(true)),
        ] {
            assert_eq!(evaluate(expr), Some(expected), "{expr}");
        }
    }

    #[test]
    fn tag_data_is_never_substituted_and_only_integer_types_are_coerced() {
        let read = |key: &str| {
            Some(match key {
                "Bob's tag" => (json!("01"), Kind::Text),
                "Count" => (json!("01"), Kind::Integer),
                "High" => (json!("18446744073709551615"), Kind::Integer),
                "Text" => (json!("1 + 1"), Kind::Text),
                _ => return None,
            })
        };
        let eval = |source: &str| compile(source).and_then(|p| p.evaluate(&read));
        assert_eq!(
            eval("'Bob''s tag' != 1 AND 'Count' == 1"),
            Some(json!(true))
        );
        assert_eq!(eval("'Count'"), Some(json!("01")));
        assert_eq!(eval("AND8('High',255)"), Some(json!(255)));
        assert_eq!(eval("'Text'"), Some(json!("1 + 1")));
        assert_eq!(eval("'Text' * 2"), None);
        assert_eq!(eval("FALSE AND 'Missing'"), None);
    }

    #[test]
    fn malformed_nonfinite_and_excessive_inputs_leave_static_values() {
        for expr in [
            "NOT TRUE",
            "'A",
            "''",
            "@A<address>",
            "\"Status",
            "UNKNOWN('A')",
            "AND8(1)",
            "NOT16(1,2)",
            "TRUE FALSE",
            "5 / 0",
            "1e999",
            "1.2.3",
            "2 ^ 1e20",
            "2 * 'Unknown'",
            "SL64(1,1)",
            "'ok' ;",
            "",
        ] {
            assert_eq!(evaluate(expr), None, "{expr}");
        }
        assert!(compile(&"(".repeat(1000)).is_none());
        assert!(compile(&"0".repeat(SOURCE_LIMIT + 1)).is_none());
        assert!(compile(&"1+".repeat(TOKEN_LIMIT)).is_none());
    }
}
