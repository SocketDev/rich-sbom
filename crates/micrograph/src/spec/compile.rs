use rustc_hash::FxHashMap as HashMap;

use super::error::{Compiled, SpecError, fail};
use super::json::{Json, Members, entries, member};
use super::lifts::{compile_domain, compile_lifts};
use super::paths::kind_at;
use super::read::{flag, list, members, named, object, text, texts};
use super::rules::{
    compile_extensions, compile_node_rules, compile_numbering, compile_reached_within,
    compile_rebinding, edge_set, forward_edges,
};
use super::walks::{compile_subjects, compile_walks};
use super::{
    Arity, CHUNK_MEMBERS, DECLARATION_MEMBERS, Form, HEADER_MEMBERS, IdentityField, Kind,
    OVERLAY_MEMBERS, ParseStep, RecordBlock, Rules, Slot, Spec, StringField,
};

pub struct Scope<'a> {
    pub kinds: &'a [Kind],
    pub kind_index: &'a HashMap<String, usize>,
}

fn kind_by_name(kind_index: &HashMap<String, usize>, name: &str, at: &str) -> Compiled<i32> {
    match kind_index.get(name) {
        Some(&kind) => Ok(kind as i32),
        None => fail(at, format!("names no kind {name}")),
    }
}

impl Scope<'_> {
    pub fn kind_named(&self, name: Option<&Json>, at: &str) -> Compiled<i32> {
        self.kind_by_name(text(name, at)?, at)
    }

    pub fn kind_by_name(&self, name: &str, at: &str) -> Compiled<i32> {
        kind_by_name(self.kind_index, name, at)
    }

    pub fn column(&self, kind: i32, field: &str, at: &str) -> Compiled<usize> {
        match kind_at(self.kinds, kind).and_then(|kind| kind.field(field)) {
            Some(column) => Ok(column),
            None => fail(at, format!("names no string field {field}")),
        }
    }
}

impl Spec {
    /// Compiles a spec from its JSON text, refusing one that names what it
    /// does not have or whose paths meet the wrong kinds.
    pub fn compile(json: &str) -> Result<Spec, SpecError> {
        let parsed = Json::parse(json).map_err(SpecError::Unreadable)?;
        compile(&parsed)
    }
}

