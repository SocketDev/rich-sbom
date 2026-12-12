use rustc_hash::{FxHashMap as HashMap, FxHashSet as HashSet};
use std::collections::VecDeque;

use crate::work::{Done, Fail, Rule, error, query_error};

mod compile;
mod describe;
mod error;
mod json;
mod lifts;
mod paths;
mod read;
mod rules;
#[cfg(test)]
mod tests;
mod walks;

pub use error::SpecError;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Arity {
    One,
    Optional,
    Ordered,
    Set,
}

impl Arity {
    pub fn name(self) -> &'static str {
        match self {
            Arity::One => "one",
            Arity::Optional => "optional",
            Arity::Ordered => "ordered",
            Arity::Set => "set",
        }
    }
}

pub struct Slot {
    pub role: String,
    /// The record member that holds the slot in this form.
    pub name: String,
    /// The member's short key in the micrograph.
    pub key: String,
    pub arity: Arity,
    /// A record of the form always has it, empty or not.
    pub required: bool,
    pub target: String,
    pub target_kind: i32,
}

#[derive(Clone, Copy)]
pub enum ParseStep {
    String { string: usize },
    Slot { slot: usize },
}

pub struct Form {
    pub index: usize,
    pub name: String,
    pub slots: Vec<Slot>,
    /// One per flag field of the kind.
    pub flags: Vec<bool>,
    pub parse: Vec<ParseStep>,
    pub required: Vec<String>,
    pub allowed: Vec<String>,
}

pub struct StringField {
    pub name: String,
    pub key: String,
    pub optional: bool,
    /// Given to the builder as a host value, written as the host's string.
    pub host: bool,
}

#[derive(Clone, Copy)]
pub enum IdentityField {
    String(usize),
    Flag(usize),
}

pub struct Kind {
    pub index: usize,
    pub name: String,
    pub block: usize,
    pub block_key: String,
    pub strings: Vec<StringField>,
    pub flag_names: Vec<String>,
    pub flag_keys: Vec<String>,
    /// Each member a record of the kind may have, by name: its short key.
    pub keys: Vec<(String, String)>,
    pub identity: Vec<IdentityField>,
    pub roles: Vec<String>,
    pub arities: Vec<Arity>,
    pub forms: Vec<Form>,
    pub default_form: usize,
    pub discriminators: Vec<String>,
    /// The members a builder input gives after its strings: its flags, then
    /// its forms' slots, each name once.
    pub input_members: Vec<String>,
    /// Each form's slots by their place in `input_members`.
    pub slot_members: Vec<Vec<usize>>,
    /// Whether a cycle of kinds passes through it.
    pub cyclic: bool,
}

/// What a node rule checks of a node, by slot and string column.
#[derive(Clone, Copy)]
pub enum NodeCheck {
    NonEmpty { slot: usize },
    ListedIn { slot: usize, list: usize },
    DistinctBy { slot: usize, field: usize },
    DistinctByUnlessAlike { slot: usize, field: usize },
    FunctionalPairs { slot: usize, from: usize, to: usize },
    TwoOfOne { from: usize, to: usize, via: usize },
}

pub struct NodeRule {
    pub rule: String,
    pub detail: String,
    /// Whether the builder refuses a node that breaks it.
    pub builder: bool,
    pub check: NodeCheck,
}

pub struct Edge {
    pub kind: i32,
    pub slot: usize,
    pub form: Option<usize>,
    pub within_cycle: bool,
}

pub struct EdgeSet {
    pub rule: String,
    pub edges: Vec<Edge>,
}

impl EdgeSet {
    pub fn edge(&self, kind: i32, form: usize, slot: usize) -> Option<&Edge> {
        self.edges.iter().find(|edge| {
            edge.kind == kind && edge.slot == slot && edge.form.is_none_or(|only| only == form)
        })
    }
}

pub struct ReachedWithin {
    pub rule: String,
    pub scope: i32,
    pub within: usize,
    pub listed: Vec<PathTrie>,
    pub own: Vec<PathTrie>,
    pub step: usize,
    pub kind: i32,
    pub form: usize,
    pub target: usize,
}

pub struct Numbering {
    pub rule: String,
    pub kind: i32,
    pub step: usize,
    pub roots: Vec<PathTrie>,
}

#[derive(Clone, Copy)]
pub struct Rewrite {
    pub slot: usize,
    pub from: usize,
    pub to: usize,
}

/// A node whose `via` names an `into` continues the walk from every walk
/// source the `into` lists in `enter`, or from those `match` names alike.
#[derive(Clone, Copy)]
pub struct Crossing {
    pub via: usize,
    pub into: i32,
    pub enter: usize,
    pub match_: usize,
}

