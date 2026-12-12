use std::rc::Rc;

use crate::overlay::chunks::chunk_spot;
use crate::overlay::items::{BASE64, Space, element_space, held_space};
use crate::overlay::json::{Id, Pool, View};
use crate::overlay::types::{Type, ValueType};
use crate::overlay::write::texts::Texts;
use crate::util::seeded::{HashMap, HashSet};
use crate::work::{Done, error};

/// Padded base64 (RFC 4648, section 4) of lowercase hex digits.
fn hex_base64(hex: &str) -> String {
    let bytes: Vec<u8> = hex
        .as_bytes()
        .chunks(2)
        .map(|pair| {
            let digit = |unit: u8| match unit {
                b'0'..=b'9' => unit - b'0',
                _ => unit - b'a' + 10,
            };
            (digit(pair[0]) << 4) | digit(pair[1])
        })
        .collect();
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for group in bytes.chunks(3) {
        let bits = group.iter().enumerate().fold(0u32, |bits, (at, &byte)| {
            bits | u32::from(byte) << (16 - 8 * at)
        });
        for at in 0..4 {
            out.push(if at <= group.len() {
                char::from(BASE64[(bits >> (18 - 6 * at)) as usize & 63])
            } else {
                '='
            });
        }
    }
    out
}

/// A value as its record writes it (§8 Written values).
pub enum Written {
    Value(Id),
    Number(u64),
    Numbers(Vec<u64>),
}

struct WriterSpace {
    space: Space,
    collected: Vec<Id>,
    seen: HashSet<Id>,
    numbers: HashMap<Id, u64>,
}

/// A writer's item spaces (§8 Items): each distinct value held there once,
/// sorted by canonical JSON.
#[derive(Default)]
pub struct ItemWriter {
    spaces: Vec<WriterSpace>,
    space_at: HashMap<Rc<str>, usize>,
}

/// A space's records: a spot, its type, and its items' values there in item order.
pub struct ItemColumn {
    pub spot: String,
    pub type_: Type,
    pub values: Vec<Option<Id>>,
}

// A map is the list of its entries, `{key, value}` in key order.
fn entries(pool: &mut Pool, value: Id) -> Done<Vec<Id>> {
    let View::Object(members) = pool.view(value) else {
        return error("A map type holds no object");
    };
    let members = members.to_vec();
    let (key, value) = (pool.symbol("key")?, pool.symbol("value")?);
    members
        .into_iter()
        .map(|(name, member)| {
            let name = pool.name(name).to_string();
            let name = pool.text(&name)?;
            pool.object(vec![(key, name), (value, member)])
        })
        .collect()
}

fn elements(pool: &mut Pool, type_: &ValueType, value: Id) -> Done<Vec<Id>> {
    match (type_, pool.view(value)) {
        (ValueType::Map(_), _) => entries(pool, value),
        (_, View::Array(elements)) => Ok(elements.to_vec()),
        _ => error("A list type holds no list"),
    }
}

fn member_of(pool: &Pool, value: Id, member: &str) -> Option<Id> {
    pool.known_symbol(member)
        .and_then(|symbol| pool.member(value, symbol))
}

