use std::sync::Arc;

use crate::overlay::chunks::{hex, sha256};
use crate::util::seeded::HashMap;

use crate::overlay::error::OverlayError;
use crate::overlay::ordered::Json;
use crate::overlay::registry::{Declaration, Registry, name_break};
use crate::overlay::types::{Type, VALUE_TYPES, ValueType, value_type};
use crate::util::bytes::HeapBytes;
use crate::util::js::compare_code_units;

/// A declaration (§8): an overlay's, with a subject, else a named type's.
#[derive(Debug)]
pub struct Declared {
    pub name: String,
    pub subject: Option<String>,
    pub repeatable: bool,
    pub shared: bool,
    /// In the one spelling a declaration writes.
    pub value: Json,
    /// By name, in code-unit order.
    pub uses: Vec<Arc<Declared>>,
    pub level: usize,
    /// Of the members this version knows, so declarations rewriting merges have one.
    pub digest: String,
    /// Of every member, unknown ones included, for W8.
    pub exact: String,
}

// A chain of uses is as long as a document makes it; dropping it
// recursively would overflow the stack.
impl Drop for Declared {
    fn drop(&mut self) {
        let mut below = std::mem::take(&mut self.uses);
        while let Some(declared) = below.pop() {
            if let Some(mut declared) = Arc::into_inner(declared) {
                below.append(&mut declared.uses);
            }
        }
    }
}

pub(crate) fn known_members(
    name: &str,
    subject: &Option<String>,
    repeatable: bool,
    shared: bool,
    value: &Json,
) -> Vec<(String, Json)> {
    let mut members = vec![("name".to_string(), Json::String(name.to_string()))];
    if let Some(subject) = subject {
        members.push(("subject".to_string(), Json::String(subject.clone())));
    }
    if repeatable {
        members.push(("repeatable".to_string(), Json::Bool(true)));
    }
    if shared {
        members.push(("shared".to_string(), Json::Bool(true)));
    }
    members.push(("value".to_string(), value.clone()));
    members
}

pub fn declared(
    name: &str,
    subject: Option<String>,
    repeatable: bool,
    shared: bool,
    value: Json,
    uses: &[Arc<Declared>],
    unknown: &[(String, Json)],
) -> Declared {
    let mut sorted = uses.to_vec();
    sorted.sort_by(|x, y| compare_code_units(&x.name, &y.name));
    let mut known = known_members(name, &subject, repeatable, shared, &value);
    let digests = |of: fn(&Declared) -> &str| {
        Json::Array(
            sorted
                .iter()
                .map(|each| Json::String(of(each).to_string()))
                .collect(),
        )
    };
    known.push(("uses".to_string(), digests(|each| &each.digest)));
    let digest = hex(&sha256(&Json::Object(known.clone()).canonical()));
    let exact = if !unknown.is_empty() || sorted.iter().any(|each| each.exact != each.digest) {
        known.pop();
        known.push(("uses".to_string(), digests(|each| &each.exact)));
        known.push(("unknown".to_string(), Json::Object(unknown.to_vec())));
        hex(&sha256(&Json::Object(known).canonical()))
    } else {
        digest.clone()
    };
    Declared {
        name: name.to_string(),
        subject,
        repeatable,
        shared,
        value,
        level: sorted.iter().map(|each| each.level + 1).max().unwrap_or(0),
        uses: sorted,
        digest,
        exact,
    }
}

fn uses_of(value: &Type) -> (Json, Vec<Arc<Declared>>) {
    let (json, named) = value
        .json()
        .expect("a registry names one type by each name");
    let uses = named.iter().map(|(_, at)| type_declaration(at)).collect();
    (json, uses)
}

fn type_declaration(at: &Type) -> Arc<Declared> {
    let ValueType::Named {
        name,
        shared,
        value,
    } = &**at
    else {
        unreachable!("a named type");
    };
    let (json, uses) = uses_of(value);
    Arc::new(declared(name, None, false, *shared, json, &uses, &[]))
}

/// The declaration of a registry's or built-in's entry.
pub fn declaration_of(name: &str, spec: &Declaration) -> Arc<Declared> {
    let (json, uses) = uses_of(spec.value());
    Arc::new(match spec {
        Declaration::Shared { .. } => declared(name, None, false, true, json, &uses, &[]),
        Declaration::Overlay {
            subject,
            repeatable,
            ..
        } => declared(
            name,
            Some(subject.clone()),
            *repeatable,
            false,
            json,
            &uses,
            &[],
        ),
    })
}

