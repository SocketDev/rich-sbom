use std::sync::Arc;

use crate::overlay::declarations::{DeclarationMembers, ReadDeclarations, read_declarations};
use crate::overlay::ordered::Json;
use crate::overlay::types::{
    Type, TypeError, ValueType, fail, named_types, object, refuse_members, refuse_slash, same_type,
    shared_types, text, texts, unions_in_order, value_type,
};
use crate::spec::DECLARATION_MEMBERS;
use crate::util::js::compare_code_units;

/// What a registry or document says of an overlay or shared type (§8 Registry).
#[derive(Clone, Debug)]
pub enum Declaration {
    Overlay {
        subject: String,
        repeatable: bool,
        value: Type,
        /// False, writers leave the overlay's values out.
        written: bool,
    },
    Shared {
        value: Type,
    },
}

impl Declaration {
    pub fn value(&self) -> &Type {
        match self {
            Declaration::Overlay { value, .. } | Declaration::Shared { value } => value,
        }
    }

    /// A subject's value: a repeatable overlay's is the list of its values.
    pub fn subject_type(&self) -> Type {
        match self {
            Declaration::Overlay {
                repeatable: true,
                value,
                ..
            } => Arc::new(ValueType::List(value.clone())),
            other => other.value().clone(),
        }
    }
}

/// Overlays and shared types by name, in code-unit order.
#[derive(Clone, Debug, Default)]
pub struct Registry {
    pub(crate) entries: Vec<(String, Declaration)>,
}

impl Registry {
    pub fn get(&self, name: &str) -> Option<&Declaration> {
        self.entries
            .iter()
            .find(|(known, _)| known == name)
            .map(|(_, declaration)| declaration)
    }

    /// Overlay sets' overlays and shared types, a later set's entry in place
    /// of an earlier one of its name; refused as `defineGraphOverlayRegistry`
    /// refuses one.
    pub fn compile(sets: &[&str], subjects: &[String]) -> Result<Registry, TypeError> {
        let mut entries: Vec<(String, Declaration)> = Vec::new();
        for set in sets {
            let json: Json = serde_json::from_str(set)
                .or_else(|problem| fail("overlay set", &format!("is no JSON: {problem}")))?;
            for (name, declaration) in overlay_set(&json, subjects)? {
                entries.retain(|(known, _)| *known != name);
                entries.push((name, declaration));
            }
        }
        entries.sort_by(|(x, _), (y, _)| compare_code_units(x, y));
        let registry = Registry { entries };
        registry.define().map_err(TypeError)?;
        Ok(registry)
    }

    /// A registry as a declaration block (§8 Records), its records by their
    /// members' names: each overlay and shared type declared, each named type
    /// it uses before it; `unwritten`, the overlays writers leave out.
    pub fn declared(
        records: &str,
        subjects: &[String],
        unwritten: &[String],
    ) -> Result<Registry, TypeError> {
        let members = declaration_block(records, "registry")?;
        let ReadDeclarations { read, skipped } =
            read_declarations(&members, subjects, &Registry::default())
                .map_err(|error| TypeError(error.message()))?;
        if let Some(skipped) = skipped.first() {
            return fail(
                "registry",
                &format!(
                    "has a declaration, {}, of a subject kind or type this reader does not know",
                    skipped.at
                ),
            );
        }
        let mut entries: Vec<(String, Declaration)> = Vec::new();
        for (_, declared, value) in read {
            let declaration = match &declared.subject {
                Some(subject) => Declaration::Overlay {
                    subject: subject.clone(),
                    repeatable: declared.repeatable,
                    value,
                    written: !unwritten.contains(&declared.name),
                },
                None if declared.shared => Declaration::Shared { value },
                None => continue,
            };
            if entries.iter().any(|(name, _)| *name == declared.name) {
                return fail("registry", &format!("declares {} twice", declared.name));
            }
            entries.push((declared.name.clone(), declaration));
        }
        if let Some(name) = unwritten.iter().find(|name| {
            !matches!(
                entries.iter().find(|(known, _)| known == *name),
                Some((_, Declaration::Overlay { .. }))
            )
        }) {
            return fail(
                "registry",
                &format!("leaves out {name}, which it declares no overlay"),
            );
        }
        entries.sort_by(|(x, _), (y, _)| compare_code_units(x, y));
        let registry = Registry { entries };
        registry.define().map_err(TypeError)?;
        Ok(registry)
    }

