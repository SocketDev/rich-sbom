use crate::util::seeded::HashMap;
use std::fmt;

use serde::de::{Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};

use crate::overlay::json::write_string;
use crate::util::bytes::HeapBytes;
use crate::util::js::{compare_code_units, number};

/// A JSON value with its objects' members in the order `JSON.parse` gives
/// them, as a registry's and a declaration's types are read.
#[derive(Clone, Debug, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<Json>),
    Object(Vec<(String, Json)>),
}

impl HeapBytes for Json {
    fn heap_bytes(&self) -> usize {
        match self {
            Json::String(text) => text.heap_bytes(),
            Json::Array(items) => items.heap_bytes(),
            Json::Object(members) => members.heap_bytes(),
            Json::Null | Json::Bool(_) | Json::Number(_) => 0,
        }
    }
}

impl Json {
    pub fn get(&self, name: &str) -> Option<&Json> {
        match self {
            Json::Object(members) => members
                .iter()
                .find(|(member, _)| member == name)
                .map(|(_, value)| value),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Json::String(text) => Some(text),
            _ => None,
        }
    }

    /// Its canonical JSON (§6).
    pub fn canonical(&self) -> String {
        let mut out = String::new();
        self.write(&mut out, true);
        out
    }

    /// As `JSON.stringify` writes it, members in their order.
    pub fn text(&self) -> String {
        let mut out = String::new();
        self.write(&mut out, false);
        out
    }

    fn write(&self, out: &mut String, sorted: bool) {
        match self {
            Json::Null => out.push_str("null"),
            Json::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
            Json::Number(value) => out.push_str(&number(*value)),
            Json::String(text) => write_string(text, out),
            Json::Array(elements) => {
                out.push('[');
                for (at, element) in elements.iter().enumerate() {
                    if at > 0 {
                        out.push(',');
                    }
                    element.write(out, sorted);
                }
                out.push(']');
            }
            Json::Object(members) => write_object(members, out, sorted),
        }
    }
}

/// The canonical JSON (§6) of an object of `members`.
pub fn canonical_object(members: &[(String, Json)]) -> String {
    let mut out = String::new();
    write_object(members, &mut out, true);
    out
}

fn write_object(members: &[(String, Json)], out: &mut String, sorted: bool) {
    let mut listed: Vec<&(String, Json)> = members.iter().collect();
    if sorted {
        listed.sort_by(|(x, _), (y, _)| compare_code_units(x, y));
    }
    out.push('{');
    for (at, (name, member)) in listed.into_iter().enumerate() {
        if at > 0 {
            out.push(',');
        }
        write_string(name, out);
        out.push(':');
        member.write(out, sorted);
    }
    out.push('}');
}

impl<'de> Deserialize<'de> for Json {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Json, D::Error> {
        deserializer.deserialize_any(JsonVisitor)
    }
}

struct JsonVisitor;

impl<'de> Visitor<'de> for JsonVisitor {
    type Value = Json;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_bool<E>(self, value: bool) -> Result<Json, E> {
        Ok(Json::Bool(value))
    }

    fn visit_i64<E>(self, value: i64) -> Result<Json, E> {
        Ok(Json::Number(value as f64))
    }

    fn visit_u64<E>(self, value: u64) -> Result<Json, E> {
        Ok(Json::Number(value as f64))
    }

    fn visit_f64<E>(self, value: f64) -> Result<Json, E> {
        Ok(Json::Number(value))
    }

    fn visit_str<E>(self, value: &str) -> Result<Json, E> {
        Ok(Json::String(value.to_string()))
    }

    fn visit_unit<E>(self) -> Result<Json, E> {
        Ok(Json::Null)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Json, A::Error> {
        let mut elements = Vec::new();
        while let Some(element) = seq.next_element()? {
            elements.push(element);
        }
        Ok(Json::Array(elements))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Json, A::Error> {
        let mut members: Vec<(String, Json)> = Vec::new();
        let mut at: HashMap<String, usize> = HashMap::default();
        while let Some((name, value)) = map.next_entry::<String, Json>()? {
            match at.get(&name) {
                Some(&known) => members[known].1 = value,
                None => {
                    at.insert(name.clone(), members.len());
                    members.push((name, value));
                }
            }
        }
        Ok(Json::Object(in_property_order(members)))
    }
}

// `JSON.parse` lists an object's array-index names first, ascending (ECMA-262, OrdinaryOwnPropertyKeys).
fn in_property_order(members: Vec<(String, Json)>) -> Vec<(String, Json)> {
    let (mut indices, names): (Vec<_>, Vec<_>) = members
        .into_iter()
        .partition(|(name, _)| array_index(name).is_some());
    indices.sort_by_key(|(name, _)| array_index(name));
    indices.extend(names);
    indices
}

fn array_index(name: &str) -> Option<u32> {
    let index: u32 = name.parse().ok()?;
    (index != u32::MAX && index.to_string() == name).then_some(index)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_array_index_names_first_as_javascript_does() {
        let read: Json = serde_json::from_str(r#"{"b":1,"10":2,"9":3,"01":4,"b":5}"#).unwrap();
        let Json::Object(members) = read else {
            panic!("an object reads as one");
        };
        let names: Vec<&str> = members.iter().map(|(name, _)| name.as_str()).collect();
        assert_eq!(names, ["9", "10", "b", "01"]);
        assert_eq!(members[2].1, Json::Number(5.0));
    }
}
