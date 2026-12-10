//! Minimal parser for Valve's text KeyValues (VDF/ACF) format (port of main/vdf.js).

use serde_json::{Map, Value};

const MAX_DEPTH: usize = 64;

struct Parser<'a> {
    s: &'a str,
    i: usize,
}

impl<'a> Parser<'a> {
    fn rest(&self) -> &'a str {
        &self.s[self.i..]
    }

    fn peek(&self) -> Option<char> {
        self.rest().chars().next()
    }

    fn next_char(&mut self) -> Option<char> {
        let c = self.peek()?;
        self.i += c.len_utf8();
        Some(c)
    }

    fn skip_ws(&mut self) {
        while let Some(c) = self.peek() {
            if matches!(c, ' ' | '\t' | '\n' | '\r' | '\u{feff}') {
                self.i += c.len_utf8();
            } else if self.rest().starts_with("//") {
                self.i += 2;
                while let Some(ch) = self.peek() {
                    if ch == '\n' {
                        break;
                    }
                    self.i += ch.len_utf8();
                }
            } else {
                break;
            }
        }
    }

    fn read_string(&mut self) -> String {
        let mut out = String::new();
        if self.peek() == Some('"') {
            self.i += 1;
            while let Some(c) = self.next_char() {
                if c == '"' {
                    return out;
                }
                if c == '\\' {
                    if let Some(n) = self.next_char() {
                        out.push(match n {
                            'n' => '\n',
                            't' => '\t',
                            other => other,
                        });
                    }
                } else {
                    out.push(c);
                }
            }
            return out;
        }
        let start = self.i;
        while let Some(c) = self.peek() {
            if c.is_whitespace() || matches!(c, '{' | '}' | '"') {
                break;
            }
            self.i += c.len_utf8();
        }
        self.s[start..self.i].to_string()
    }

    fn skip_conditional(&mut self) {
        self.skip_ws();
        if self.peek() == Some('[') {
            while let Some(c) = self.next_char() {
                if c == ']' {
                    break;
                }
            }
        }
    }

    fn read_object(&mut self, depth: usize) -> Value {
        let mut obj = Map::new();
        if depth >= MAX_DEPTH {
            // Drain until the matching closing brace so callers stay synchronized.
            let mut nest = 1usize;
            while let Some(c) = self.next_char() {
                match c {
                    '"' => {
                        while let Some(qc) = self.next_char() {
                            if qc == '\\' {
                                let _ = self.next_char();
                            } else if qc == '"' {
                                break;
                            }
                        }
                    }
                    '{' => nest += 1,
                    '}' => {
                        nest -= 1;
                        if nest == 0 {
                            break;
                        }
                    }
                    _ => {}
                }
            }
            return Value::Object(obj);
        }
        loop {
            self.skip_ws();
            match self.peek() {
                None => break,
                Some('}') => {
                    self.i += 1;
                    break;
                }
                _ => {}
            }
            let key = self.read_string();
            self.skip_ws();
            if self.peek() == Some('{') {
                self.i += 1;
                let v = self.read_object(depth + 1);
                obj.insert(key, v);
            } else {
                let v = self.read_string();
                obj.insert(key, Value::String(v));
                self.skip_conditional();
            }
        }
        Value::Object(obj)
    }
}

pub fn parse(text: &str) -> Value {
    Parser { s: text, i: 0 }.read_object(0)
}

/// Case-insensitive nested lookup: get_ci(&v, &["AppState", "name"]).
pub fn get_ci<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    let mut cur = v;
    for key in keys {
        let map = cur.as_object()?;
        let lower = key.to_lowercase();
        cur = map.iter().find(|(k, _)| k.to_lowercase() == lower).map(|(_, v)| v)?;
    }
    Some(cur)
}

/// get_ci for a string value.
pub fn str_ci<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a str> {
    get_ci(v, keys).and_then(|v| v.as_str())
}
