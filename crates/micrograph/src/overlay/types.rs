use std::sync::{Arc, LazyLock};

use crate::overlay::json::{Id, Pool, View};
use crate::overlay::ordered::Json;
use crate::util::js::compare_code_units;
use crate::util::stack::deeper;

/// An overlay value's type (§8 Registry).
#[derive(Debug)]
pub enum ValueType {
    /// A named type by `ref`; `shared`, an item of the type's own space (§8 Items).
    Named {
        name: String,
        shared: bool,
        value: Arc<ValueType>,
    },
    String,
    /// Lowercase hex digits, a byte's two at a time; written base64.
    Hex,
    Natural,
    True,
    Boolean,
    Enum(Vec<String>),
    Map(Arc<ValueType>),
    List(Arc<ValueType>),
    Json,
    /// Alternatives in code-unit order; a value is written as the first that accepts it.
    Union(Vec<(String, Arc<ValueType>)>),
    Object {
        /// In code-unit order.
        properties: Vec<(String, Arc<ValueType>)>,
        /// As written.
        required: Vec<String>,
        /// Which properties `required` names, and how many.
        needed: Vec<bool>,
        needs: usize,
    },
}

/// An object type, its properties put in code-unit order.
pub fn object_type(
    mut properties: Vec<(String, Type)>,
    required: Vec<String>,
) -> Option<ValueType> {
    properties.sort_by(|(x, _), (y, _)| compare_code_units(x, y));
    let mut needed = vec![false; properties.len()];
    for name in &required {
        needed[property_at(&properties, name)?] = true;
    }
    let needs = needed.iter().filter(|&&needed| needed).count();
    Some(ValueType::Object {
        properties,
        required,
        needed,
        needs,
    })
}

pub fn property_at(properties: &[(String, Type)], name: &str) -> Option<usize> {
    properties
        .binary_search_by(|(property, _)| compare_code_units(property, name))
        .ok()
}

pub type Type = Arc<ValueType>;

static LEAF: LazyLock<Type> = LazyLock::new(|| Arc::new(ValueType::Json));

fn take_below(type_: &mut ValueType, below: &mut Vec<Type>) {
    match type_ {
        ValueType::Named { value, .. } | ValueType::Map(value) | ValueType::List(value) => {
            let value = std::mem::replace(value, LEAF.clone());
            if !Arc::ptr_eq(&value, &LEAF) {
                below.push(value);
            }
        }
        ValueType::Union(named)
        | ValueType::Object {
            properties: named, ..
        } => {
            below.extend(std::mem::take(named).into_iter().map(|(_, type_)| type_));
        }
        _ => {}
    }
}

// A chain of named types is as long as a document makes it; dropping it
// recursively would overflow the stack.
impl Drop for ValueType {
    fn drop(&mut self) {
        let mut below = Vec::new();
        take_below(self, &mut below);
        while let Some(type_) = below.pop() {
            if let Some(mut type_) = Arc::into_inner(type_) {
                take_below(&mut type_, &mut below);
            }
        }
    }
}

/// A type or registry that does not compile, as `GraphSpecError` gives it.
#[derive(Debug, Clone, PartialEq)]
pub struct TypeError(pub String);

pub fn fail<T>(place: &str, detail: &str) -> Result<T, TypeError> {
    Err(TypeError(format!("Spec {place}: {detail}")))
}

pub fn object<'a>(value: &'a Json, place: &str) -> Result<&'a [(String, Json)], TypeError> {
    match value {
        Json::Object(members) => Ok(members),
        _ => fail(place, "is no object"),
    }
}

pub fn refuse_members(
    members: &[(String, Json)],
    known: &[&str],
    place: &str,
) -> Result<(), TypeError> {
    match members
        .iter()
        .find(|(name, _)| !known.contains(&name.as_str()))
    {
        Some((name, _)) => fail(place, &format!("has a member {name} it does not know")),
        None => Ok(()),
    }
}

pub fn text<'a>(value: Option<&'a Json>, place: &str) -> Result<&'a str, TypeError> {
    match value {
        Some(Json::String(text)) => Ok(text),
        _ => fail(place, "is no string"),
    }
}

pub fn texts(value: Option<&Json>, place: &str) -> Result<Vec<String>, TypeError> {
    let Some(Json::Array(elements)) = value else {
        return fail(place, "is no list");
    };
    elements
        .iter()
        .enumerate()
        .map(|(at, element)| text(Some(element), &format!("{place}[{at}]")).map(str::to_string))
        .collect()
}

pub fn refuse_slash(name: &str, place: &str) -> Result<(), TypeError> {
    if name.contains('/') {
        return fail(place, "has a / in its name");
    }
    Ok(())
}