/// A declaration's type, its uses compiled by `type_of` and named by `name_of`.
pub fn compiled(
    declaration: &Declared,
    type_of: &dyn Fn(&Arc<Declared>) -> Type,
    name_of: &dyn Fn(&Arc<Declared>) -> String,
    asked: &mut Vec<String>,
) -> Result<Type, String> {
    let asked = std::cell::RefCell::new(asked);
    let resolve = |name: &str, place: &str| -> Result<Type, crate::overlay::types::TypeError> {
        let Some(use_) = declaration.uses.iter().find(|each| each.name == name) else {
            return crate::overlay::types::fail(place, &format!("names no type {name} it uses"));
        };
        asked.borrow_mut().push(name.to_string());
        Ok(Arc::new(ValueType::Named {
            name: name_of(use_),
            shared: use_.shared,
            value: type_of(use_),
        }))
    };
    value_type(&declaration.value, &resolve, "value", true).map_err(|error| error.0)
}

fn refused(name: &str, detail: impl Into<String>) -> OverlayError {
    OverlayError::new("O1", name, detail)
}

/// A declaration record's members by name, and those of no key it knows, by key.
pub struct DeclarationMembers {
    pub known: Vec<(String, Json)>,
    pub unknown: Vec<(String, Json)>,
}

impl HeapBytes for DeclarationMembers {
    fn heap_bytes(&self) -> usize {
        self.known.heap_bytes() + self.unknown.heap_bytes()
    }
}

impl DeclarationMembers {
    /// The known and the unknown members, each as a JSON object's text.
    pub fn texts(&self) -> (String, String) {
        (
            Json::Object(self.known.clone()).text(),
            Json::Object(self.unknown.clone()).text(),
        )
    }

    fn get(&self, name: &str) -> Option<&Json> {
        self.known
            .iter()
            .find(|(known, _)| known == name)
            .map(|(_, value)| value)
    }
}

/// A declaration a reader skips (E3): of a subject kind or type it does not
/// know, or using one it skips. `uses` are the indices of those it uses.
#[derive(Debug)]
pub struct Skipped {
    pub at: u64,
    pub name: String,
    /// Whether it declares an overlay.
    pub subject: bool,
    pub uses: Vec<u64>,
}

/// Whether a type names a value type no reader of this version knows,
/// itself or below; a malformed type of known names is the compiler's to refuse.
fn names_unknown_type(value: &Json) -> bool {
    if value.get("ref").is_some() {
        return false;
    }
    let below = |name: &str| match value.get(name) {
        Some(Json::Object(members)) => members.iter().any(|(_, each)| names_unknown_type(each)),
        _ => false,
    };
    match value.get("type") {
        Some(Json::String(kind)) => match kind.as_str() {
            "list" => value.get("items").is_some_and(names_unknown_type),
            "map" => value.get("values").is_some_and(names_unknown_type),
            "object" => below("properties"),
            "union" => below("alternatives"),
            kind => !VALUE_TYPES.contains(&kind),
        },
        _ => false,
    }
}

/// `readGraphDeclarations`: each record by its index in the block, checked
/// as O1 says, and those it skips.
pub struct ReadDeclarations {
    pub read: Vec<(usize, Arc<Declared>, Type)>,
    pub skipped: Vec<Skipped>,
}

