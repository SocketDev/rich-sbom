use std::sync::Arc;

use crate::util::seeded::HashMap;

use crate::overlay::declarations::{Declared, compiled, declaration_of};
use crate::overlay::error::OverlayError;
use crate::overlay::registry::{Declaration, Registry};
use crate::overlay::types::{Type, ValueType, shared_types};

/// An overlay or shared type a reader or writer holds.
#[derive(Debug)]
pub struct Owner {
    /// Its spots' names start with it: a registry's name, else its name, `#` and a number.
    pub key: String,
    pub name: String,
    pub spec: Declaration,
    /// None for a built-in.
    pub declared: Option<Arc<Declared>>,
    pub registered: bool,
}

/// The registry's overlays and shared types by their names, and every other
/// a document gives, declared or built in, by a key no registry name has.
pub struct Owners {
    pub built_ins: Arc<Registry>,
    owners: Vec<Owner>,
    by_key: HashMap<String, usize>,
    by_digest: HashMap<String, usize>,
    by_built_in: HashMap<String, usize>,
    types: HashMap<String, Type>,
    positions: HashMap<String, usize>,
    others: usize,
    // Each `name#n` key's owner, by `n`.
    numbered: HashMap<usize, usize>,
    // Each digest's first declaration index in the document read.
    indices: HashMap<String, usize>,
}

impl Owners {
    pub fn of(registry: &Registry, built_ins: impl Into<Arc<Registry>>) -> Result<Owners, String> {
        let mut owners = Owners {
            built_ins: built_ins.into(),
            owners: Vec::new(),
            by_key: HashMap::default(),
            by_digest: HashMap::default(),
            by_built_in: HashMap::default(),
            types: HashMap::default(),
            positions: HashMap::default(),
            others: 0,
            numbered: HashMap::default(),
            indices: HashMap::default(),
        };
        for (name, spec) in &registry.entries {
            owners.register(name, spec);
        }
        for owner in &owners.owners {
            let mut shared = Vec::new();
            shared_types(owner.spec.value(), &mut shared);
            for (name, _) in shared {
                let declared = owners
                    .owner(&name)
                    .is_some_and(|known| known.declared.is_some());
                if declared != owner.declared.is_some() {
                    return Err(format!(
                        "Overlay {} is {}, but its shared type {name} is not",
                        owner.name,
                        if owner.declared.is_some() {
                            "declared"
                        } else {
                            "built in"
                        }
                    ));
                }
            }
        }
        Ok(owners)
    }

    fn register(&mut self, name: &str, spec: &Declaration) {
        let declaration = declaration_of(name, spec);
        let built_in = self
            .built_ins
            .get(name)
            .is_some_and(|built_in| declaration_of(name, built_in).digest == declaration.digest);
        let declared = (!built_in).then_some(declaration);
        let at = self.add(Owner {
            key: name.to_string(),
            name: name.to_string(),
            spec: spec.clone(),
            declared: declared.clone(),
            registered: true,
        });
        match declared {
            Some(declared) => {
                self.by_digest.insert(declared.digest.clone(), at);
                self.types
                    .insert(declared.digest.clone(), spec.value().clone());
            }
            None => {
                self.by_built_in.insert(name.to_string(), at);
            }
        }
    }

    fn add(&mut self, owner: Owner) -> usize {
        let at = self.owners.len();
        if let Some(number) = owner
            .key
            .strip_prefix(owner.name.as_str())
            .and_then(|rest| rest.strip_prefix('#'))
            .and_then(|number| number.parse().ok())
        {
            self.numbered.insert(number, at);
        }
        self.by_key.insert(owner.key.clone(), at);
        self.owners.push(owner);
        at
    }

    pub fn all(&self) -> &[Owner] {
        &self.owners
    }

    pub fn owner(&self, key: &str) -> Option<&Owner> {
        self.by_key.get(key).map(|&at| &self.owners[at])
    }

    /// The index in `all` of the owner `key` names.
    pub fn index(&self, key: &str) -> Option<usize> {
        self.by_key.get(key).copied()
    }

    pub fn spec(&self, key: &str) -> Option<&Declaration> {
        self.owner(key).map(|owner| &owner.spec)
    }

    /// The owner of the spot `name`, a key and the steps below it.
    pub fn owner_of_spot(&self, name: &str) -> Option<&Owner> {
        self.owner(name.split('/').next().unwrap_or(name))
    }

    pub fn built_in_of(&mut self, name: &str) -> Option<&Owner> {
        let at = self.built_in_at(name)?;
        Some(&self.owners[at])
    }