/// Resolves a type's name to the type, as its set or declaration names it.
pub type Resolver<'a> = dyn Fn(&str, &str) -> Result<Type, TypeError> + 'a;

/// The value types `value_type` reads (§8).
pub const VALUE_TYPES: [&str; 11] = [
    "string", "hex", "natural", "true", "boolean", "json", "enum", "list", "map", "object", "union",
];

/// A type's JSON compiled; `canonical` takes a union's alternatives in any
/// order, as a declaration's canonical JSON keeps none.
pub fn value_type(
    value: &Json,
    named: &Resolver,
    place: &str,
    canonical: bool,
) -> Result<Type, TypeError> {
    let members = object(value, place)?;
    let member = |name: &str| value.get(name);
    if let Some(reference) = member("ref") {
        refuse_members(members, &["ref"], place)?;
        return named(text(Some(reference), &format!("{place}.ref"))?, place);
    }
    let below = |member: &Json, at: &str| value_type(member, named, at, canonical);
    let kind = match member("type") {
        Some(Json::String(kind)) => kind.as_str(),
        _ => return fail(place, "has no value type"),
    };
    let known: &[&str] = match kind {
        "union" => &["type", "alternatives"],
        "enum" | "map" => &["type", "values"],
        "list" => &["type", "items"],
        "object" => &["type", "properties", "required"],
        _ if VALUE_TYPES.contains(&kind) => &["type"],
        _ => return fail(place, "has no value type"),
    };
    refuse_members(members, known, place)?;
    Ok(Arc::new(match kind {
        "string" => ValueType::String,
        "hex" => ValueType::Hex,
        "natural" => ValueType::Natural,
        "true" => ValueType::True,
        "boolean" => ValueType::Boolean,
        "json" => ValueType::Json,
        "union" => {
            let at = format!("{place}.alternatives");
            let Some(alternatives) = member("alternatives") else {
                return fail(&at, "is no object");
            };
            let mut listed: Vec<&(String, Json)> = object(alternatives, &at)?.iter().collect();
            if canonical {
                listed.sort_by(|(x, _), (y, _)| compare_code_units(x, y));
            } else if listed
                .windows(2)
                .any(|pair| compare_code_units(&pair[0].0, &pair[1].0).is_gt())
            {
                return fail(&at, "are not in code-unit order");
            }
            let mut compiled = Vec::with_capacity(listed.len());
            for (name, alternative) in listed {
                refuse_slash(name, &format!("{place}.alternatives.{name}"))?;
                compiled.push((
                    name.clone(),
                    below(alternative, &format!("{place}.{name}"))?,
                ));
            }
            if compiled.len() < 2 {
                return fail(&at, "names fewer than two");
            }
            ValueType::Union(compiled)
        }
        "enum" => ValueType::Enum(texts(member("values"), &format!("{place}.values"))?),
        "map" => {
            let at = format!("{place}.values");
            ValueType::Map(below(member("values").unwrap_or(&Json::Null), &at)?)
        }
        "list" => {
            let at = format!("{place}.items");
            ValueType::List(below(member("items").unwrap_or(&Json::Null), &at)?)
        }
        "object" => {
            let at = format!("{place}.properties");
            let properties = object(member("properties").unwrap_or(&Json::Null), &at)?;
            let mut compiled: Vec<(String, Type)> = Vec::with_capacity(properties.len());
            for (name, property) in properties {
                compiled.push((name.clone(), below(property, &format!("{place}.{name}"))?));
            }
            let required = match member("required") {
                None => Vec::new(),
                Some(required) => texts(Some(required), &format!("{place}.required"))?,
            };
            let Some(object) = object_type(compiled.clone(), required.clone()) else {
                let missing = required
                    .iter()
                    .find(|name| !compiled.iter().any(|(property, _)| property == *name))
                    .expect("a required name no property has");
                return fail(
                    &format!("{place}.required"),
                    &format!("names no property {missing}"),
                );
            };
            object
        }
        _ => return fail(place, "has no value type"),
    }))
}

impl ValueType {
    /// Through named types to the type they name.
    pub fn resolved(self: &Arc<Self>) -> &Arc<ValueType> {
        let mut at = self;
        while let ValueType::Named {
            value,
            shared: false,
            ..
        } = &**at
        {
            at = value;
        }
        at
    }

    pub fn is_union(&self) -> bool {
        let mut at = self;
        while let ValueType::Named {
            value,
            shared: false,
            ..
        } = at
        {
            at = value;
        }
        matches!(at, ValueType::Union(_))
    }

    fn named(&self) -> &ValueType {
        let mut at = self;
        while let ValueType::Named { value, .. } = at {
            at = value;
        }
        at
    }

