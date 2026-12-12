use std::borrow::Cow;
use std::fmt;
use std::ops::Range;

use serde::de::{DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};

use crate::overlay::ordered::Json;

/// A member's value as far as a record's form reads it.
pub(crate) enum Light<'de> {
    Str(Cow<'de, str>),
    Number(f64),
    Bool(bool),
    Null,
    /// Entries in [`Members::entries`].
    Array(Range<usize>),
    Object,
}

impl Light<'_> {
    pub fn number(&self) -> Option<f64> {
        match self {
            Light::Number(number) => Some(*number),
            _ => None,
        }
    }
}

#[derive(Default)]
pub(crate) struct Members<'de> {
    members: Vec<(Cow<'de, str>, Light<'de>)>,
    /// Array entries; a target is a number, so nothing else is kept.
    entries: Vec<Option<f64>>,
    /// The keys of the block's records; none reads every member as known.
    known: Option<Vec<String>>,
    /// Members of other keys, by key.
    unknown: Vec<(String, Json)>,
}

impl<'de> Members<'de> {
    pub fn get(&self, name: &str) -> Option<&Light<'de>> {
        self.members
            .iter()
            .find(|(member, _)| member == name)
            .map(|(_, value)| value)
    }

    pub fn has(&self, name: &str) -> bool {
        self.get(name).is_some()
    }

    pub fn entries(&self, range: &Range<usize>) -> &[Option<f64>] {
        &self.entries[range.clone()]
    }

    /// Reads members of keys other than `keys` apart.
    pub fn knowing(keys: Vec<String>) -> Self {
        Members {
            known: Some(keys),
            ..Members::default()
        }
    }

    /// The keys of the members `knowing` did not know, in record order.
    pub fn unknown_keys(&self) -> impl Iterator<Item = &str> {
        self.unknown.iter().map(|(key, _)| key.as_str())
    }

    /// The canonical JSON (§6) of the object of the members `knowing` did
    /// not know; none without such members.
    pub fn unknown_text(&self) -> Option<String> {
        if self.unknown.is_empty() {
            return None;
        }
        Some(crate::overlay::ordered::canonical_object(&self.unknown))
    }

    /// The next record, none past the last; `Some(None)` for one that is no object.
    pub fn read_next<A: SeqAccess<'de>>(
        &mut self,
        seq: &mut A,
    ) -> Result<Option<Option<&Self>>, A::Error> {
        self.members.clear();
        self.entries.clear();
        self.unknown.clear();
        let read = seq.next_element_seed(RecordSeed(self))?;
        Ok(read.map(|object| object.then_some(&*self)))
    }
}

struct RecordSeed<'a, 'de>(&'a mut Members<'de>);

impl<'de> DeserializeSeed<'de> for RecordSeed<'_, 'de> {
    type Value = bool;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<bool, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for RecordSeed<'_, 'de> {
    type Value = bool;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_bool<E>(self, _: bool) -> Result<bool, E> {
        Ok(false)
    }

    fn visit_i64<E>(self, _: i64) -> Result<bool, E> {
        Ok(false)
    }

    fn visit_u64<E>(self, _: u64) -> Result<bool, E> {
        Ok(false)
    }

    fn visit_f64<E>(self, _: f64) -> Result<bool, E> {
        Ok(false)
    }

    fn visit_str<E>(self, _: &str) -> Result<bool, E> {
        Ok(false)
    }

    fn visit_unit<E>(self) -> Result<bool, E> {
        Ok(false)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<bool, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(false)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<bool, A::Error> {
        let members = self.0;
        while let Some(name) = map.next_key_seed(NameSeed)? {
            let known = members
                .known
                .as_ref()
                .is_none_or(|keys| keys.iter().any(|key| *key == name));
            if !known {
                let value = map.next_value::<Json>()?;
                members.unknown.push((name.into_owned(), value));
                continue;
            }
            let value = map.next_value_seed(ValueSeed(&mut members.entries))?;
            members.members.push((name, value));
        }
        Ok(true)
    }
}

struct NameSeed;

impl<'de> DeserializeSeed<'de> for NameSeed {
    type Value = Cow<'de, str>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_str(self)
    }
}

impl<'de> Visitor<'de> for NameSeed {
    type Value = Cow<'de, str>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a member name")
    }