pub fn read_declarations(
    records: &[(usize, DeclarationMembers)],
    subjects: &[String],
    built_ins: &Registry,
) -> Result<ReadDeclarations, OverlayError> {
    let mut read: Vec<(usize, Arc<Declared>, Type)> = Vec::new();
    let mut skipped: Vec<Skipped> = Vec::new();
    let mut skipped_at: HashMap<u64, usize> = HashMap::default();
    let mut read_at: HashMap<u64, usize> = HashMap::default();
    let mut types: HashMap<String, Type> = HashMap::default();
    for (at, members) in records {
        let Some(Json::String(name)) = members.get("name") else {
            return Err(refused(
                "",
                format!("has a declaration, {at}, with no name"),
            ));
        };
        if let Some(character) = name_break(name) {
            return Err(refused(
                name,
                format!("is declared with a {character} in its name"),
            ));
        }
        let subject = members.get("subject");
        let repeatable = members.get("repeatable");
        let shared = members.get("shared");
        let (subject, unknown_subject) = match subject {
            None => (None, false),
            Some(Json::String(kind)) if subjects.contains(kind) => (Some(kind.clone()), false),
            Some(Json::String(_)) => (None, true),
            Some(other) => {
                return Err(refused(
                    name,
                    format!("is declared of {}, no subject kind", other.text()),
                ));
            }
        };
        let has_subject = subject.is_some() || unknown_subject;
        let flag_ok = |flag: Option<&Json>| matches!(flag, None | Some(Json::Bool(true)));
        if !flag_ok(repeatable) || !flag_ok(shared) {
            return Err(refused(name, "is declared with a flag other than true"));
        }
        if !has_subject && repeatable.is_some() {
            return Err(refused(name, "is declared repeatable with no subject"));
        }
        if has_subject && shared.is_some() {
            return Err(refused(name, "is declared shared with a subject"));
        }
        let mut used: Vec<Arc<Declared>> = Vec::new();
        let mut uses: Vec<u64> = Vec::new();
        let mut uses_skipped = false;
        if let Some(listed) = members.get("uses") {
            let positions = match listed {
                Json::Array(positions) if !positions.is_empty() => positions,
                other => {
                    return Err(refused(
                        name,
                        format!(
                            "is declared using {}, no list of declarations",
                            other.text()
                        ),
                    ));
                }
            };
            let mut names: Vec<&str> = Vec::new();
            for position in positions {
                let index = match position {
                    Json::Number(number) => crate::overlay::json::position(*number)
                        .filter(|&index| uses.last().is_none_or(|&last| index > last)),
                    _ => None,
                };
                let found = index.and_then(|index| {
                    read_at
                        .get(&index)
                        .map(|&found| {
                            let (_, use_, _) = &read[found];
                            (use_.name.as_str(), use_.subject.is_some(), Some(use_))
                        })
                        .or_else(|| {
                            skipped_at.get(&index).map(|&found| {
                                let use_ = &skipped[found];
                                (use_.name.as_str(), use_.subject, None)
                            })
                        })
                });
                let (Some(index), Some((use_name, overlay, use_))) = (index, found) else {
                    return Err(refused(
                        name,
                        format!(
                            "is declared using {}, no earlier declaration in order",
                            position.text()
                        ),
                    ));
                };
                if overlay {
                    return Err(refused(
                        name,
                        format!("is declared using {use_name}, an overlay"),
                    ));
                }
                if names.contains(&use_name) {
                    return Err(refused(
                        name,
                        format!("is declared using two types {use_name}"),
                    ));
                }
                names.push(use_name);
                uses.push(index);
                match use_ {
                    Some(use_) => used.push(use_.clone()),
                    None => uses_skipped = true,
                }
            }
        }
        let value = members.get("value").cloned().unwrap_or(Json::Null);
        if unknown_subject || uses_skipped || names_unknown_type(&value) {
            skipped_at.insert(*at as u64, skipped.len());
            skipped.push(Skipped {
                at: *at as u64,
                name: name.clone(),
                subject: has_subject,
                uses,
            });
            continue;
        }
        let declaration = Arc::new(declared(
            name,
            subject.clone(),
            repeatable.is_some(),
            shared.is_some(),
            value.clone(),
            &used,
            &members.unknown,
        ));
        let mut asked = Vec::new();
        let type_ = compiled(
            &declaration,
            &|use_| types[&use_.digest].clone(),
            &|use_| use_.name.clone(),
            &mut asked,
        )
        .map_err(|message| {
            refused(
                name,
                format!("is declared with a type that does not compile: {message}"),
            )
        })?;
        if let Some(unasked) = used.iter().find(|use_| !asked.contains(&use_.name)) {
            return Err(refused(
                name,
                format!(
                    "is declared using {}, which its type names not",
                    unasked.name
                ),
            ));
        }
        if subject.is_some() && repeatable.is_none() && type_.is_union() {
            return Err(refused(
                name,
                "is declared single-valued with a union for its value",
            ));
        }
        let spelled = type_.json().map(|(json, _)| json.canonical());
        if spelled.as_deref() != Some(value.canonical().as_str()) {
            return Err(refused(
                name,
                "is declared with a type not in its one spelling",
            ));
        }
        if let Some(built_in) = built_ins.get(name)
            && declaration_of(name, built_in).digest == declaration.digest
        {
            return Err(refused(name, "is declared, though it is a built-in"));
        }
        read_at.insert(*at as u64, read.len());
        types.insert(declaration.digest.clone(), type_.clone());
        read.push((*at, declaration, type_));
    }
    Ok(ReadDeclarations { read, skipped })
}