pub(super) fn compile(json: &Json) -> Compiled<Spec> {
    let spec = object(Some(json), "root")?;
    let raw_blocks = list(member(spec, "blocks"), "blocks")?
        .iter()
        .enumerate()
        .map(|(at, entry)| {
            let block = object(Some(entry), &format!("blocks[{at}]"))?;
            Ok(RawBlock {
                kind: text(member(block, "kind"), &format!("blocks[{at}].kind"))?.to_string(),
                key: text(member(block, "key"), &format!("blocks[{at}].key"))?.to_string(),
            })
        })
        .collect::<Compiled<Vec<_>>>()?;
    let raw = list(member(spec, "kinds"), "kinds")?
        .iter()
        .enumerate()
        .map(|(at, kind)| raw_kind(kind, &format!("kinds[{at}]")))
        .collect::<Compiled<Vec<_>>>()?;
    let (kinds, kind_index) = compile_kinds(raw, &raw_blocks)?;
    let input_type_member = text(member(spec, "inputTypeMember"), "inputTypeMember")?.to_string();
    for kind in &kinds {
        let held = kind.field(&input_type_member).is_some()
            || kind
                .forms
                .iter()
                .any(|form| form.allowed.contains(&input_type_member));
        if held {
            return fail("inputTypeMember", format!("is a member of {}", kind.name));
        }
    }
    let declarations = record_block(
        member(spec, "declarations"),
        "declarations",
        &DECLARATION_MEMBERS,
    )?;
    let chunks = record_block(member(spec, "chunks"), "chunks", &CHUNK_MEMBERS)?;
    let overlays = record_block(member(spec, "overlays"), "overlays", &OVERLAY_MEMBERS)?;
    let mut block_keys: Vec<&str> = HEADER_MEMBERS.to_vec();
    let placed = raw_blocks
        .iter()
        .enumerate()
        .map(|(at, block)| (format!("blocks[{at}].key"), block.key.as_str()))
        .chain([
            ("declarations.key".to_string(), declarations.key.as_str()),
            ("chunks.key".to_string(), chunks.key.as_str()),
            ("overlays.key".to_string(), overlays.key.as_str()),
        ]);
    for (at, key) in placed {
        if block_keys.contains(&key) {
            return fail(at, format!("repeats the key {key}"));
        }
        block_keys.push(key);
    }
    let scope = Scope {
        kinds: &kinds,
        kind_index: &kind_index,
    };
    let node_rules = compile_node_rules(&scope, member(spec, "nodeRules"))?;
    let walks = compile_walks(&scope, member(spec, "walks"))?;
    let subjects = compile_subjects(&scope, &walks, member(spec, "subjects"))?;
    let lifts = match member(spec, "lifts") {
        None => Vec::new(),
        Some(lifts) => compile_lifts(&kinds, &walks, &subjects, lifts)?,
    };
    let domain = match member(spec, "domain") {
        None => None,
        Some(domain) => Some(compile_domain(&scope, &walks, &subjects, &lifts, domain)?),
    };
    let reached_within = match member(spec, "reachedWithin") {
        None => None,
        Some(within) => Some(compile_reached_within(&scope, within)?),
    };
    let roots = scope.kind_named(member(spec, "roots"), "roots")?;
    let numbering = match member(spec, "numbering") {
        None => None,
        Some(numbering) => Some(compile_numbering(&scope, roots, numbering)?),
    };
    let rebinding = match member(spec, "rebinding") {
        None => None,
        Some(rebinding) => Some(compile_rebinding(&scope, &walks, &subjects, rebinding)?),
    };
    let extensions = compile_extensions(member(spec, "extensions"))?;
    let name = text(member(spec, "name"), "name")?.to_string();
    let version = match member(spec, "version") {
        Some(Json::Number(version)) => *version,
        _ => return fail("version", "is no number"),
    };
    let rules = rule_names(member(spec, "rules"))?;
    let blocks = raw_blocks
        .iter()
        .enumerate()
        .map(|(at, block)| {
            let index = scope.kind_by_name(&block.kind, &format!("blocks[{at}].kind"))?;
            if raw_blocks[..at]
                .iter()
                .any(|other| other.kind == block.kind)
            {
                return fail(
                    format!("blocks[{at}].kind"),
                    format!("repeats {}", block.kind),
                );
            }
            Ok(index)
        })
        .collect::<Compiled<Vec<_>>>()?;
    let string_columns = kinds
        .iter()
        .map(|kind| kind.strings.len())
        .max()
        .unwrap_or(0);
    let cycles = edge_set(&scope, member(spec, "cycles"), "through", "cycles")?;
    let references = forward_edges(
        &kinds,
        edge_set(&scope, member(spec, "references"), "forward", "references")?,
    )?;
    let walk_index = index_of(walks.iter().map(|walk| &walk.name));
    let subject_index = index_of(subjects.iter().map(|subject| &subject.name));
    Ok(Spec {
        name,
        version,
        input_type_member,
        rules,
        kinds,
        blocks,
        declarations,
        chunks,
        overlays,
        roots,
        string_columns,
        node_rules,
        cycles,
        references,
        reached_within,
        numbering,
        walks,
        subjects,
        lifts,
        domain,
        rebinding,
        extensions,
        kind_index,
        walk_index,
        subject_index,
    })
}

fn index_of<'a>(names: impl Iterator<Item = &'a String>) -> HashMap<String, usize> {
    names
        .enumerate()
        .map(|(at, name)| (name.clone(), at))
        .collect()
}