pub struct Walk {
    pub name: String,
    pub from: i32,
    pub roots: usize,
    pub step: usize,
    pub node: i32,
    pub rewrite: Option<Rewrite>,
    pub cross: Option<Crossing>,
    /// Flags of a node or source whose list may not be all, and is not.
    pub unresolved: Option<WalkFlag>,
    pub incomplete: Option<WalkFlag>,
}

/// A walk flag's index among the flags of `N` and of `from`, where each declares it.
#[derive(Clone, Copy)]
pub struct WalkFlag {
    pub node: Option<usize>,
    pub from: Option<usize>,
}

impl WalkFlag {
    pub fn of(&self, walk: &Walk, kind: i32) -> Option<usize> {
        if kind == walk.node {
            self.node
        } else if kind == walk.from {
            self.from
        } else {
            None
        }
    }
}

#[derive(Clone, Copy)]
pub struct Dependencies {
    pub kind: i32,
    pub slot: usize,
}

pub struct Domain {
    pub walk: String,
    pub package: i32,
    pub dependencies: Dependencies,
    pub uses: Option<String>,
    pub unreached: Option<String>,
    pub workspace: Option<String>,
    pub reads: Option<String>,
}

impl Domain {
    pub fn uses(&self) -> Done<&str> {
        bound(&self.uses, "uses")
    }

    pub fn unreached(&self) -> Done<&str> {
        bound(&self.unreached, "unreached")
    }

    pub fn workspace(&self) -> Done<&str> {
        bound(&self.workspace, "workspace")
    }

    pub fn reads(&self) -> Done<&str> {
        bound(&self.reads, "reads")
    }
}

fn bound<'a>(field: &'a Option<String>, name: &str) -> Done<&'a str> {
    match field {
        Some(field) => Ok(field),
        None => query_error(Rule::Spec, format!("The spec's domain binds no {name}")),
    }
}

/// A trie of slot paths: each step's targets in turn, every branch below a
/// target before the next target.
pub struct PathTrie {
    pub slot: usize,
    pub leaf: bool,
    pub below: Vec<PathTrie>,
}

impl Drop for PathTrie {
    fn drop(&mut self) {
        let mut below = std::mem::take(&mut self.below);
        while let Some(mut trie) = below.pop() {
            below.append(&mut trie.below);
        }
    }
}

use crate::util::stack::deeper;

/// A `Level` part walks from the level two above it.
#[derive(PartialEq)]
pub enum UnionPart {
    Each { each: usize, walk: String },
    Level { walk: String },
}

pub enum Level {
    Block {
        kind: i32,
    },
    Slot {
        slot: usize,
        kind: i32,
    },
    Walk {
        walk: String,
        kind: i32,
    },
    Union {
        parts: Vec<UnionPart>,
        kind: i32,
    },
    Reach {
        roots: Vec<PathTrie>,
        step: usize,
        collect: Vec<PathTrie>,
        reached: usize,
        kind: i32,
    },
}

impl Level {
    pub fn kind(&self) -> i32 {
        match self {
            Level::Block { kind }
            | Level::Slot { kind, .. }
            | Level::Walk { kind, .. }
            | Level::Union { kind, .. }
            | Level::Reach { kind, .. } => *kind,
        }
    }
}

pub struct Subject {
    pub name: String,
    pub levels: Vec<Level>,
    pub kinds: Vec<String>,
    pub keys: Vec<String>,
}

impl Subject {
    pub fn paired(&self) -> bool {
        matches!(
            self.levels.last(),
            Some(Level::Walk { .. } | Level::Union { .. } | Level::Reach { .. })
        )
    }

