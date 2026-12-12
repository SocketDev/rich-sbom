use serde::Deserialize;

pub const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// A number as JavaScript's `String(number)` writes it.
pub fn number(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_string();
    }
    if value.is_infinite() {
        return if value > 0.0 { "Infinity" } else { "-Infinity" }.to_string();
    }
    if value == 0.0 {
        return "0".to_string();
    }
    let magnitude = value.abs();
    if value.fract() == 0.0 && magnitude < 9_007_199_254_740_992.0 {
        return (value as i64).to_string();
    }
    if (1e-6..1e21).contains(&magnitude) {
        return format!("{value}");
    }
    let written = format!("{value:e}");
    match written.split_once('e') {
        Some((mantissa, exponent)) if !exponent.starts_with('-') => {
            format!("{mantissa}e+{exponent}")
        }
        _ => written,
    }
}

/// Orders strings by UTF-16 code units, as JavaScript compares them.
pub fn compare_code_units(a: &str, b: &str) -> std::cmp::Ordering {
    let (x, y) = (a.as_bytes(), b.as_bytes());
    let Some(common) = x.iter().zip(y).position(|(x, y)| x != y) else {
        return x.len().cmp(&y.len());
    };
    if x[common] < 0x80 && y[common] < 0x80 {
        return x[common].cmp(&y[common]);
    }
    // UTF-8 orders by code point, which UTF-16 code units order otherwise
    // only past U+FFFF; equal bytes before `common` share char boundaries.
    let mut at = common;
    while !a.is_char_boundary(at) {
        at -= 1;
    }
    a[at..].encode_utf16().cmp(b[at..].encode_utf16())
}

/// A JSON value as `canonicalJson` writes it: members sorted by code units.
pub fn canonical_json(value: &serde_json::Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &serde_json::Value, out: &mut String) {
    use serde_json::Value;
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        Value::Number(written) => match written.as_i64() {
            Some(whole) => out.push_str(&number(whole as f64)),
            None => out.push_str(&number(written.as_f64().unwrap_or(f64::NAN))),
        },
        Value::String(text) => out.push_str(&serde_json::to_string(text).unwrap_or_default()),
        Value::Array(elements) => {
            out.push('[');
            for (at, element) in elements.iter().enumerate() {
                if at > 0 {
                    out.push(',');
                }
                write_canonical(element, out);
            }
            out.push(']');
        }
        Value::Object(members) => {
            let mut keys: Vec<&String> = members.keys().collect();
            keys.sort_by(|a, b| compare_code_units(a, b));
            out.push('{');
            for (at, key) in keys.into_iter().enumerate() {
                if at > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).unwrap_or_default());
                out.push(':');
                write_canonical(&members[key], out);
            }
            out.push('}');
        }
    }
}

/// A number the wrapper wrote; JSON has no text for the non-finite ones, so
/// those come as the text `String(number)` gives them.
pub fn read_number<'de, D: serde::Deserializer<'de>>(from: D) -> Result<f64, D::Error> {
    #[derive(serde::Deserialize)]
    #[serde(untagged)]
    enum Written {
        Number(f64),
        Text(String),
    }
    match Written::deserialize(from)? {
        Written::Number(value) => Ok(value),
        Written::Text(text) => match text.as_str() {
            "Infinity" => Ok(f64::INFINITY),
            "-Infinity" => Ok(f64::NEG_INFINITY),
            "NaN" => Ok(f64::NAN),
            _ => Err(serde::de::Error::custom(format!("{text} is no number"))),
        },
    }
}

pub fn read_optional_number<'de, D: serde::Deserializer<'de>>(
    from: D,
) -> Result<Option<f64>, D::Error> {
    read_number(from).map(Some)
}

#[cfg(test)]
mod tests {
    use std::cmp::Ordering;

    use super::{compare_code_units, number};

    #[test]
    fn writes_numbers_as_javascript_does() {
        assert_eq!(number(100_000_000.0), "100000000");
        assert_eq!(number(0.5), "0.5");
        assert_eq!(number(1e-7), "1e-7");
        assert_eq!(number(1.5e21), "1.5e+21");
        assert_eq!(number(-3.0), "-3");
        assert_eq!(number(f64::INFINITY), "Infinity");
        assert_eq!(number(9_007_199_254_740_991.0), "9007199254740991");
        assert_eq!(number(1e20), "100000000000000000000");
        assert_eq!(number(-0.0), "0");
    }

    #[test]
    fn compares_strings_by_utf16_code_units() {
        let cases = [
            ("a", "b", Ordering::Less),
            ("ab", "a", Ordering::Greater),
            ("ab", "ab", Ordering::Equal),
            ("ab", "a\u{e9}", Ordering::Less),
            ("\u{ffff}", "\u{10000}", Ordering::Greater),
            ("x\u{e000}", "x\u{1f600}", Ordering::Greater),
            ("\u{e9}a", "\u{e9}b", Ordering::Less),
        ];
        for (x, y, order) in cases {
            assert_eq!(compare_code_units(x, y), order, "{x:?} {y:?}");
            assert_eq!(x.encode_utf16().cmp(y.encode_utf16()), order, "{x:?} {y:?}");
        }
    }
}