fn rule_names(value: Option<&Json>) -> Compiled<Rules> {
    let rules = object(value, "rules")?;
    let name = |rule: &str| -> Compiled<String> {
        Ok(text(member(rules, rule), &format!("rules.{rule}"))?.to_string())
    };
    Ok(Rules {
        header: name("header")?,
        version: name("version")?,
        record: name("record")?,
        member: name("member")?,
        target: name("target")?,
        form: name("form")?,
        empty_list: name("emptyList")?,
        lists: name("lists")?,
        blocks: name("blocks")?,
        shared: name("shared")?,
        reachable: name("reachable")?,
        unknown: name("unknown")?,
    })
}

struct RawSlot {
    role: String,
    arity: Arity,
    required: bool,
    target: Option<String>,
}

struct RawBlock {
    kind: String,
    key: String,
}

struct RawKind<'a> {
    name: String,
    keys: Vec<(String, String)>,
    strings: Vec<StringField>,
    flag_names: Vec<String>,
    identity: Vec<IdentityField>,
    slots: Vec<RawSlot>,
    forms: Vec<&'a Members>,
    default_form: Option<String>,
}

fn arity(value: Option<&Json>, at: &str) -> Compiled<Arity> {
    match value {
        Some(Json::String(name)) => match name.as_str() {
            "one" => Ok(Arity::One),
            "optional" => Ok(Arity::Optional),
            "ordered" => Ok(Arity::Ordered),
            "set" => Ok(Arity::Set),
            _ => fail(at, "is no arity"),
        },
        _ => fail(at, "is no arity"),
    }
}

fn optional_text(value: Option<&Json>, at: &str) -> Compiled<Option<String>> {
    value
        .map(|value| text(Some(value), at).map(str::to_string))
        .transpose()
}

fn raw_kind<'a>(value: &'a Json, at: &str) -> Compiled<RawKind<'a>> {
    let kind = object(Some(value), at)?;
    let keys = key_map(member(kind, "keys"), &format!("{at}.keys"))?;
    let key_of = |name: &str| match keys.iter().find(|(member, _)| member == name) {
        Some((_, key)) => Ok(key.clone()),
        None => fail(format!("{at}.keys"), format!("gives {name} no key")),
    };
    let mut strings = Vec::new();
    let mut flag_names = Vec::new();
    let mut identity = Vec::new();
    let fields = list(member(kind, "identity"), &format!("{at}.identity"))?;
    for (index, entry) in fields.iter().enumerate() {
        let field = object(Some(entry), &format!("{at}.identity[{index}]"))?;
        let name = text(
            member(field, "name"),
            &format!("{at}.identity[{index}].name"),
        )?;
        let here = format!("{at}.{name}");
        match member(field, "type") {
            Some(Json::String(kind)) if kind == "flag" => {
                flag_names.push(name.to_string());
                identity.push(IdentityField::Flag(flag_names.len() - 1));
            }
            Some(Json::String(kind)) if kind == "string" => {
                strings.push(StringField {
                    name: name.to_string(),
                    key: key_of(name)?,
                    optional: flag(member(field, "optional"), &here, false)?,
                    host: flag(member(field, "host"), &here, false)?,
                });
                identity.push(IdentityField::String(strings.len() - 1));
            }
            _ => return fail(here, "has no type of string or flag"),
        }
    }
    let slots = list(member(kind, "slots"), &format!("{at}.slots"))?
        .iter()
        .enumerate()
        .map(|(index, entry)| {
            let slot = object(Some(entry), &format!("{at}.slots[{index}]"))?;
            let arity = arity(member(slot, "arity"), &format!("{at}.slots[{index}].arity"))?;
            let role = text(member(slot, "role"), &format!("{at}.slots[{index}].role"))?;
            let required = arity == Arity::One
                || (arity != Arity::Optional
                    && flag(
                        member(slot, "required"),
                        &format!("{at}.slots[{index}].required"),
                        false,
                    )?);
            Ok(RawSlot {
                role: role.to_string(),
                arity,
                required,
                target: optional_text(member(slot, "target"), &format!("{at}.target"))?,
            })
        })
        .collect::<Compiled<Vec<_>>>()?;
    let forms = match member(kind, "forms") {
        None => Vec::new(),
        Some(forms) => list(Some(forms), &format!("{at}.forms"))?
            .iter()
            .enumerate()
            .map(|(index, form)| object(Some(form), &format!("{at}.forms[{index}]")))
            .collect::<Compiled<Vec<_>>>()?,
    };
    Ok(RawKind {
        name: text(member(kind, "name"), &format!("{at}.name"))?.to_string(),
        keys,
        strings,
        flag_names,
        identity,
        slots,
        forms,
        default_form: optional_text(member(kind, "defaultForm"), &format!("{at}.defaultForm"))?,
    })
}