    pub fn accepts(&self, pool: &Pool, value: Id) -> bool {
        match self.named() {
            ValueType::Named { .. } => unreachable!("named types are followed"),
            ValueType::String => matches!(pool.view(value), View::Text(_)),
            ValueType::Hex => matches!(pool.view(value), View::Text(text) if is_hex(text)),
            ValueType::Natural => {
                matches!(pool.view(value), View::Number(number) if number >= 0.0 && number.fract() == 0.0)
            }
            ValueType::True => matches!(pool.view(value), View::Bool(true)),
            ValueType::Boolean => matches!(pool.view(value), View::Bool(_)),
            ValueType::Enum(values) => {
                matches!(pool.view(value), View::Text(text) if values.iter().any(|each| each == text))
            }
            ValueType::Map(values) => match pool.view(value) {
                View::Object(members) => members
                    .iter()
                    .all(|&(_, member)| values.accepts(pool, member)),
                _ => false,
            },
            ValueType::List(items) => match pool.view(value) {
                View::Array(elements) => {
                    elements.iter().all(|&element| items.accepts(pool, element))
                }
                _ => false,
            },
            // A json value is read as written, so it meets an absent only as a map's value.
            ValueType::Json => !pool.is_absent(value),
            ValueType::Union(alternatives) => alternatives
                .iter()
                .any(|(_, alternative)| alternative.accepts(pool, value)),
            ValueType::Object {
                properties,
                needed,
                needs,
                ..
            } => match pool.view(value) {
                View::Object(members) => {
                    let mut present = 0;
                    for &(name, member) in members {
                        let Some(at) = property_at(properties, pool.name(name)) else {
                            return false;
                        };
                        if !properties[at].1.accepts(pool, member) {
                            return false;
                        }
                        present += usize::from(needed[at]);
                    }
                    present == *needs
                }
                _ => false,
            },
        }
    }

    /// The first of a union's alternatives that accepts `value` (§8 Items).
    pub fn alternative_of(&self, pool: &Pool, value: Id) -> Option<usize> {
        match self.named() {
            ValueType::Union(alternatives) => alternatives
                .iter()
                .position(|(_, alternative)| alternative.accepts(pool, value)),
            _ => None,
        }
    }

    /// Its JSON in the one spelling a declaration writes, and the named types
    /// it names, by name; none where it names two types one name.
    pub fn json(self: &Arc<Self>) -> Option<(Json, Vec<(String, Type)>)> {
        let mut named: Vec<(String, Type)> = Vec::new();
        let json = type_json(self, &mut named)?;
        Some((json, named))
    }
}

fn type_json(at: &Type, named: &mut Vec<(String, Type)>) -> Option<Json> {
    let kind = |name: &str| ("type".to_string(), Json::String(name.to_string()));
    Some(match &**at {
        ValueType::Named { name, .. } => {
            match named.iter().find(|(known, _)| known == name) {
                Some((_, known)) if !same_type(known, at) => return None,
                Some(_) => {}
                None => named.push((name.clone(), at.clone())),
            }
            Json::Object(vec![("ref".to_string(), Json::String(name.clone()))])
        }
        ValueType::Enum(values) => Json::Object(vec![
            kind("enum"),
            (
                "values".to_string(),
                Json::Array(values.iter().cloned().map(Json::String).collect()),
            ),
        ]),
        ValueType::Map(values) => Json::Object(vec![
            kind("map"),
            ("values".to_string(), type_json(values, named)?),
        ]),
        ValueType::List(items) => Json::Object(vec![
            kind("list"),
            ("items".to_string(), type_json(items, named)?),
        ]),
        ValueType::Union(alternatives) => {
            let mut members = Vec::with_capacity(alternatives.len());
            for (name, alternative) in alternatives {
                members.push((name.clone(), type_json(alternative, named)?));
            }
            Json::Object(vec![
                kind("union"),
                ("alternatives".to_string(), Json::Object(members)),
            ])
        }
        ValueType::Object {
            properties,
            required,
            ..
        } => {
            let mut members = Vec::with_capacity(properties.len());
            for (name, property) in properties {
                members.push((name.clone(), type_json(property, named)?));
            }
            let mut sorted: Vec<String> = Vec::new();
            for name in required {
                if !sorted.contains(name) {
                    sorted.push(name.clone());
                }
            }
            sorted.sort_by(|x, y| compare_code_units(x, y));
            let mut object = vec![
                kind("object"),
                ("properties".to_string(), Json::Object(members)),
            ];
            if !sorted.is_empty() {
                object.push((
                    "required".to_string(),
                    Json::Array(sorted.into_iter().map(Json::String).collect()),
                ));
            }
            Json::Object(object)
        }
        ValueType::String => Json::Object(vec![kind("string")]),
        ValueType::Hex => Json::Object(vec![kind("hex")]),
        ValueType::Natural => Json::Object(vec![kind("natural")]),
        ValueType::True => Json::Object(vec![kind("true")]),
        ValueType::Boolean => Json::Object(vec![kind("boolean")]),
        ValueType::Json => Json::Object(vec![kind("json")]),
    })
}