    fn define(&self) -> Result<(), String> {
        for (name, declaration) in &self.entries {
            refuse_declared_name(name, "Overlay")?;
            if let Declaration::Overlay {
                repeatable: false,
                value,
                ..
            } = declaration
                && value.is_union()
            {
                return Err(format!(
                    "Overlay {name} has a union for its value, which no record of its own holds"
                ));
            }
            let mut named = Vec::new();
            named_types(declaration.value(), &mut named);
            for (type_name, _) in &named {
                refuse_declared_name(type_name, &format!("Overlay {name} names type"))?;
            }
            if !unions_in_order(declaration.value())
                || !named.iter().all(|(_, value)| unions_in_order(value))
            {
                return Err(format!(
                    "Overlay {name} has a union whose alternatives are not in code-unit order"
                ));
            }
            let mut shared = Vec::new();
            shared_types(declaration.value(), &mut shared);
            for (shared_name, value) in shared {
                let Some(Declaration::Shared { value: registered }) = self.get(&shared_name) else {
                    return Err(format!(
                        "Overlay {name} references {shared_name}, which is no shared type"
                    ));
                };
                if !same_type(registered, &value) {
                    return Err(format!(
                        "Overlay {name} gives shared type {shared_name} another type"
                    ));
                }
            }
        }
        Ok(())
    }
}

/// The character §8 keeps out of names, if `name` has one.
pub fn name_break(name: &str) -> Option<char> {
    ['/', '#']
        .into_iter()
        .find(|&character| name.contains(character))
}

fn refuse_declared_name(name: &str, what: &str) -> Result<(), String> {
    match name_break(name) {
        Some(character) => Err(format!("{what} {name} has a {character} in its name")),
        None => Ok(()),
    }
}