// Short keys are declared, never derived, so a released key never changes.
fn key_map(value: Option<&Json>, at: &str) -> Compiled<Vec<(String, String)>> {
    let mut keys: Vec<(String, String)> = Vec::new();
    for (name, key) in members(value, at)? {
        let here = format!("{at}.{name}");
        let short = text(Some(key), &here)?;
        if short.is_empty() {
            return fail(here, "is empty");
        }
        if keys.iter().any(|(_, taken)| taken == short) {
            return fail(here, format!("repeats the key {short}"));
        }
        keys.push((name.to_string(), short.to_string()));
    }
    Ok(keys)
}

fn record_block(value: Option<&Json>, at: &str, names: &[&str]) -> Compiled<RecordBlock> {
    let block = object(value, at)?;
    let keys = key_map(member(block, "keys"), &format!("{at}.keys"))?;
    for name in names {
        if !keys.iter().any(|(member, _)| member == name) {
            return fail(format!("{at}.keys"), format!("gives {name} no key"));
        }
    }
    let names: Vec<String> = names.iter().map(|name| name.to_string()).collect();
    for (name, _) in &keys {
        named(&names, name, "member", &format!("{at}.keys"))?;
    }
    Ok(RecordBlock {
        name: text(member(block, "name"), &format!("{at}.name"))?.to_string(),
        key: text(member(block, "key"), &format!("{at}.key"))?.to_string(),
        keys,
    })
}

fn pushed_once(list: &mut Vec<String>, value: &str) {
    if !list.iter().any(|each| each == value) {
        list.push(value.to_string());
    }
}

fn unique(values: Vec<String>) -> Vec<String> {
    let mut once = Vec::new();
    for value in &values {
        pushed_once(&mut once, value);
    }
    once
}