    fn visit_borrowed_str<E>(self, value: &'de str) -> Result<Self::Value, E> {
        Ok(Cow::Borrowed(value))
    }

    fn visit_str<E>(self, value: &str) -> Result<Self::Value, E> {
        Ok(Cow::Owned(value.to_owned()))
    }
}

struct ValueSeed<'a>(&'a mut Vec<Option<f64>>);

impl<'de> DeserializeSeed<'de> for ValueSeed<'_> {
    type Value = Light<'de>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for ValueSeed<'_> {
    type Value = Light<'de>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_bool<E>(self, value: bool) -> Result<Self::Value, E> {
        Ok(Light::Bool(value))
    }

    fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E> {
        Ok(Light::Number(value as f64))
    }

    fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E> {
        Ok(Light::Number(value as f64))
    }

    fn visit_f64<E>(self, value: f64) -> Result<Self::Value, E> {
        Ok(Light::Number(value))
    }

    fn visit_borrowed_str<E>(self, value: &'de str) -> Result<Self::Value, E> {
        Ok(Light::Str(Cow::Borrowed(value)))
    }

    fn visit_str<E>(self, value: &str) -> Result<Self::Value, E> {
        Ok(Light::Str(Cow::Owned(value.to_owned())))
    }

    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(Light::Null)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        let start = self.0.len();
        while let Some(entry) = seq.next_element_seed(EntrySeed)? {
            self.0.push(entry);
        }
        Ok(Light::Array(start..self.0.len()))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(Light::Object)
    }
}

struct EntrySeed;

impl<'de> DeserializeSeed<'de> for EntrySeed {
    type Value = Option<f64>;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for EntrySeed {
    type Value = Option<f64>;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a JSON value")
    }

    fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E> {
        Ok(Some(value as f64))
    }

    fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E> {
        Ok(Some(value as f64))
    }

    fn visit_f64<E>(self, value: f64) -> Result<Self::Value, E> {
        Ok(Some(value))
    }

    fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(None)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct First<F>(F);

    impl<'de, T, F: FnOnce(Option<&Members>) -> T> Visitor<'de> for First<F> {
        type Value = Option<T>;

        fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
            formatter.write_str("an array")
        }

        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Option<T>, A::Error> {
            let mut members = Members::default();
            let read = members.read_next(&mut seq)?.map(self.0);
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(read)
        }
    }

    fn first<T>(json: &str, read: impl FnOnce(Option<&Members>) -> T) -> Option<T> {
        serde_json::Deserializer::from_str(json)
            .deserialize_seq(First(read))
            .expect("JSON")
    }

    #[test]
    fn keeps_each_array_s_numbers_apart() {
        let json = r#"[{"a":[1,"x",[2],{"b":[3]},-0],"o":{"c":[4]},"b":[5.5],"n":-7}]"#;
        let read = first(json, |record| {
            let record = record.expect("an object");
            let entries = |name| match record.get(name) {
                Some(Light::Array(range)) => Some(record.entries(range).to_vec()),
                _ => None,
            };
            (
                entries("a"),
                entries("b"),
                matches!(record.get("o"), Some(Light::Object)),
                record.get("n").and_then(Light::number),
            )
        });
        assert_eq!(
            read,
            Some((
                Some(vec![Some(1.0), None, None, None, Some(-0.0)]),
                Some(vec![Some(5.5)]),
                true,
                Some(-7.0),
            ))
        );
    }

    #[test]
    fn reads_a_record_that_is_no_object_as_none() {
        assert_eq!(
            first(r#"[[{"a":1}],{"a":1}]"#, |record| record.is_none()),
            Some(true)
        );
        assert_eq!(first("[]", |record| record.is_none()), None);
    }
}
