//! Dependency discovery only. No project JavaScript executes during a scan.

/// Return direct Unified system calls. A computed or unsupported target is
/// reported as None so the viewer can request a manual screen selection.
pub fn script_targets(script: &str) -> Vec<(Option<String>, &'static str)> {
    let mut calls = Vec::new();
    let mut tokens = Tokens {
        rest: script,
        after_value: false,
    };
    let mut previous = "";
    while let Some(head) = tokens.next() {
        let mut call = tokens;
        if previous != "."
            && matches!(head, "UI" | "HMIRuntime")
            && (head == "UI" || call.take_token(".") && call.take_token("UI"))
            && call.take_token(".")
            && call.take_token("SysFct")
            && call.take_token(".")
        {
            match (call.next(), call.next()) {
                (Some("OpenScreenInPopup" | "OpenScreenInPopupAsync"), Some("(")) => {
                    calls.push((popup_target(call), "Pop-up"));
                }
                (Some("ChangeScreen" | "ChangeScreenAsync"), Some("(")) => {
                    calls.push((literal_target(call), "Screen change"));
                }
                _ => {}
            }
        }
        previous = head;
    }
    calls
}

fn popup_target(mut call: Tokens<'_>) -> Option<String> {
    // The window argument can itself contain calls, arrays or objects.
    let mut closers = Vec::new();
    for _ in 0..2048 {
        match call.next()? {
            "," if closers.is_empty() => return literal_target(call),
            "(" => closers.push(")"),
            "[" => closers.push("]"),
            "{" => closers.push("}"),
            token @ (")" | "]" | "}") if closers.pop()? != token => return None,
            _ => {}
        }
        if closers.len() > 64 {
            break;
        }
    }
    None
}

fn literal_target(mut call: Tokens<'_>) -> Option<String> {
    let quoted = call.next()?;
    if !quoted.starts_with(['\'', '"']) || !matches!(call.next()?, "," | ")") {
        return None;
    }
    let raw = &quoted[1..quoted.len() - 1];
    if raw.is_empty() {
        return None;
    }
    if !raw.contains('\\') {
        return Some(raw.to_owned());
    }
    let mut chars = raw.encode_utf16();
    let mut decoded = Vec::new();
    while let Some(c) = chars.next() {
        if c != 92 {
            decoded.push(c);
            continue;
        }
        let escape = chars.next()?;
        let digits = match char::from_u32(u32::from(escape))? {
            '\\' | '\'' | '"' => {
                decoded.push(escape);
                continue;
            }
            'u' => 4,
            'x' => 2,
            _ => return None,
        };
        let mut value = 0u16;
        for _ in 0..digits {
            let digit = char::from_u32(u32::from(chars.next()?))?.to_digit(16)?;
            value = value * 16 + digit as u16;
        }
        decoded.push(value);
    }
    String::from_utf16(&decoded).ok()
}

#[derive(Clone, Copy)]
struct Tokens<'a> {
    rest: &'a str,
    after_value: bool,
}

fn word(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '$')
}

impl<'a> Tokens<'a> {
    fn take_token(&mut self, token: &str) -> bool {
        self.next() == Some(token)
    }

    fn advance(&mut self) -> Option<char> {
        let mut chars = self.rest.chars();
        let ch = chars.next()?;
        self.rest = chars.as_str();
        Some(ch)
    }

    fn quoted(&mut self, quote: char) -> bool {
        while let Some(ch) = self.advance() {
            if ch == quote {
                return true;
            }
            if ch == '\\' {
                self.advance();
            }
        }
        false
    }

    fn skip_template(&mut self, depth: usize) {
        if depth == 32 {
            self.rest = "";
            return;
        }
        let mut braces = 0;
        while let Some(ch) = self.advance() {
            match ch {
                '\\' => {
                    self.advance();
                }
                '\x60' if braces == 0 => return,
                '$' if braces == 0 && self.rest.starts_with('{') => {
                    self.advance();
                    braces = 1;
                }
                _ if braces == 0 => {}
                '{' => braces += 1,
                '}' => braces -= 1,
                '\x60' => self.skip_template(depth + 1),
                '\'' | '"' => {
                    self.quoted(ch);
                }
                _ => {}
            }
        }
    }

    fn skip_regex(&mut self) -> bool {
        let mut class = false;
        let mut chars = self.rest.chars();
        while let Some(ch) = chars.next() {
            match ch {
                '\r' | '\n' => return false,
                '\\' => {
                    chars.next();
                }
                '[' => class = true,
                ']' => class = false,
                '/' if !class => {
                    self.rest = chars.as_str().trim_start_matches(char::is_alphabetic);
                    return true;
                }
                _ => {}
            }
        }
        false
    }

    fn next(&mut self) -> Option<&'a str> {
        loop {
            self.rest = self
                .rest
                .trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
            if self.rest.starts_with("//") {
                self.rest = self.rest.split_once(['\r', '\n'])?.1;
            } else if let Some(comment) = self.rest.strip_prefix("/*") {
                self.rest = comment.split_once("*/")?.1;
            } else {
                break;
            }
        }
        let before = self.rest;
        let first = self.advance()?;
        self.after_value = match first {
            '\'' | '"' => {
                if !self.quoted(first) {
                    return Some("");
                }
                true
            }
            '\x60' => {
                self.skip_template(0);
                true
            }
            '/' if !self.after_value && self.skip_regex() => true,
            c if word(c) => {
                self.rest = self.rest.trim_start_matches(word);
                !matches!(
                    &before[..before.len() - self.rest.len()],
                    "return" | "throw" | "case"
                )
            }
            ')' | ']' | '}' => true,
            _ => false,
        };
        Some(&before[..before.len() - self.rest.len()])
    }
}