impl ItemWriter {
    pub fn collect(&mut self, pool: &mut Pool, spot: &str, type_: &Type, value: Id) -> Done<()> {
        let at = type_.resolved();
        match &**at {
            ValueType::Union(alternatives) => {
                let Some(index) = at.alternative_of(pool, value) else {
                    return error(format!("{spot} holds a value no alternative accepts"));
                };
                let (name, alternative) = &alternatives[index];
                self.collect(pool, &chunk_spot(spot, name), alternative, value)
            }
            ValueType::Object { .. } | ValueType::Named { shared: true, .. } => {
                self.item(pool, held_space(spot, at), value)
            }
            ValueType::List(_) | ValueType::Map(_) => {
                let space = element_space(spot, at);
                for element in elements(pool, at, value)? {
                    self.item(pool, space.clone(), element)?;
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn item(&mut self, pool: &mut Pool, space: Space, value: Id) -> Done<()> {
        let at = match self.space_at.get(&space.id) {
            Some(&at) => at,
            None => {
                self.space_at.insert(space.id.clone(), self.spaces.len());
                self.spaces.push(WriterSpace {
                    space: space.clone(),
                    collected: Vec::new(),
                    seen: HashSet::default(),
                    numbers: HashMap::default(),
                });
                self.spaces.len() - 1
            }
        };
        if !self.spaces[at].seen.insert(value) {
            return Ok(());
        }
        self.spaces[at].collected.push(value);
        let type_ = space.type_.resolved().clone();
        if let ValueType::Object { properties, .. } = &*type_ {
            for (member, below) in properties {
                if let Some(each) = member_of(pool, value, member) {
                    self.collect(pool, &chunk_spot(&space.id, member), below, each)?;
                }
            }
            Ok(())
        } else {
            self.collect(pool, &space.id, &type_, value)
        }
    }

    pub fn number(&mut self, pool: &Pool, texts: &mut Texts) {
        for held in &mut self.spaces {
            texts.sort(pool, &mut held.collected);
            held.numbers = held
                .collected
                .iter()
                .enumerate()
                .map(|(at, &value)| (value, at as u64))
                .collect();
            held.seen = HashSet::default();
        }
    }

    /// The space whose items values at `spot` of `type_` are written as, if
    /// any, for `written`.
    pub fn space_of(&self, spot: &str, type_: &Type) -> Option<usize> {
        let at = type_.resolved();
        let id = match &**at {
            ValueType::Object { .. } | ValueType::Named { shared: true, .. } => {
                held_space(spot, at).id
            }
            ValueType::List(_) | ValueType::Map(_) => element_space(spot, at).id,
            _ => return None,
        };
        self.space_at.get(&id).copied()
    }

    /// A value at `spot` of `type_` as written, `space` as `space_of` gives it.
    pub fn written(
        &self,
        pool: &mut Pool,
        spot: &str,
        space: Option<usize>,
        type_: &Type,
        value: Id,
    ) -> Done<Written> {
        let at = type_.resolved();
        let number_of = |value: Id| {
            space
                .and_then(|at| self.spaces[at].numbers.get(&value))
                .copied()
                .map_or_else(|| error(format!("{spot} holds no such item")), Ok)
        };
        Ok(match &**at {
            ValueType::Object { .. } | ValueType::Named { shared: true, .. } => {
                Written::Number(number_of(value)?)
            }
            ValueType::List(_) | ValueType::Map(_) => Written::Numbers(
                elements(pool, at, value)?
                    .into_iter()
                    .map(number_of)
                    .collect::<Done<Vec<u64>>>()?,
            ),
            ValueType::Hex => match pool.view(value) {
                View::Text(hex) => {
                    let base64 = hex_base64(hex);
                    Written::Value(pool.text(&base64)?)
                }
                _ => Written::Value(value),
            },
            _ => Written::Value(value),
        })
    }

    pub fn columns(&self, pool: &Pool) -> Vec<ItemColumn> {
        let mut columns = Vec::new();
        for held in &self.spaces {
            let type_ = held.space.type_.resolved();
            match &**type_ {
                ValueType::Object { properties, .. } => {
                    for (member, member_type) in properties {
                        let values = held
                            .collected
                            .iter()
                            .map(|&value| member_of(pool, value, member))
                            .collect();
                        self.alternatives(
                            pool,
                            chunk_spot(&held.space.id, member),
                            member_type,
                            values,
                            &mut columns,
                        );
                    }
                }
                _ => {
                    let values = held.collected.iter().copied().map(Some).collect();
                    self.alternatives(pool, held.space.id.to_string(), type_, values, &mut columns);
                }
            }
        }
        columns
    }

    fn alternatives(
        &self,
        pool: &Pool,
        spot: String,
        type_: &Type,
        values: Vec<Option<Id>>,
        columns: &mut Vec<ItemColumn>,
    ) {
        let at = type_.resolved();
        let ValueType::Union(alternatives) = &**at else {
            columns.push(ItemColumn {
                spot,
                type_: type_.clone(),
                values,
            });
            return;
        };
        let chosen: Vec<Option<usize>> = values
            .iter()
            .map(|value| value.and_then(|value| at.alternative_of(pool, value)))
            .collect();
        for (index, (name, alternative)) in alternatives.iter().enumerate() {
            let below = values
                .iter()
                .zip(&chosen)
                .map(|(&value, &choice)| value.filter(|_| choice == Some(index)))
                .collect();
            self.alternatives(pool, chunk_spot(&spot, name), alternative, below, columns);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_hex_as_base64() {
        assert_eq!(hex_base64("ab01"), "qwE=");
        assert_eq!(hex_base64("cafe00"), "yv4A");
        assert_eq!(hex_base64("ff"), "/w==");
    }
}
