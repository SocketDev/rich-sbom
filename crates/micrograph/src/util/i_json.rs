use std::borrow::Cow;

use foldhash::HashSet;

use crate::work::{Done, Fail};

pub fn is_noncharacter(point: u32) -> bool {
    (0xFDD0..=0xFDEF).contains(&point) || point & 0xFFFE == 0xFFFE
}

/// Text holds no raw surrogates, only escaped ones.
pub fn has_lone_surrogate(bytes: &[u8]) -> bool {
    let (mut at, mut in_string) = (0, false);
    while at < bytes.len() {
        match (in_string, bytes[at]) {
            (_, b'"') => in_string = !in_string,
            (true, b'\\') => match unit(bytes, at) {
                Some(0xD800..=0xDBFF) => match unit(bytes, at + 6) {
                    Some(0xDC00..=0xDFFF) => at += 11,
                    _ => return true,
                },
                Some(0xDC00..=0xDFFF) => return true,
                Some(_) => at += 5,
                None => at += 1,
            },
            _ => {}
        }
        at += 1;
    }
    false
}

fn unit(bytes: &[u8], at: usize) -> Option<u32> {
    let digits = bytes.get(at..at + 6)?.strip_prefix(b"\\u")?;
    u32::from_str_radix(std::str::from_utf8(digits).ok()?, 16).ok()
}

/// The deepest a document nests: each array or object one deeper than what holds it, the
/// outermost at 1 (MicroSBOM §3).
pub const GRAPH_MAX_DEPTH: usize = 64;