/// `compileOverlaySet`: its overlays, then its shared types, each by name.
pub fn overlay_set(
    json: &Json,
    subjects: &[String],
) -> Result<Vec<(String, Declaration)>, TypeError> {
    refuse_members(
        object(json, "overlay set")?,
        &["types", "shared", "overlays"],
        "overlay set",
    )?;
    let mut typed: Vec<(String, Json)> = match json.get("types") {
        None => Vec::new(),
        Some(types) => object(types, "types")?.to_vec(),
    };
    for (name, value) in &mut typed {
        let place = format!("type {name}");
        let members = object(value, &place)?;
        if let Some((_, description)) = members.iter().find(|(member, _)| member == "description") {
            text(Some(description), &format!("{place}.description"))?;
        }
        *value = Json::Object(
            members
                .iter()
                .filter(|(member, _)| member != "description")
                .cloned()
                .collect(),
        );
    }
    let shared = match json.get("shared") {
        None => Vec::new(),
        Some(shared) => texts(Some(shared), "shared")?,
    };
    for name in &shared {
        if !typed.iter().any(|(known, _)| known == name) {
            return fail("shared", &format!("names no type {name}"));
        }
        refuse_slash(name, &format!("shared {name}"))?;
    }
    let resolver = SetResolver {
        types: &typed,
        shared: &shared,
    };
    let mut compiled: Vec<(String, Type)> = Vec::new();
    for (name, value) in &typed {
        let place = format!("type {name}");
        compiled.push((
            name.clone(),
            value_type(
                value,
                &|reference, at| resolver.resolve(reference, at, &[name]),
                &place,
                false,
            )?,
        ));
    }
    let Some(Json::Array(overlays)) = json.get("overlays") else {
        return fail("overlays", "is no list");
    };
    let mut found: Vec<(String, Declaration)> = Vec::new();
    for entry in overlays {
        let members = object(entry, "overlay")?;
        let name = text(entry.get("name"), "overlay.name")?.to_string();
        let place = format!("overlay {name}");
        refuse_members(
            members,
            &["name", "subject", "repeatable", "value", "written"],
            &place,
        )?;
        if found.iter().any(|(known, _)| *known == name) {
            return fail(&place, "is named twice");
        }
        if shared.contains(&name) {
            return fail(&place, "is named as a shared type");
        }
        refuse_slash(&name, &place)?;
        let subject = text(entry.get("subject"), &format!("{place}.subject"))?.to_string();
        if !subjects.contains(&subject) {
            return fail(&place, &format!("has no subject kind {subject}"));
        }
        let value = value_type(
            entry.get("value").unwrap_or(&Json::Null),
            &|name, at| resolver.resolve(name, at, &[]),
            &format!("{place}.value"),
            false,
        )?;
        let repeatable = flag(
            entry.get("repeatable"),
            &format!("{place}.repeatable"),
            false,
        )?;
        if !repeatable && value.is_union() {
            return fail(
                &format!("{place}.value"),
                "is a union, which no record of its own holds",
            );
        }
        let written = flag(entry.get("written"), &format!("{place}.written"), true)?;
        found.push((
            name,
            Declaration::Overlay {
                subject,
                repeatable,
                value,
                written,
            },
        ));
    }
    for name in &shared {
        if let Some((_, value)) = compiled.iter().find(|(known, _)| known == name) {
            found.push((
                name.clone(),
                Declaration::Shared {
                    value: value.clone(),
                },
            ));
        }
    }
    Ok(found)
}

fn flag(value: Option<&Json>, place: &str, absent: bool) -> Result<bool, TypeError> {
    match value {
        None => Ok(absent),
        Some(Json::Bool(flag)) => Ok(*flag),
        Some(_) => fail(place, "is no boolean"),
    }
}

struct SetResolver<'a> {
    types: &'a [(String, Json)],
    shared: &'a [String],
}

impl SetResolver<'_> {
    fn resolve(&self, name: &str, place: &str, resolving: &[&str]) -> Result<Type, TypeError> {
        if resolving.contains(&name) {
            return fail(place, &format!("names type {name} within itself"));
        }
        let Some((_, value)) = self.types.iter().find(|(known, _)| known == name) else {
            return fail(place, &format!("names no type {name}"));
        };
        let mut deeper = resolving.to_vec();
        deeper.push(name);
        let value = value_type(
            value,
            &|inner, at| self.resolve(inner, at, &deeper),
            &format!("type {name}"),
            false,
        )?;
        Ok(Arc::new(ValueType::Named {
            name: name.to_string(),
            shared: self.shared.iter().any(|known| known == name),
            value,
        }))
    }
}