fn draft_form(
    kind: &RawKind,
    form: &Members,
    index: usize,
    kind_index: &HashMap<String, usize>,
) -> Compiled<Form> {
    let at = format!("kind {}", kind.name);
    let name = text(member(form, "name"), &format!("{at}.forms[{index}].name"))?;
    let members: &Members = match member(form, "members") {
        None => &[],
        Some(members) => object(Some(members), &format!("{at}.{name}.members"))?,
    };
    let roles: Vec<String> = kind.slots.iter().map(|slot| slot.role.clone()).collect();
    for (key, _) in entries(members) {
        named(&roles, key, "slot", &format!("{at}.{name}.members"))?;
    }
    let slots = kind
        .slots
        .iter()
        .map(|slot| {
            let role = &slot.role;
            let renamed = match member(members, role) {
                None => None,
                Some(renamed) => Some(object(Some(renamed), &format!("{at}.{name}.{role}"))?),
            };
            let target = match (renamed, &slot.target) {
                (Some(renamed), _) => text(
                    member(renamed, "target"),
                    &format!("{at}.{name}.{role}.target"),
                )?
                .to_string(),
                (None, Some(target)) => target.clone(),
                (None, None) => return fail(format!("{at}.{role}"), "has no target"),
            };
            let slot_name = match renamed {
                Some(renamed) => {
                    text(member(renamed, "name"), &format!("{at}.{name}.{role}.name"))?.to_string()
                }
                None => role.clone(),
            };
            let target_kind = kind_by_name(kind_index, &target, &format!("{at}.{role}"))?;
            let key = kind
                .keys
                .iter()
                .find(|(member, _)| *member == slot_name)
                .map_or_else(String::new, |(_, key)| key.clone());
            Ok(Slot {
                role: role.clone(),
                key,
                name: slot_name,
                arity: slot.arity,
                required: slot.required,
                target,
                target_kind,
            })
        })
        .collect::<Compiled<Vec<_>>>()?;
    let set = match member(form, "flags") {
        None => Vec::new(),
        Some(flags) => unique(texts(Some(flags), &format!("{at}.{name}.flags"))?),
    };
    for flag_name in &set {
        named(
            &kind.flag_names,
            flag_name,
            "flag",
            &format!("{at}.{name}.flags"),
        )?;
    }
    let absent = match member(form, "absent") {
        None => Vec::new(),
        Some(absent) => unique(texts(Some(absent), &format!("{at}.{name}.absent"))?),
    };
    for role in &absent {
        named(&roles, role, "slot", &format!("{at}.{name}.absent"))?;
    }
    let parse_roles = match member(form, "parse") {
        None => roles.clone(),
        Some(parse) => texts(Some(parse), &format!("{at}.{name}.parse"))?,
    };
    let mut parse: Vec<ParseStep> = (0..kind.strings.len())
        .map(|string| ParseStep::String { string })
        .collect();
    for role in &parse_roles {
        let slot = named(&roles, role, "slot", &format!("{at}.{name}.parse"))?;
        if !absent.contains(role) {
            parse.push(ParseStep::Slot { slot });
        }
    }
    let present: Vec<&Slot> = slots
        .iter()
        .filter(|slot| !absent.contains(&slot.role))
        .collect();
    let flags_set: Vec<&String> = kind
        .flag_names
        .iter()
        .filter(|flag| set.contains(flag))
        .collect();
    let required = present
        .iter()
        .filter(|slot| slot.arity == Arity::One)
        .map(|slot| slot.name.clone())
        .chain(flags_set.iter().map(|flag| flag.to_string()))
        .collect();
    let mut allowed = Vec::new();
    for member in present
        .iter()
        .map(|slot| &slot.name)
        .chain(flags_set.iter().copied())
    {
        pushed_once(&mut allowed, member);
    }
    Ok(Form {
        index,
        name: name.to_string(),
        slots,
        flags: kind
            .flag_names
            .iter()
            .map(|flag| set.contains(flag))
            .collect(),
        parse,
        required,
        allowed,
    })
}