    pub fn anchor(&self) -> Option<usize> {
        self.levels
            .len()
            .checked_sub(if self.paired() { 2 } else { 1 })
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum LiftForm {
    End,
    Level,
    Reach,
    Name { slot: usize },
}

impl LiftForm {
    pub fn name(self) -> &'static str {
        match self {
            LiftForm::End => "end",
            LiftForm::Level => "level",
            LiftForm::Reach => "reach",
            LiftForm::Name { .. } => "name",
        }
    }
}

/// A name lift follows `slot` of the source's last node.
pub struct SpecLift {
    pub from: String,
    pub to: String,
    pub form: LiftForm,
}

pub enum Match {
    Identity {
        identity: Vec<usize>,
        via: Option<usize>,
    },
    Position,
}

pub struct Rebinding {
    pub matches: Vec<(i32, Match)>,
    /// By the kind of node a walk reads: the slot its reading stands for.
    pub via: Vec<(i32, usize)>,
    /// The kinds subject paths pass through, which a cut may sit beneath.
    pub prefixes: Vec<i32>,
}

pub enum Param {
    One(String),
    Many(Vec<String>),
}

pub struct Extension {
    pub name: String,
    pub rule: String,
    pub params: Vec<(String, Param)>,
}

pub struct Rules {
    pub header: String,
    pub version: String,
    pub record: String,
    pub member: String,
    pub target: String,
    pub form: String,
    pub empty_list: String,
    pub lists: String,
    pub blocks: String,
    pub shared: String,
    pub reachable: String,
    pub unknown: String,
}

/// The members every micrograph and its overlay records have (§3, §8).
pub const HEADER_MEMBERS: [&str; 2] = ["spec", "version"];
pub const DECLARATION_MEMBERS: [&str; 6] =
    ["name", "subject", "repeatable", "shared", "value", "uses"];
pub const CHUNK_MEMBERS: [&str; 3] = ["name", "declaration", "value"];
pub const OVERLAY_MEMBERS: [&str; 9] = [
    "name",
    "declaration",
    "scope",
    "subjects",
    "values",
    "column",
    "lengths",
    "at",
    "entries",
];

/// A block of records of no node kind, and its records' members' short keys.
pub struct RecordBlock {
    pub name: String,
    pub key: String,
    pub keys: Vec<(String, String)>,
}

/// A compiled spec, in the order the spec declares its parts.
pub struct Spec {
    pub name: String,
    pub version: f64,
    /// The member naming a builder input's kind.
    pub input_type_member: String,
    pub rules: Rules,
    pub kinds: Vec<Kind>,
    pub blocks: Vec<i32>,
    pub declarations: RecordBlock,
    pub chunks: RecordBlock,
    pub overlays: RecordBlock,
    pub roots: i32,
    pub string_columns: usize,
    pub node_rules: Vec<Vec<NodeRule>>,
    pub cycles: EdgeSet,
    pub references: EdgeSet,
    pub reached_within: Option<ReachedWithin>,
    pub numbering: Option<Numbering>,
    pub walks: Vec<Walk>,
    pub subjects: Vec<Subject>,
    pub lifts: Vec<SpecLift>,
    pub domain: Option<Domain>,
    pub rebinding: Option<Rebinding>,
    pub extensions: Vec<Extension>,
    kind_index: HashMap<String, usize>,
    walk_index: HashMap<String, usize>,
    subject_index: HashMap<String, usize>,
}

impl Spec {
    pub fn kind_named(&self, name: &str) -> Option<usize> {
        self.kind_index.get(name).copied()
    }

    pub fn walk(&self, name: &str) -> Option<&Walk> {
        self.walk_index.get(name).map(|&at| &self.walks[at])
    }

    pub fn domain_walk(&self) -> Done<(&Domain, &Walk)> {
        match &self.domain {
            Some(domain) => Ok((domain, self.walk_named(&domain.walk)?)),
            None => query_error(Rule::Spec, "The spec binds no domain".into()),
        }
    }

    pub fn walk_named(&self, name: &str) -> Done<&Walk> {
        match self.walk(name) {
            Some(walk) => Ok(walk),
            None => error(format!("The spec has no walk {name}")),
        }
    }

    pub fn form_has(&self, kind: i32, form: usize, flag: usize) -> bool {
        self.kind(kind)
            .and_then(|kind| kind.forms.get(form))
            .and_then(|form| form.flags.get(flag))
            .copied()
            .unwrap_or(false)
    }

    pub fn subject(&self, name: &str) -> Option<&Subject> {
        self.subject_index.get(name).map(|&at| &self.subjects[at])
    }

    pub fn slots(&self, kind: usize, form: usize) -> &[Slot] {
        &self.kinds[kind].forms[form].slots
    }

    pub fn kind(&self, index: i32) -> Option<&Kind> {
        paths::kind_at(&self.kinds, index)
    }

    /// The lift from one subject kind to another: the shortest chain of
    /// declared lifts, of end lifts alone first, as positions in `lifts`.
    pub fn lift_chain(&self, from: &str, to: &str) -> Option<Vec<usize>> {
        self.chain_over(from, to, |lift| lift.form == LiftForm::End)
            .or_else(|| self.chain_over(from, to, |_| true))
    }

    fn chain_over(
        &self,
        from: &str,
        to: &str,
        allowed: impl Fn(&SpecLift) -> bool,
    ) -> Option<Vec<usize>> {
        let mut pending: VecDeque<(&str, Vec<usize>)> = VecDeque::from([(from, Vec::new())]);
        let mut seen: HashSet<&str> = HashSet::default();
        while let Some((kind, chain)) = pending.pop_front() {
            if kind == to {
                return Some(chain);
            }
            if !seen.insert(kind) {
                continue;
            }
            for (at, lift) in self.lifts.iter().enumerate() {
                if lift.from == kind && allowed(lift) {
                    let mut next = chain.clone();
                    next.push(at);
                    pending.push_back((&lift.to, next));
                }
            }
        }
        None
    }
}

impl RecordBlock {
    pub fn key(&self, member: &str) -> &str {
        self.keys
            .iter()
            .find(|(name, _)| name == member)
            .map(|(_, key)| key.as_str())
            .expect("a block keys each member it writes")
    }
}

impl Kind {
    /// A member's short key; every member a record may have has one.
    pub fn key(&self, name: &str) -> &str {
        self.keys
            .iter()
            .find(|(member, _)| member == name)
            .map_or("", |(_, key)| key.as_str())
    }