/// A declaration block's JSON text (§8 Records), its records by their
/// members' names, as `what` in a refusal.
pub fn declaration_block(
    records: &str,
    what: &str,
) -> Result<Vec<(usize, DeclarationMembers)>, TypeError> {
    let json: Json = serde_json::from_str(records)
        .or_else(|problem| fail(what, &format!("is no JSON: {problem}")))?;
    let Json::Array(records) = json else {
        return fail(what, "is no list of declarations");
    };
    let mut members = Vec::with_capacity(records.len());
    for (at, record) in records.into_iter().enumerate() {
        let Json::Object(known) = record else {
            return fail(what, &format!("has a declaration, {at}, that is no object"));
        };
        if let Some((name, _)) = known
            .iter()
            .find(|(name, _)| !DECLARATION_MEMBERS.contains(&name.as_str()))
        {
            return fail(
                what,
                &format!("has a declaration, {at}, with a member {name}"),
            );
        }
        members.push((
            at,
            DeclarationMembers {
                known,
                unknown: Vec::new(),
            },
        ));
    }
    Ok(members)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn declared(records: &str, unwritten: &[&str]) -> Result<Registry, String> {
        let subjects = ["package".to_string()];
        let unwritten: Vec<String> = unwritten.iter().map(|name| name.to_string()).collect();
        Registry::declared(records, &subjects, &unwritten).map_err(|error| error.0)
    }

    #[test]
    fn reads_two_named_types_of_one_name() {
        let registry = declared(
            r#"[{"name":"T","value":{"type":"natural"}},{"name":"T","value":{"type":"string"}},
                {"name":"A","value":{"ref":"T"},"uses":[1]},
                {"name":"x.label","subject":"package","value":{"properties":{"a":{"ref":"T"},"b":{"ref":"A"}},"type":"object"},"uses":[0,2]}]"#,
            &["x.label"],
        )
        .expect("a registry");
        assert!(matches!(
            registry.get("x.label"),
            Some(Declaration::Overlay { written: false, .. })
        ));
        assert!(registry.get("T").is_none() && registry.get("A").is_none());
    }

    #[test]
    fn refuses_what_a_registry_cannot_declare() {
        for (records, unwritten, refusal) in [
            (r#"{}"#, &[][..], "is no list of declarations"),
            ("[", &[], "is no JSON"),
            ("[1]", &[], "that is no object"),
            (
                r#"[{"name":"x","value":{"type":"true"},"type":1}]"#,
                &[],
                "with a member type",
            ),
            (
                r#"[{"name":"x","value":{"type":"true"}}]"#,
                &["x"],
                "leaves out x",
            ),
            (
                r#"[{"name":"x","subject":"package","value":{"type":"true"}},{"name":"x","subject":"package","value":{"type":"string"}}]"#,
                &[],
                "declares x twice",
            ),
            (
                r#"[{"name":"x","subject":"nope","value":{"type":"true"}}]"#,
                &[],
                "of a subject kind or type this reader does not know",
            ),
        ] {
            let found = declared(records, unwritten).expect_err("refused");
            assert!(found.contains(refusal), "{found}");
        }
    }

    #[test]
    fn refuses_an_overlay_set_member_it_does_not_know() {
        let subjects = ["package".to_string()];
        let overlay = r#"{"name":"x","subject":"package","value":{"ref":"T"}}"#;
        let compiled = |set: String| Registry::compile(&[&set], &subjects).map_err(|error| error.0);
        compiled(format!(
            r#"{{"types":{{"T":{{"type":"string","description":"a text"}}}},"overlays":[{overlay}]}}"#
        ))
        .expect("a registry");
        for (set, refusal) in [
            (
                format!(r#"{{"overlays":[{overlay}],"version":1}}"#),
                "overlay set: has a member version",
            ),
            (
                r#"{"overlays":[{"name":"x","subject":"package","value":{"type":"true"},"merge":"agree"}]}"#.to_string(),
                "overlay x: has a member merge",
            ),
            (
                format!(r#"{{"types":{{"T":{{"type":"string","items":{{"type":"string"}}}}}},"overlays":[{overlay}]}}"#),
                "type T: has a member items",
            ),
            (
                r#"{"overlays":[{"name":"x","subject":"package","value":{"ref":"T","description":"a"}}]}"#.to_string(),
                "overlay x.value: has a member description",
            ),
            (
                r#"{"overlays":[{"name":"x","subject":"package","value":{"type":"later","items":{"type":"string"}}}]}"#.to_string(),
                "overlay x.value: has no value type",
            ),
        ] {
            let found = compiled(set).expect_err("refused");
            assert!(found.contains(refusal), "{found}");
        }
    }
}