    pub fn built_in_at(&mut self, name: &str) -> Option<usize> {
        if let Some(&at) = self.by_built_in.get(name) {
            return Some(at);
        }
        let spec = self.built_ins.get(name)?.clone();
        let mut shared = Vec::new();
        shared_types(spec.value(), &mut shared);
        let mut keys = HashMap::default();
        for (shared_name, _) in shared {
            if let Some(at) = self.built_in_at(&shared_name) {
                keys.insert(shared_name, self.owners[at].key.clone());
            }
        }
        let spec = match spec {
            Declaration::Overlay {
                subject,
                repeatable,
                value,
                written,
            } => Declaration::Overlay {
                subject,
                repeatable,
                value: retyped(&value, &keys),
                written,
            },
            Declaration::Shared { value } => Declaration::Shared {
                value: retyped(&value, &keys),
            },
        };
        let key = self.other_key(name);
        let at = self.add(Owner {
            key,
            name: name.to_string(),
            spec,
            declared: None,
            registered: false,
        });
        self.by_built_in.insert(name.to_string(), at);
        Some(at)
    }

    pub fn declared_of(&mut self, declaration: &Arc<Declared>) -> &Owner {
        let at = self.declared_at(declaration);
        &self.owners[at]
    }

    pub fn declared_at(&mut self, declaration: &Arc<Declared>) -> usize {
        if let Some(&at) = self.by_digest.get(&declaration.digest) {
            return at;
        }
        let value = self.type_of(declaration);
        let spec = match &declaration.subject {
            None => Declaration::Shared { value },
            Some(subject) => Declaration::Overlay {
                subject: subject.clone(),
                repeatable: declaration.repeatable,
                value,
                written: true,
            },
        };
        let key = self.other_key(&declaration.name);
        let at = self.add(Owner {
            key,
            name: declaration.name.clone(),
            spec,
            declared: Some(declaration.clone()),
            registered: false,
        });
        self.by_digest.insert(declaration.digest.clone(), at);
        at
    }

    // Each use's type before its user's, without recursion: a chain of uses is
    // as long as a document makes it.
    fn type_of(&mut self, declaration: &Arc<Declared>) -> Type {
        if let Some(known) = self.types.get(&declaration.digest) {
            return known.clone();
        }
        let mut pending = vec![(declaration.clone(), 0, HashMap::default())];
        while let Some((at, next, names)) = pending.last_mut() {
            if let Some(use_) = at.uses.get(*next).cloned() {
                if !self.types.contains_key(&use_.digest) {
                    pending.push((use_, 0, HashMap::default()));
                    continue;
                }
                let name = if use_.shared {
                    self.declared_of(&use_).key.clone()
                } else {
                    use_.name.clone()
                };
                let Some((_, next, names)) = pending.last_mut() else {
                    unreachable!("the declaration is pending");
                };
                names.insert(use_.digest.clone(), name);
                *next += 1;
                continue;
            }
            let (at, names) = (at.clone(), std::mem::take(names));
            pending.pop();
            let types = &self.types;
            let type_ = compiled(
                &at,
                &|use_| types[&use_.digest].clone(),
                &|use_| names[&use_.digest].clone(),
                &mut Vec::new(),
            )
            .expect("a declaration read compiles");
            self.types.insert(at.digest.clone(), type_);
        }
        self.types[&declaration.digest].clone()
    }

    /// A document's declaration, read at its index `at`.
    pub fn read_declaration(&mut self, at: usize, declared: &Declared) {
        self.indices.entry(declared.digest.clone()).or_insert(at);
    }

    /// Each of `keys` as §3a keys an overlay: its name, or for a declared
    /// overlay whose name is a built-in's or another of `keys`' declared
    /// overlays', its name, `#` and its declaration's index in the document
    /// read, the first of equal ones.
    pub fn document_keys(&self, keys: &[&str]) -> Vec<String> {
        let owners: Vec<&Owner> = keys
            .iter()
            .map(|key| self.owner(key).expect("a key names an owner"))
            .collect();
        let mut declared: HashMap<&str, usize> = HashMap::default();
        for owner in owners.iter().filter(|owner| owner.declared.is_some()) {
            *declared.entry(owner.name.as_str()).or_default() += 1;
        }
        owners
            .iter()
            .map(|owner| match &owner.declared {
                Some(declaration)
                    if self.built_ins.get(&owner.name).is_some()
                        || declared[owner.name.as_str()] > 1 =>
                {
                    let at = self.indices[&declaration.digest];
                    format!("{}#{at}", owner.name)
                }
                _ => owner.name.clone(),
            })
            .collect()
    }

    /// The first index in the document read of a declaration equal to `declared`.
    pub fn declaration_index(&self, declared: &Declared) -> Option<usize> {
        self.indices.get(&declared.digest).copied()
    }

    /// For messages only.
    pub fn read_at(&mut self, key: &str, at: usize) {
        self.positions.entry(key.to_string()).or_insert(at);
    }

    /// The declaration index `read_at` gave `key`.
    pub fn position(&self, key: &str) -> Option<usize> {
        self.positions.get(key).copied()
    }

    fn other_key(&mut self, name: &str) -> String {
        let key = format!("{name}#{}", self.others);
        self.others += 1;
        key
    }