    pub fn role(&self, slot: &str) -> Option<usize> {
        self.roles.iter().position(|role| role == slot)
    }

    pub fn field(&self, name: &str) -> Option<usize> {
        self.strings.iter().position(|string| string.name == name)
    }

    /// A form allows the members of the slots present in it.
    pub fn targets(&self, role: usize) -> impl Iterator<Item = i32> + '_ {
        self.forms.iter().filter_map(move |form| {
            let slot = form.slots.get(role)?;
            form.allowed
                .contains(&slot.name)
                .then_some(slot.target_kind)
        })
    }

    /// The form a record's members choose, if any; a kind of one form has that
    /// form whatever its members.
    pub fn form_of(
        &self,
        has: impl Fn(&str) -> bool,
        is_true: impl Fn(&str) -> bool,
    ) -> Option<&Form> {
        if self.forms.len() == 1 {
            return self.forms.first();
        }
        for form in &self.forms {
            if form.required.iter().all(|member| has(member))
                && self
                    .discriminators
                    .iter()
                    .all(|member| !has(member) || form.allowed.contains(member))
            {
                return self
                    .flag_names
                    .iter()
                    .enumerate()
                    .all(|(at, name)| {
                        !form.flags.get(at).copied().unwrap_or(false) || is_true(name)
                    })
                    .then_some(form);
            }
        }
        None
    }

    /// The form a record's members choose, or its refusal under `rule`, which
    /// names it as `subject`.
    pub fn form_or_refusal(
        &self,
        rule: &str,
        subject: impl std::fmt::Display,
        has: impl Fn(&str) -> bool + Copy,
        is_true: impl Fn(&str) -> bool + Copy,
    ) -> Done<&Form> {
        self.form_of(has, is_true).ok_or_else(|| Fail::Record {
            rule: rule.to_string(),
            message: format!("{rule}: {subject} {}", self.form_failure(has, is_true)),
        })
    }

    /// Why a record of this kind has none of its forms.
    pub fn form_failure(
        &self,
        has: impl Fn(&str) -> bool,
        is_true: impl Fn(&str) -> bool,
    ) -> String {
        let is_flag = |member: &str| self.flag_names.iter().any(|name| name == member);
        let mut variants: Vec<&str> = Vec::new();
        for form in &self.forms {
            for member in &form.required {
                if !is_flag(member) && !variants.contains(&member.as_str()) {
                    variants.push(member);
                }
            }
        }
        if !variants.is_empty() && variants.iter().filter(|member| has(member)).count() != 1 {
            return format!("names exactly one of {}", variants.join(" and "));
        }
        let set: Vec<&str> = self
            .flag_names
            .iter()
            .map(String::as_str)
            .filter(|name| has(name))
            .collect();
        if let Some(untrue) = set.iter().find(|name| !is_true(name)) {
            return format!("has {untrue} other than true");
        }
        let sets = |form: &Form| -> Vec<&str> {
            self.flag_names
                .iter()
                .enumerate()
                .filter(|(at, _)| form.flags.get(*at).copied().unwrap_or(false))
                .map(|(_, name)| name.as_str())
                .collect()
        };
        let form = self
            .forms
            .iter()
            .filter(|candidate| {
                let flags = sets(candidate);
                set.iter().all(|name| flags.contains(name))
            })
            .min_by_key(|candidate| sets(candidate).len());
        let Some(form) = form.filter(|_| !set.is_empty()) else {
            return "has none of its forms".to_string();
        };
        let missing: Vec<&str> = sets(form)
            .into_iter()
            .filter(|name| !set.contains(name))
            .collect();
        if !missing.is_empty() {
            return format!(
                "is {} only when {} too",
                set.join(" and "),
                missing.join(" and ")
            );
        }
        let others: Vec<&str> = self
            .discriminators
            .iter()
            .map(String::as_str)
            .filter(|member| {
                !form.allowed.iter().any(|allowed| allowed == member)
                    && !variants.contains(member)
                    && !is_flag(member)
            })
            .collect();
        let slots: Vec<&str> = form
            .required
            .iter()
            .map(String::as_str)
            .filter(|member| !is_flag(member))
            .collect();
        let without = if others.is_empty() {
            String::new()
        } else {
            format!(" with no {}", others.join(" or "))
        };
        format!(
            "is {} only as a {} {}{without}",
            set.join(" and "),
            slots.join(" and "),
            self.name
        )
    }
}