pub fn same_type(x: &ValueType, y: &ValueType) -> bool {
    use ValueType as T;
    if std::ptr::eq(x, y) {
        return true;
    }
    match (x, y) {
        (
            T::Named {
                name: a,
                shared: s,
                value: v,
            },
            T::Named {
                name: b,
                shared: t,
                value: w,
            },
        ) => a == b && s == t && deeper(|| same_type(v, w)),
        (T::Enum(a), T::Enum(b)) => a == b,
        (T::Map(a), T::Map(b)) | (T::List(a), T::List(b)) => same_type(a, b),
        (T::Union(a), T::Union(b)) => {
            a.len() == b.len()
                && a.iter()
                    .zip(b)
                    .all(|((x, v), (y, w))| x == y && same_type(v, w))
        }
        (
            T::Object {
                properties: a,
                required: r,
                ..
            },
            T::Object {
                properties: b,
                required: s,
                ..
            },
        ) => {
            a.len() == b.len()
                && r.len() == s.len()
                && r.iter().all(|name| s.contains(name))
                && a.iter().all(|(name, property)| {
                    b.iter()
                        .find(|(other, _)| other == name)
                        .is_some_and(|(_, other)| same_type(property, other))
                })
        }
        (T::String, T::String)
        | (T::Hex, T::Hex)
        | (T::Natural, T::Natural)
        | (T::True, T::True)
        | (T::Boolean, T::Boolean)
        | (T::Json, T::Json) => true,
        _ => false,
    }
}

pub fn is_hex(text: &str) -> bool {
    !text.is_empty()
        && text.len().is_multiple_of(2)
        && text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// The shared types a type names, by name, as `graphSharedTypes` finds them.
pub fn shared_types(at: &Type, found: &mut Vec<(String, Type)>) {
    match &**at {
        ValueType::Named {
            name,
            shared: true,
            value,
        } => {
            if !found.iter().any(|(known, _)| known == name) {
                found.push((name.clone(), value.clone()));
                shared_types(value, found);
            }
        }
        ValueType::Named { value, .. } => shared_types(value, found),
        ValueType::Map(below) | ValueType::List(below) => shared_types(below, found),
        ValueType::Union(alternatives) => {
            for (_, alternative) in alternatives {
                shared_types(alternative, found);
            }
        }
        ValueType::Object { properties, .. } => {
            for (_, property) in properties {
                shared_types(property, found);
            }
        }
        _ => {}
    }
}

/// Every named type a type names, as `namedTypes(type, true)` finds them.
pub fn named_types(at: &Type, found: &mut Vec<(String, Type)>) {
    match &**at {
        ValueType::Named { name, value, .. } => {
            if !found.iter().any(|(known, _)| known == name) {
                found.push((name.clone(), value.clone()));
                named_types(value, found);
            }
        }
        ValueType::Map(below) | ValueType::List(below) => named_types(below, found),
        ValueType::Union(alternatives) => {
            for (_, alternative) in alternatives {
                named_types(alternative, found);
            }
        }
        ValueType::Object { properties, .. } => {
            for (_, property) in properties {
                named_types(property, found);
            }
        }
        _ => {}
    }
}

/// Whether a type's unions list their alternatives in code-unit order.
pub fn unions_in_order(at: &ValueType) -> bool {
    match at {
        ValueType::Union(alternatives) => {
            alternatives
                .windows(2)
                .all(|pair| compare_code_units(&pair[0].0, &pair[1].0).is_lt())
                && alternatives
                    .iter()
                    .all(|(_, alternative)| unions_in_order(alternative))
        }
        ValueType::Map(below) | ValueType::List(below) => unions_in_order(below),
        ValueType::Object { properties, .. } => properties
            .iter()
            .all(|(_, property)| unions_in_order(property)),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::{TypeError, VALUE_TYPES, value_type};
    use crate::overlay::ordered::Json;

    fn kind_of(name: &str) -> Result<(), TypeError> {
        let value = Json::Object(vec![("type".to_string(), Json::String(name.to_string()))]);
        let none = |_: &str, place: &str| super::fail(place, "names no type");
        value_type(&value, &none, "value", true).map(|_| ())
    }

    #[test]
    fn value_types_are_the_ones_value_type_reads() {
        let unread = |name: &str| {
            kind_of(name).is_err_and(|TypeError(message)| message.ends_with("has no value type"))
        };
        for name in VALUE_TYPES {
            assert!(!unread(name), "{name}");
        }
        assert!(unread("decimal"));
    }
}