pub fn nests_too_deep(json: &[u8]) -> bool {
    let (mut depth, mut in_string, mut escaped) = (0, false, false);
    for &byte in json {
        match (in_string, byte) {
            (true, _) if escaped => escaped = false,
            (true, b'\\') => escaped = true,
            (_, b'"') => in_string = !in_string,
            (false, b'[' | b'{') => {
                depth += 1;
                if depth > GRAPH_MAX_DEPTH {
                    return true;
                }
            }
            (false, b']' | b'}') => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    false
}

// Most records are small objects, so they scan their names rather than allocate a set.
const SCANNED: usize = 16;

// Arrays hold no names, so an object counts those open in it rather than
// keeping a frame each: memory follows object depth only.
struct Object<'a> {
    first: usize,
    arrays: usize,
    set: Option<Box<HashSet<Cow<'a, [u8]>>>>,
    name_next: bool,
}

/// The text, or the first thing in it that I-JSON (RFC 7493) refuses, in text order:
/// bytes that are not UTF-8, a lone surrogate or noncharacter (§2.1), a number
/// past binary64's range (§2.2's SHOULD NOT, required here) or a repeated member
/// name (§2.3); or nesting past `GRAPH_MAX_DEPTH`. Text that is no JSON may break
/// here before its parser fails.
pub(crate) fn i_json_text(json: &[u8]) -> Result<&str, String> {
    let Ok(text) = std::str::from_utf8(json) else {
        return Err("is not UTF-8".into());
    };
    let mut objects: Vec<Object> = Vec::new();
    let mut names: Vec<Cow<[u8]>> = Vec::new();
    let (mut at, mut depth) = (0, 0);
    while at < json.len() {
        let open = objects.last_mut().filter(|object| object.arrays == 0);
        match json[at] {
            b'{' | b'[' if depth == GRAPH_MAX_DEPTH => {
                return Err(format!("nests deeper than {GRAPH_MAX_DEPTH}"));
            }
            b'{' => {
                depth += 1;
                objects.push(Object {
                    first: names.len(),
                    arrays: 0,
                    set: None,
                    name_next: true,
                });
            }
            b'}' => {
                depth = depth.saturating_sub(1);
                if let Some(object) = objects.pop() {
                    names.truncate(object.first);
                }
            }
            b'[' => {
                depth += 1;
                if let Some(object) = objects.last_mut() {
                    object.arrays += 1;
                }
            }
            b']' => {
                depth = depth.saturating_sub(1);
                if let Some(object) = objects.last_mut() {
                    object.arrays = object.arrays.saturating_sub(1);
                }
            }
            byte @ (b',' | b':') => {
                if let Some(object) = open {
                    object.name_next = byte == b',';
                }
            }
            b'"' => {
                let (end, escaped) = match string_end(json, text, at + 1) {
                    Ok(Some(found)) => found,
                    Ok(None) => return Ok(text),
                    Err(problem) => return Err(problem),
                };
                if let Some(object) = open.filter(|object| object.name_next) {
                    let raw = &json[at + 1..end];
                    let name = if escaped {
                        let Some(name) = unescaped(raw) else {
                            return Ok(text);
                        };
                        Cow::Owned(name)
                    } else {
                        Cow::Borrowed(raw)
                    };
                    let members = &names[object.first..];
                    let repeated = match &mut object.set {
                        Some(set) => !set.insert(name.clone()),
                        None if members.len() < SCANNED => members.contains(&name),
                        None => {
                            let mut set: HashSet<_> = members.iter().cloned().collect();
                            let repeated = !set.insert(name.clone());
                            object.set = Some(Box::new(set));
                            repeated
                        }
                    };
                    if repeated {
                        let name = String::from_utf8_lossy(&name);
                        let Ok(name) = serde_json::to_string(&name) else {
                            return Ok(text);
                        };
                        return Err(format!("duplicate member {name}"));
                    }
                    if object.set.is_none() {
                        names.push(name);
                    }
                }
                at = end;
            }
            b'-' | b'0'..=b'9' => {
                let end = json[at..]
                    .iter()
                    .position(|byte| {
                        !matches!(byte, b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E')
                    })
                    .map_or(json.len(), |length| at + length);
                let token = &text[at..end];
                // Without an exponent, only more than 308 digits reach past binary64.
                if (token.len() > 308 || token.contains(['e', 'E']))
                    && token.parse::<f64>().is_ok_and(f64::is_infinite)
                {
                    return Err("has a number beyond binary64's range".into());
                }
                at = end - 1;
            }
            _ => {}
        }
        at += 1;
    }
    Ok(text)
}

/// The text, unless I-JSON refuses it.
pub(crate) fn text_break(json: &[u8]) -> Done<&str> {
    i_json_text(json).map_err(text_refused)
}

pub(crate) fn text_refused(problem: impl std::fmt::Display) -> Fail {
    Fail::Text(format!("Document text: {problem}"))
}

/// What `read` reads of the text, refused unless the text is one JSON value.
pub(crate) fn whole<'de, T>(
    text: &'de str,
    read: impl FnOnce(
        &mut serde_json::Deserializer<serde_json::de::StrRead<'de>>,
    ) -> serde_json::Result<T>,
) -> Done<T> {
    let mut deserializer = serde_json::Deserializer::from_str(text);
    read(&mut deserializer)
        .and_then(|value| deserializer.end().map(|()| value))
        .map_err(|problem| text_refused(format!("is no JSON: {problem}")))
}

// Where a string's closing quote is, and whether it has escapes; `None` for text
// that is no JSON.
fn string_end(json: &[u8], text: &str, mut at: usize) -> Result<Option<(usize, bool)>, String> {
    let mut escaped = false;
    loop {
        let Some(&byte) = json.get(at) else {
            return Ok(None);
        };
        match byte {
            b'"' => return Ok(Some((at, escaped))),
            b'\\' => {
                escaped = true;
                if json.get(at + 1) != Some(&b'u') {
                    at += 2;
                    continue;
                }
                let point = match unit(json, at) {
                    Some(high @ 0xD800..=0xDBFF) => match unit(json, at + 6) {
                        Some(low @ 0xDC00..=0xDFFF) => {
                            at += 6;
                            0x10000 + ((high - 0xD800) << 10) + (low - 0xDC00)
                        }
                        _ => return Err("has a lone surrogate".into()),
                    },
                    Some(0xDC00..=0xDFFF) => return Err("has a lone surrogate".into()),
                    Some(point) => point,
                    None => return Ok(None),
                };
                noncharacter(point)?;
                at += 6;
            }
            byte if byte < 0x80 => at += 1,
            _ => {
                let Some(char) = text.get(at..).and_then(|rest| rest.chars().next()) else {
                    return Ok(None);
                };
                noncharacter(char.into())?;
                at += char.len_utf8();
            }
        }
    }
}

/// A string's UTF-16, decoded into `into` unless I-JSON refuses it (§2.1).
pub(crate) fn i_json_utf16(units: &[u16], into: &mut String) -> Done<()> {
    let refused = |broken: String| Fail::Error(format!("A string that {broken} is not I-JSON"));
    into.clear();
    for char in char::decode_utf16(units.iter().copied()) {
        let char = char.map_err(|_| refused("has a lone surrogate".into()))?;
        noncharacter(char.into()).map_err(refused)?;
        into.push(char);
    }
    Ok(())
}

/// The string these UTF-16 units spell, refused unless it is I-JSON.
pub fn i_json_string(units: &[u16]) -> Done<String> {
    let mut text = String::new();
    i_json_utf16(units, &mut text)?;
    Ok(text)
}

fn noncharacter(point: u32) -> Result<(), String> {
    if is_noncharacter(point) {
        return Err(format!("has noncharacter U+{point:04X}"));
    }
    Ok(())
}

// A name's UTF-8 with its escapes read; names are compared as read, not as written.
fn unescaped(raw: &[u8]) -> Option<Vec<u8>> {
    let quoted = [b"\"", raw, b"\""].concat();
    let name: String = serde_json::from_slice(&quoted).ok()?;
    Some(name.into_bytes())
}

#[cfg(test)]
mod tests {
    use super::{GRAPH_MAX_DEPTH, i_json_text};

    fn i_json_break(json: &[u8]) -> Option<String> {
        i_json_text(json).err()
    }

    #[test]
    fn refuses_nesting_past_the_limit() {
        let nested = |depth: usize, open: &str, close: &str| {
            format!("{}1{}", open.repeat(depth), close.repeat(depth))
        };
        let deep = format!("nests deeper than {GRAPH_MAX_DEPTH}");
        let below = nested(GRAPH_MAX_DEPTH - 1, "[", "]");
        for (text, problem) in [
            (nested(GRAPH_MAX_DEPTH, "[", "]"), None),
            (nested(GRAPH_MAX_DEPTH + 1, "[", "]"), Some(deep.as_str())),
            (nested(GRAPH_MAX_DEPTH, r#"{"a":"#, "}"), None),
            (
                nested(GRAPH_MAX_DEPTH + 1, r#"{"a":"#, "}"),
                Some(deep.as_str()),
            ),
            (format!("[{below},{below}]"), None),
            (format!(r#"["{}"]"#, "[".repeat(GRAPH_MAX_DEPTH)), None),
        ] {
            assert_eq!(i_json_break(text.as_bytes()).as_deref(), problem, "{text}");
        }
    }

    #[test]
    fn finds_the_first_break_in_text_order() {
        for (text, problem) in [
            (r#"["a\ud800"]"#, Some("has a lone surrogate")),
            (r#"["\udc00"]"#, Some("has a lone surrogate")),
            (r#"["😀", "😀"]"#, None),
            ("[\"\u{fdd0}\"]", Some("has noncharacter U+FDD0")),
            ("[\"\u{ffff}\"]", Some("has noncharacter U+FFFF")),
            ("[\"\u{10ffff}\"]", Some("has noncharacter U+10FFFF")),
            ("{\"\u{fdef}\": 1}", Some("has noncharacter U+FDEF")),
            ("[1e400]", Some("has a number beyond binary64's range")),
            ("[-1e400]", Some("has a number beyond binary64's range")),
            ("[1e-400, 1.7976931348623157e308]", None),
            (
                r#"[1e400, "\ud800"]"#,
                Some("has a number beyond binary64's range"),
            ),
            (r#"{"a": 1, "a": 2}"#, Some(r#"duplicate member "a""#)),
            (r#"{"a": 1, "\u0061": 2}"#, Some(r#"duplicate member "a""#)),
            (
                "{\"a\u{7f}\": 1, \"a\u{7f}\": 2}",
                Some("duplicate member \"a\u{7f}\""),
            ),
            (r#"{"a": {"a": 1}, "b": [{"a": 1}, {"a": 2}]}"#, None),
            (r#"{"a": "a", "b": "a"}"#, None),
            (r#"{"a": ["a", "a"], "b": [[{"a": 1}]]}"#, None),
            (
                r#"{"a": [[1], {"a": 1}], "a": 2}"#,
                Some(r#"duplicate member "a""#),
            ),
            (r#"["\udbff\udfff"]"#, Some("has noncharacter U+10FFFF")),
            ("[\"\\\"\", \"\\\\\"]", None),
            ("[\"\u{fffd}\"]", None),
            (
                r#"[{"a": 1e400"#,
                Some("has a number beyond binary64's range"),
            ),
        ] {
            assert_eq!(i_json_break(text.as_bytes()).as_deref(), problem, "{text}");
        }
    }

    #[test]
    fn refuses_bytes_that_are_not_utf8_wherever_they_are() {
        for bytes in [
            &b"[\"\xed\xa0\x80\", {\"a\": 1, \"a\": 2}]"[..],
            b"[\"\xc0\x80\"]",
            b"[\"a\xe2\x82\"]",
            b"[1, \xff]",
        ] {
            assert_eq!(i_json_break(bytes).as_deref(), Some("is not UTF-8"));
        }
    }

    #[test]
    fn finds_repeats_among_many_members_and_long_numbers() {
        let members = |count: usize| {
            (0..count)
                .map(|at| format!(r#""m{at}": 1"#))
                .collect::<Vec<_>>()
        };
        let many = members(40).join(", ");
        let digits = |count: usize| "9".repeat(count);
        for (text, problem) in [
            (format!("{{{many}}}"), None),
            (
                format!(r#"{{{many}, "m3": 2}}"#),
                Some(r#"duplicate member "m3""#),
            ),
            (
                format!(r#"{{{many}, "m39": 2}}"#),
                Some(r#"duplicate member "m39""#),
            ),
            (format!(r#"[{{{many}}}, {{{many}}}]"#), None),
            (format!("[{}]", digits(308)), None),
            (format!("[1{}]", "0".repeat(308)), None),
            (
                format!("[-{}.5]", digits(309)),
                Some("has a number beyond binary64's range"),
            ),
        ] {
            assert_eq!(i_json_break(text.as_bytes()).as_deref(), problem, "{text}");
        }
    }
}