fn compile_kinds(
    raw: Vec<RawKind>,
    blocks: &[RawBlock],
) -> Compiled<(Vec<Kind>, HashMap<String, usize>)> {
    let mut kind_index: HashMap<String, usize> = HashMap::default();
    for (index, kind) in raw.iter().enumerate() {
        if kind_index.insert(kind.name.clone(), index).is_some() {
            return fail(format!("kind {}", kind.name), "is named twice");
        }
    }
    let mut kinds = Vec::with_capacity(raw.len());
    for (index, kind) in raw.into_iter().enumerate() {
        let at = format!("kind {}", kind.name);
        let only = [("name".to_string(), Json::String(kind.name.clone()))];
        let forms_of: Vec<&Members> = if kind.forms.is_empty() {
            vec![&only]
        } else {
            kind.forms.clone()
        };
        let drafts = forms_of
            .iter()
            .enumerate()
            .map(|(form_index, form)| draft_form(&kind, form, form_index, &kind_index))
            .collect::<Compiled<Vec<_>>>()?;
        let everywhere = |member: &String| drafts.iter().all(|form| form.allowed.contains(member));
        let mut discriminators = Vec::new();
        for form in &drafts {
            for member in form.allowed.iter().filter(|member| !everywhere(member)) {
                pushed_once(&mut discriminators, member);
            }
        }
        let forms: Vec<Form> = drafts
            .into_iter()
            .map(|form| Form {
                required: form
                    .required
                    .into_iter()
                    .filter(|member| discriminators.contains(member))
                    .collect(),
                ..form
            })
            .collect();
        let default_form = match &kind.default_form {
            None => Some(0),
            Some(name) => forms.iter().position(|form| &form.name == name),
        };
        let Some(block) = blocks.iter().position(|block| block.kind == kind.name) else {
            return fail(at, "is in no block");
        };
        let mut written: Vec<String> = Vec::new();
        for member in kind
            .strings
            .iter()
            .map(|string| &string.name)
            .chain(&kind.flag_names)
            .chain(forms.iter().flat_map(|form| &form.allowed))
        {
            pushed_once(&mut written, member);
        }
        let keyed = |name: &str| kind.keys.iter().any(|(member, _)| member == name);
        if let Some(member) = written.iter().find(|member| !keyed(member)) {
            return fail(format!("{at}.keys"), format!("gives {member} no key"));
        }
        if let Some((member, _)) = kind
            .keys
            .iter()
            .find(|(member, _)| !written.contains(member))
        {
            return fail(format!("{at}.keys"), format!("names no member {member}"));
        }
        let flag_keys = kind
            .flag_names
            .iter()
            .map(|name| {
                kind.keys
                    .iter()
                    .find(|(member, _)| member == name)
                    .map_or_else(String::new, |(_, key)| key.clone())
            })
            .collect();
        let Some(default_form) = default_form else {
            return fail(at, "has no default form");
        };
        let mut input_members = kind.flag_names.clone();
        let slot_members = forms
            .iter()
            .map(|form| {
                form.slots
                    .iter()
                    .map(|slot| {
                        input_members
                            .iter()
                            .position(|member| *member == slot.name)
                            .unwrap_or_else(|| {
                                input_members.push(slot.name.clone());
                                input_members.len() - 1
                            })
                    })
                    .collect()
            })
            .collect();
        kinds.push(Kind {
            index,
            name: kind.name,
            block,
            block_key: blocks[block].key.clone(),
            flag_keys,
            keys: kind.keys,
            roles: kind.slots.iter().map(|slot| slot.role.clone()).collect(),
            arities: kind.slots.iter().map(|slot| slot.arity).collect(),
            strings: kind.strings,
            flag_names: kind.flag_names,
            identity: kind.identity,
            forms,
            default_form,
            discriminators,
            input_members,
            slot_members,
            cyclic: false,
        });
    }
    let cyclic: Vec<bool> = (0..kinds.len())
        .map(|kind| reaches(&kinds, kind as i32, kind as i32))
        .collect();
    for (kind, cyclic) in kinds.iter_mut().zip(cyclic) {
        kind.cyclic = cyclic;
    }
    Ok((kinds, kind_index))
}

fn targets(kinds: &[Kind], kind: i32) -> Vec<i32> {
    let mut targets = Vec::new();
    for form in kind_at(kinds, kind).map_or(&[][..], |kind| &kind.forms) {
        for slot in &form.slots {
            if !targets.contains(&slot.target_kind) {
                targets.push(slot.target_kind);
            }
        }
    }
    targets
}

fn reaches(kinds: &[Kind], from: i32, to: i32) -> bool {
    let mut seen = Vec::new();
    let mut pending = targets(kinds, from);
    while let Some(next) = pending.pop() {
        if next == to {
            return true;
        }
        if !seen.contains(&next) {
            seen.push(next);
            pending.extend(targets(kinds, next));
        }
    }
    false
}