    /// A spot's name as the document gives it.
    pub fn written(&self, spot: &str) -> String {
        let Some(owner) = self.owner_of_spot(spot) else {
            return spot.to_string();
        };
        let name = format!("{}{}", owner.name, &spot[owner.key.len()..]);
        match self.positions.get(&owner.key) {
            Some(at) => format!("{name} of declaration {at}"),
            None => name,
        }
    }

    /// `text` with each key and spot below it named as `written` names it: at
    /// the leftmost key, the longest, and its spot up to whitespace or a comma.
    pub fn written_text(&self, text: &str) -> String {
        if self.numbered.is_empty() || !text.contains('#') {
            return text.to_string();
        }
        let mut out = String::with_capacity(text.len());
        let mut done = 0;
        for (hash, _) in text.match_indices('#') {
            if hash < done {
                continue;
            }
            let digits = &text[hash + 1..];
            let digits = &digits[..digits.bytes().take_while(u8::is_ascii_digit).count()];
            let mut found: Option<(usize, usize)> = None;
            for length in 1..=digits.len().min(20) {
                let number = &digits[..length];
                if length > 1 && number.starts_with('0') {
                    break;
                }
                let Some(&at) = number.parse().ok().and_then(|n| self.numbered.get(&n)) else {
                    continue;
                };
                let name = &self.owners[at].name;
                let Some(start) = hash.checked_sub(name.len()) else {
                    continue;
                };
                if start < done || text.get(start..hash) != Some(name.as_str()) {
                    continue;
                }
                let end = hash + 1 + length;
                if found.is_none_or(|(first, last)| start < first || (start == first && end > last))
                {
                    found = Some((start, end));
                }
            }
            let Some((start, mut end)) = found else {
                continue;
            };
            if text[end..].starts_with('/') {
                end += text[end..]
                    .find(|char: char| js_space(char) || char == ',')
                    .unwrap_or(text.len() - end);
            }
            out.push_str(&text[done..start]);
            out.push_str(&self.written(&text[start..end]));
            done = end;
        }
        out.push_str(&text[done..]);
        out
    }

    pub fn written_error(&self, error: &OverlayError) -> OverlayError {
        OverlayError::new(
            error.rule,
            self.written(&error.overlay),
            self.written_text(&error.detail),
        )
    }

    /// Another reader's owner, as this one holds it.
    pub fn adopt(&mut self, owner: &Owner) -> &Owner {
        let at = match &owner.declared {
            Some(declared) => self.declared_at(declared),
            None => self
                .built_in_at(&owner.name)
                .unwrap_or_else(|| panic!("Overlay {} is no built-in", owner.name)),
        };
        &self.owners[at]
    }
}

fn retyped(at: &Type, keys: &HashMap<String, String>) -> Type {
    match &**at {
        ValueType::Named {
            name,
            shared,
            value,
        } => {
            let key = if *shared {
                keys.get(name).cloned().unwrap_or_else(|| name.clone())
            } else {
                name.clone()
            };
            Arc::new(ValueType::Named {
                name: key,
                shared: *shared,
                value: retyped(value, keys),
            })
        }
        ValueType::List(items) => Arc::new(ValueType::List(retyped(items, keys))),
        ValueType::Map(values) => Arc::new(ValueType::Map(retyped(values, keys))),
        ValueType::Union(alternatives) => Arc::new(ValueType::Union(
            alternatives
                .iter()
                .map(|(name, below)| (name.clone(), retyped(below, keys)))
                .collect(),
        )),
        ValueType::Object {
            properties,
            required,
            needed,
            needs,
        } => Arc::new(ValueType::Object {
            properties: properties
                .iter()
                .map(|(name, below)| (name.clone(), retyped(below, keys)))
                .collect(),
            required: required.clone(),
            needed: needed.clone(),
            needs: *needs,
        }),
        _ => at.clone(),
    }
}

// JavaScript's `\s`: WhiteSpace and LineTerminator (ECMA-262).
fn js_space(char: char) -> bool {
    matches!(
        char,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owner(name: &str, key: &str) -> Owner {
        Owner {
            key: key.to_string(),
            name: name.to_string(),
            spec: Declaration::Shared {
                value: Arc::new(ValueType::String),
            },
            declared: None,
            registered: false,
        }
    }

    #[test]
    fn names_the_leftmost_longest_key_as_the_document_does() {
        let mut owners = Owners::of(&Registry::default(), Registry::default()).unwrap();
        owners.add(owner("a", "a#3"));
        owners.add(owner("xa", "xa#35"));
        owners.add(owner("b", "b#350"));
        owners.read_at("xa#35", 2);
        assert_eq!(
            owners.written_text("xa#35/s t, a#35 b#3501 #3"),
            "xa/s of declaration 2 t, a5 b1 #3"
        );
    }
}
