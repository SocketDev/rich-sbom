use rustc_hash::{FxHashMap as HashMap, FxHashSet as HashSet};

use serde::Deserialize;
use serde_json::Value;

use crate::query::counts::MAX_SAFE_INTEGER;
use crate::query::subjects::sorted_unique;
use crate::spec::{Kind, Level, Spec, Subject, Walk};
use crate::util::js::{compare_code_units, number, read_number, read_optional_number};
use crate::work::{Done, Fail, Rule, error, query_error};

#[derive(Deserialize, Clone, Debug)]
#[serde(tag = "arg", rename_all = "lowercase")]
pub enum Arg {
    Literal { value: String },
    Param { name: String },
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Entry {
    All,
    Matching,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum SetOperation {
    Union,
    Intersect,
    Except,
}

impl SetOperation {
    pub fn name(self) -> &'static str {
        match self {
            SetOperation::Union => "union",
            SetOperation::Intersect => "intersect",
            SetOperation::Except => "except",
        }
    }
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Test {
    Eq,
    Exists,
}

/// `GraphQueryNode`, as the wrapper sends it.
#[derive(Deserialize, Debug)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Node {
    Nodes {
        kind: String,
        field: Option<String>,
        #[serde(rename = "match")]
        match_: Option<Arg>,
        exact: Option<bool>,
    },
    Follow {
        input: Box<Node>,
        slot: String,
    },
    Listers {
        input: Box<Node>,
        slot: String,
        kind: String,
    },
    Subjects {
        kind: String,
        field: Option<String>,
        #[serde(rename = "match")]
        match_: Option<Arg>,
    },
    At {
        input: Box<Node>,
        nodes: Box<Node>,
    },
    Under {
        input: Box<Node>,
        kind: String,
    },
    Up {
        input: Box<Node>,
        kind: String,
    },
    Ends {
        input: Box<Node>,
    },
    Where {
        input: Box<Node>,
        overlay: String,
        test: Test,
        #[serde(default, deserialize_with = "present")]
        equals: Option<Value>,
        negate: bool,
        via: Option<String>,
    },
    Set {
        operation: SetOperation,
        left: Box<Node>,
        right: Box<Node>,
    },
    Let {
        name: String,
        value: Box<Node>,
        body: Box<Node>,
    },
    Ref {
        name: String,
    },
    Occurrences {
        kind: String,
        input: Box<Node>,
    },
    Direct {
        input: Box<Node>,
    },
    Reaching {
        input: Box<Node>,
    },
    Steps {
        walk: String,
        input: Box<Node>,
        #[serde(default, deserialize_with = "read_optional_number")]
        depth: Option<f64>,
    },
    ReverseSteps {
        walk: String,
        input: Box<Node>,
        #[serde(default, deserialize_with = "read_optional_number")]
        depth: Option<f64>,
    },
    Rewrites {
        walk: String,
        input: Box<Node>,
    },
    Shortest {
        input: Box<Node>,
        #[serde(deserialize_with = "read_number")]
        k: f64,
    },
    Count {
        input: Box<Node>,
    },
    All {
        input: Box<Node>,
    },
    Paths {
        walk: String,
        cross: Option<Entry>,
        sources: Box<Node>,
        targets: Box<Node>,
    },
    IntroducedBy {
        packages: Box<Node>,
        cross: Option<Entry>,
    },
    Variants {
        workspaces: Option<Box<Node>>,
    },
    Dependents {
        packages: Box<Node>,
        #[serde(default, deserialize_with = "read_optional_number")]
        depth: Option<f64>,
        cross: Option<Entry>,
    },
    Dependencies {
        packages: Box<Node>,
        #[serde(default, deserialize_with = "read_optional_number")]
        depth: Option<f64>,
        cross: Option<Entry>,
    },
    Why {
        packages: Box<Node>,
        #[serde(deserialize_with = "read_number")]
        k: f64,
        sources: Option<Box<Node>>,
        cross: Option<Entry>,
        total: bool,
        #[serde(rename = "bySource")]
        by_source: bool,
    },
    Dropped {
        packages: Box<Node>,
        sources: Option<Box<Node>>,
        cross: Option<Entry>,
        #[serde(rename = "bySource")]
        by_source: bool,
    },
    Explain {
        packages: Box<Node>,
        overlays: Vec<String>,
        sources: Option<Box<Node>>,
        cross: Option<Entry>,
    },
    Reaches {
        input: Box<Node>,
    },
    Graph {
        input: Box<Node>,
    },
    Sources {
        input: Box<Node>,
    },
}

// JSON null is a value to compare with, unlike an absent member.
fn present<'de, D: serde::Deserializer<'de>>(read: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(read).map(Some)
}

impl Node {
    pub fn name(&self) -> &'static str {
        match self {
            Node::Nodes { .. } => "nodes",
            Node::Follow { .. } => "follow",
            Node::Listers { .. } => "listers",
            Node::Subjects { .. } => "subjects",
            Node::At { .. } => "at",
            Node::Under { .. } => "under",
            Node::Up { .. } => "up",
            Node::Ends { .. } => "ends",
            Node::Where { .. } => "where",
            Node::Set { .. } => "set",
            Node::Let { .. } => "let",
            Node::Ref { .. } => "ref",
            Node::Occurrences { .. } => "occurrences",
            Node::Direct { .. } => "direct",
            Node::Reaching { .. } => "reaching",
            Node::Steps { .. } => "steps",
            Node::ReverseSteps { .. } => "reverseSteps",
            Node::Rewrites { .. } => "rewrites",
            Node::Shortest { .. } => "shortest",
            Node::Count { .. } => "count",
            Node::All { .. } => "all",
            Node::Paths { .. } => "paths",
            Node::Why { .. } => "why",
            Node::Dropped { .. } => "dropped",
            Node::IntroducedBy { .. } => "introducedBy",
            Node::Dependents { .. } => "dependents",
            Node::Dependencies { .. } => "dependencies",
            Node::Variants { .. } => "variants",
            Node::Explain { .. } => "explain",
            Node::Reaches { .. } => "reaches",
            Node::Graph { .. } => "graph",
            Node::Sources { .. } => "sources",
        }
    }

    /// The overlays the query reads, each once.
    pub fn overlays(&self) -> Vec<String> {
        let mut found = Vec::new();
        self.overlays_into(&mut found, &mut HashSet::default());
        found
    }

    fn overlays_into<'a>(&'a self, found: &mut Vec<String>, seen: &mut HashSet<&'a str>) {
        let (named, children) = self.parts();
        for name in named {
            if seen.insert(name) {
                found.push(name.clone());
            }
        }
        for child in children.into_iter().flatten() {
            child.overlays_into(found, seen);
        }
    }

    fn parts(&self) -> (&[String], [Option<&Node>; 2]) {
        match self {
            Node::Nodes { .. } | Node::Subjects { .. } | Node::Ref { .. } => (&[], [None, None]),
            Node::Where { input, overlay, .. } => {
                (std::slice::from_ref(overlay), [Some(input), None])
            }
            Node::Follow { input, .. }
            | Node::Listers { input, .. }
            | Node::Under { input, .. }
            | Node::Up { input, .. }
            | Node::Ends { input }
            | Node::Occurrences { input, .. }
            | Node::Direct { input }
            | Node::Reaching { input }
            | Node::Steps { input, .. }
            | Node::ReverseSteps { input, .. }
            | Node::Rewrites { input, .. }
            | Node::Shortest { input, .. }
            | Node::Count { input }
            | Node::All { input }
            | Node::Reaches { input }
            | Node::Graph { input }
            | Node::Sources { input } => (&[], [Some(input), None]),
            Node::At { input, nodes } => (&[], [Some(input), Some(nodes)]),
            Node::Set { left, right, .. } => (&[], [Some(left), Some(right)]),
            Node::Let { value, body, .. } => (&[], [Some(value), Some(body)]),
            Node::Paths {
                sources, targets, ..
            } => (&[], [Some(sources), Some(targets)]),
            Node::IntroducedBy { packages, .. }
            | Node::Dependents { packages, .. }
            | Node::Dependencies { packages, .. } => (&[], [Some(packages), None]),
            Node::Why {
                packages, sources, ..
            }
            | Node::Dropped {
                packages, sources, ..
            } => (&[], [Some(packages), sources.as_deref()]),
            Node::Explain {
                packages,
                overlays,
                sources,
                ..
            } => (overlays, [Some(packages), sources.as_deref()]),
            Node::Variants { workspaces } => (&[], [workspaces.as_deref(), None]),
        }
    }

    pub fn parse(json: &str) -> Done<Node> {
        serde_json::from_str(json)
            .map_err(|problem| Fail::Error(format!("The engine cannot read the query: {problem}")))
    }
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    #[serde(deserialize_with = "read_number")]
    pub max_depth: f64,
    #[serde(deserialize_with = "read_number")]
    pub max_nodes: f64,
    #[serde(deserialize_with = "read_number")]
    pub max_param_values: f64,
}

pub const LIMITS: Limits = Limits {
    max_depth: 64.0,
    max_nodes: 4096.0,
    max_param_values: 100_000.0,
};

fn is_safe_integer(value: f64) -> bool {
    value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER as f64
}

#[derive(Clone, PartialEq, Eq)]
enum Sort {
    Nodes(Vec<i32>),
    Subjects(String),
    Occurrences(String),
    Rewrites,
    Relation { walk: String, sources: Vec<i32> },
    Count,
    Shortest,
    All,
    Reaches,
    Graph,
    Why,
    Dropped,
    Variants,
    Explain,
}

impl Sort {
    fn name(&self) -> String {
        match self {
            Sort::Nodes(_) => "nodes".into(),
            Sort::Subjects(kind) => format!("subjects:{kind}"),
            Sort::Occurrences(kind) => format!("occurrences:{kind}"),
            Sort::Rewrites => "rewrites".into(),
            Sort::Relation { walk, .. } => format!("paths:{walk}"),
            Sort::Count => "count".into(),
            Sort::Shortest => "shortest".into(),
            Sort::All => "all".into(),
            Sort::Reaches => "reaches".into(),
            Sort::Graph => "graph".into(),
            Sort::Why => "why".into(),
            Sort::Dropped => "dropped".into(),
            Sort::Variants => "variants".into(),
            Sort::Explain => "explain".into(),
        }
    }
}

fn positive(value: f64, what: &str, op: &str) -> Done<()> {
    if !is_safe_integer(value) || value < 1.0 {
        return query_error(
            Rule::Limit,
            format!("{op} takes a positive whole {what}, not {}", number(value)),
        );
    }
    Ok(())
}

fn crossed_into(walk: &Walk, crosses: bool) -> Done<Option<i32>> {
    match (crosses, walk.cross) {
        (true, None) => query_error(
            Rule::Spec,
            format!("Walk {} crosses into nothing", walk.name),
        ),
        (true, Some(crossing)) => Ok(Some(crossing.into)),
        (false, _) => Ok(None),
    }
}

fn takes<T>(op: &str, wanted: &str, found: &Sort) -> Done<T> {
    query_error(
        Rule::Sort,
        format!("{op} takes {wanted}, not {}", found.name()),
    )
}

pub struct Plan {
    pub sort: String,
    pub params: Vec<String>,
}

struct Compiler<'a> {
    spec: &'a Spec,
    overlay_kind: &'a dyn Fn(&str) -> Option<String>,
    limits: Limits,
    params: Vec<String>,
    count: f64,
    scopes: Vec<HashMap<String, Sort>>,
}

pub fn compile(
    spec: &Spec,
    node: &Node,
    overlay_kind: &dyn Fn(&str) -> Option<String>,
    limits: Limits,
) -> Done<Plan> {
    let mut compiler = Compiler {
        spec,
        overlay_kind,
        limits,
        params: Vec::new(),
        count: 0.0,
        scopes: vec![HashMap::default()],
    };
    let sort = compiler.sort_of(node, 0.0)?;
    if let Sort::Relation { .. } = sort {
        return query_error(
            Rule::Sort,
            format!(
                "A query answers nodes, subjects or a selector, not {}",
                sort.name()
            ),
        );
    }
    let mut params = compiler.params;
    params.sort_by(|a, b| compare_code_units(a, b));
    params.dedup();
    Ok(Plan {
        sort: sort.name(),
        params,
    })
}

impl<'a> Compiler<'a> {
    fn subject(&self, kind: &str) -> Done<&Subject> {
        match self.spec.subject(kind) {
            Some(subject) => Ok(subject),
            None => query_error(Rule::Spec, format!("The spec has no subject kind {kind}")),
        }
    }

    fn node_kind(&self, kind: &str) -> Done<(i32, &Kind)> {
        match self.spec.kind_named(kind) {
            Some(at) => Ok((at as i32, &self.spec.kinds[at])),
            None => query_error(Rule::Spec, format!("The spec has no kind {kind}")),
        }
    }

    fn lifted(&self, from: &str, to: &str) -> Done<()> {
        self.subject(from)?;
        self.subject(to)?;
        if from == to || self.spec.lift_chain(from, to).is_none() {
            return query_error(Rule::Spec, format!("No lift takes {from} subjects to {to}"));
        }
        Ok(())
    }

    fn walk_of(&self, name: &str) -> Done<&Walk> {
        match self.spec.walk(name) {
            Some(walk) => Ok(walk),
            None => query_error(Rule::Spec, format!("The spec has no walk {name}")),
        }
    }

    fn nodes(&mut self, input: &Node, depth: f64, op: &str) -> Done<Vec<i32>> {
        match self.sort_of(input, depth)? {
            Sort::Nodes(kinds) => Ok(kinds),
            found => takes(op, "nodes", &found),
        }
    }

    fn subjects(&mut self, input: &Node, depth: f64, op: &str) -> Done<String> {
        match self.sort_of(input, depth)? {
            Sort::Subjects(kind) => Ok(kind),
            found => takes(op, "subjects", &found),
        }
    }

    fn occurrences(&mut self, input: &Node, depth: f64, op: &str) -> Done<String> {
        match self.sort_of(input, depth)? {
            Sort::Occurrences(kind) => Ok(kind),
            found => takes(op, "occurrences", &found),
        }
    }

    fn relation(&mut self, input: &Node, depth: f64, op: &str) -> Done<Vec<i32>> {
        match self.sort_of(input, depth)? {
            Sort::Relation { sources, .. } => Ok(sources),
            found => takes(op, "paths", &found),
        }
    }

    // The domain walk and the kinds its sources may be, checking `packages` and `sources`.
    fn domain_sources(
        &mut self,
        packages: &Node,
        sources: Option<&Node>,
        crosses: bool,
        op: &str,
        depth: f64,
    ) -> Done<(&'a Walk, Vec<i32>)> {
        let (domain, walk) = self.spec.domain_walk()?;
        crossed_into(walk, crosses)?;
        let allowed: Vec<i32> = std::iter::once(walk.from)
            .chain(walk.cross.map(|crossing| crossing.into))
            .collect();
        self.kinds_within(packages, &[domain.package], op, "packages", depth)?;
        if let Some(sources) = sources {
            self.kinds_within(sources, &allowed, op, "sources", depth)?;
        }
        Ok((walk, allowed))
    }

    fn kinds_within(
        &mut self,
        input: &Node,
        allowed: &[i32],
        about: &str,
        what: &str,
        depth: f64,
    ) -> Done<Vec<i32>> {
        let kinds = self.nodes(input, depth, about)?;
        if let Some(&other) = kinds.iter().find(|kind| !allowed.contains(kind)) {
            return query_error(
                Rule::Sort,
                format!(
                    "{about} takes {what} of {{{}}}, not {}",
                    self.kind_names(allowed),
                    self.kind_names(&[other])
                ),
            );
        }
        Ok(kinds)
    }

    fn kind_names(&self, kinds: &[i32]) -> String {
        kinds
            .iter()
            .filter_map(|&kind| self.spec.kind(kind))
            .map(|kind| kind.name.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    }

    fn arg(&mut self, value: &Option<Arg>) {
        if let Some(Arg::Param { name }) = value {
            self.params.push(name.clone());
        }
    }

    fn sort_of(&mut self, at: &Node, depth: f64) -> Done<Sort> {
        if depth > self.limits.max_depth {
            return query_error(
                Rule::Limit,
                format!(
                    "The query nests deeper than {}",
                    number(self.limits.max_depth)
                ),
            );
        }
        self.count += 1.0;
        if self.count > self.limits.max_nodes {
            return query_error(
                Rule::Limit,
                format!(
                    "The query has more than {} nodes",
                    number(self.limits.max_nodes)
                ),
            );
        }
        let deeper = depth + 1.0;
        let op = at.name();
        Ok(match at {
            Node::Nodes {
                kind,
                field,
                match_,
                ..
            } => {
                let (at, spec_kind) = self.node_kind(kind)?;
                match (field, match_) {
                    (None, None) => {}
                    (Some(field), Some(_)) => {
                        if spec_kind.field(field).is_none() {
                            return query_error(
                                Rule::Spec,
                                format!("Kind {kind} has no field {field}"),
                            );
                        }
                    }
                    _ => {
                        return query_error(
                            Rule::Sort,
                            "nodes takes field and match together".into(),
                        );
                    }
                }
                self.arg(match_);
                Sort::Nodes(vec![at])
            }
            Node::Follow { input, slot } => {
                let kinds = self.nodes(input, deeper, op)?;
                let having: Vec<(&Kind, usize)> = kinds
                    .iter()
                    .filter_map(|&kind| {
                        let kind = self.spec.kind(kind)?;
                        Some((kind, kind.role(slot)?))
                    })
                    .collect();
                if having.is_empty() {
                    let names: Vec<&str> = kinds
                        .iter()
                        .filter_map(|&kind| self.spec.kind(kind))
                        .map(|kind| kind.name.as_str())
                        .collect();
                    return query_error(
                        Rule::Spec,
                        format!("No kind of {{{}}} has slot {slot}", names.join(", ")),
                    );
                }
                Sort::Nodes(sorted_unique(
                    having.iter().flat_map(|&(kind, role)| kind.targets(role)),
                ))
            }
            Node::Listers { input, slot, kind } => {
                let (at, spec_kind) = self.node_kind(kind)?;
                if spec_kind.role(slot).is_none() {
                    return query_error(Rule::Spec, format!("Kind {kind} has no slot {slot}"));
                }
                self.nodes(input, deeper, op)?;
                Sort::Nodes(vec![at])
            }
            Node::Subjects {
                kind,
                field,
                match_,
            } => {
                let subject = self.subject(kind)?;
                match (field, match_) {
                    (None, None) => {}
                    (Some(field), Some(_)) => {
                        let Some((of, anchor)) = subject
                            .anchor()
                            .and_then(|at| subject.levels.get(at))
                            .map(Level::kind)
                            .and_then(|of| self.spec.kind(of).map(|anchor| (of, anchor)))
                        else {
                            return query_error(
                                Rule::Spec,
                                format!("Subject kind {kind} names no anchor"),
                            );
                        };
                        if subject
                            .levels
                            .iter()
                            .filter(|level| level.kind() == of)
                            .count()
                            != 1
                        {
                            return query_error(
                                Rule::Sort,
                                format!(
                                    "subjects takes a field of a kind at one level of {kind}, not {}",
                                    anchor.name
                                ),
                            );
                        }
                        if anchor.field(field).is_none() {
                            return query_error(
                                Rule::Spec,
                                format!("Kind {} has no field {field}", anchor.name),
                            );
                        }
                    }
                    _ => {
                        return query_error(
                            Rule::Sort,
                            "subjects takes field and match together".into(),
                        );
                    }
                }
                self.arg(match_);
                Sort::Subjects(kind.clone())
            }
            Node::Up { input, kind } => {
                let from = self.subjects(input, deeper, op)?;
                self.lifted(&from, kind)?;
                Sort::Subjects(kind.clone())
            }
            Node::Under { input, kind } => {
                let to = self.subjects(input, deeper, op)?;
                self.lifted(kind, &to)?;
                Sort::Subjects(kind.clone())
            }
            Node::At { input, nodes } => {
                let kind = self.subjects(input, deeper, op)?;
                let kinds = self.nodes(nodes, deeper, op)?;
                let levels = &self.subject(&kind)?.levels;
                let unplaced = kinds
                    .iter()
                    .find(|&&node| levels.iter().filter(|level| level.kind() == node).count() != 1);
                if let Some(&node) = unplaced {
                    return query_error(
                        Rule::Sort,
                        format!(
                            "at takes nodes of kinds at one level of {kind} each, not {}",
                            self.kind_names(&[node])
                        ),
                    );
                }
                Sort::Subjects(kind)
            }
            Node::Ends { input } => {
                let kind = self.subjects(input, deeper, op)?;
                let Some(last) = self.subject(&kind)?.levels.last() else {
                    return error(format!("Subject kind {kind} has no levels"));
                };
                Sort::Nodes(vec![last.kind()])
            }
            Node::Where {
                input,
                overlay,
                test,
                equals,
                via,
                ..
            } => {
                if *test == Test::Eq && equals.is_none() {
                    return query_error(Rule::Value, "eq takes a JSON value".into());
                }
                let input = self.subjects(input, deeper, op)?;
                let Some(kind) = (self.overlay_kind)(overlay) else {
                    return query_error(
                        Rule::Overlay,
                        format!("No overlay {overlay} names subjects"),
                    );
                };
                let tested = match via {
                    None => &input,
                    Some(via) => {
                        self.lifted(&input, via)?;
                        via
                    }
                };
                if &kind != tested {
                    return query_error(
                        Rule::Overlay,
                        format!("Overlay {overlay} names {kind} subjects, not {tested}"),
                    );
                }
                Sort::Subjects(input)
            }
            Node::Set {
                operation,
                left,
                right,
            } => {
                let left = self.sort_of(left, deeper)?;
                let right = self.sort_of(right, deeper)?;
                match (left, right) {
                    (Sort::Nodes(left), Sort::Nodes(right)) => Sort::Nodes(match operation {
                        SetOperation::Union => sorted_unique(left.into_iter().chain(right)),
                        SetOperation::Intersect => left
                            .into_iter()
                            .filter(|kind| right.contains(kind))
                            .collect(),
                        SetOperation::Except => left,
                    }),
                    (Sort::Subjects(left), Sort::Subjects(right)) if left == right => {
                        Sort::Subjects(left)
                    }
                    (left, right) => {
                        return query_error(
                            Rule::Sort,
                            format!(
                                "{} of {} and {}",
                                operation.name(),
                                left.name(),
                                right.name()
                            ),
                        );
                    }
                }
            }
            Node::Let { name, value, body } => {
                let value = self.sort_of(value, deeper)?;
                let mut scope = self.scopes.last().cloned().unwrap_or_default();
                scope.insert(name.clone(), value);
                self.scopes.push(scope);
                let body = self.sort_of(body, deeper);
                self.scopes.pop();
                body?
            }
            Node::Ref { name } => match self.scopes.last().and_then(|scope| scope.get(name)) {
                Some(bound) => bound.clone(),
                None => return query_error(Rule::Ref, format!("{name} is not bound")),
            },
            Node::Occurrences { kind, input } => {
                self.subject(kind)?;
                self.nodes(input, deeper, op)?;
                Sort::Occurrences(kind.clone())
            }
            Node::Direct { input } => match self.sort_of(input, deeper)? {
                Sort::Occurrences(kind) => Sort::Occurrences(kind),
                Sort::Subjects(kind) => {
                    if !matches!(self.subject(&kind)?.levels.last(), Some(Level::Walk { .. })) {
                        return query_error(
                            Rule::Spec,
                            format!("direct takes subjects ending in a walk, not {kind}"),
                        );
                    }
                    Sort::Subjects(kind)
                }
                found => return takes(op, "subjects", &found),
            },
            Node::Reaching { input } => Sort::Subjects(self.occurrences(input, deeper, op)?),
            Node::Steps { walk, input, depth } | Node::ReverseSteps { walk, input, depth } => {
                let node = self.walk_of(walk)?.node;
                if let Some(depth) = depth {
                    positive(*depth, "depth", op)?;
                }
                self.nodes(input, deeper, op)?;
                Sort::Nodes(vec![node])
            }
            Node::Rewrites { walk, input } => {
                self.walk_of(walk)?;
                self.nodes(input, deeper, op)?;
                Sort::Rewrites
            }
            Node::Paths {
                walk,
                cross,
                sources,
                targets,
            } => {
                let spec_walk = self.walk_of(walk)?;
                let (from, node) = (spec_walk.from, spec_walk.node);
                let into = crossed_into(spec_walk, cross.is_some())?;
                let allowed: Vec<i32> = std::iter::once(from).chain(into).collect();
                let about = format!("paths over {walk}");
                let sources = self.kinds_within(sources, &allowed, &about, "sources", deeper)?;
                self.kinds_within(targets, &[node], &about, "targets", deeper)?;
                Sort::Relation {
                    walk: walk.clone(),
                    sources,
                }
            }
            Node::IntroducedBy { packages, cross } => {
                let (domain, walk) = self.spec.domain_walk()?;
                let uses = self.subject(domain.uses()?)?.name.clone();
                crossed_into(walk, cross.is_some())?;
                self.kinds_within(packages, &[domain.package], op, "packages", deeper)?;
                Sort::Subjects(uses)
            }
            Node::Variants { workspaces } => {
                let (domain, _) = self.spec.domain_walk()?;
                let workspace = self.subject(domain.workspace()?)?.name.clone();
                self.subject(domain.reads()?)?;
                if let Some(workspaces) = workspaces {
                    let kind = self.subjects(workspaces, deeper, op)?;
                    if kind != workspace {
                        return query_error(
                            Rule::Sort,
                            format!("{op} takes workspaces of {workspace}, not {kind}"),
                        );
                    }
                }
                Sort::Variants
            }
            Node::Dependents {
                packages,
                depth,
                cross,
            }
            | Node::Dependencies {
                packages,
                depth,
                cross,
            } => {
                let (domain, walk) = self.spec.domain_walk()?;
                self.walk_of(domain.unreached()?)?;
                crossed_into(walk, cross.is_some())?;
                if let Some(depth) = depth {
                    positive(*depth, "depth", op)?;
                }
                self.kinds_within(packages, &[domain.package], op, "packages", deeper)?;
                Sort::Nodes(vec![domain.package])
            }
            Node::Why {
                packages,
                k,
                sources,
                cross,
                ..
            } => {
                self.domain_sources(packages, sources.as_deref(), cross.is_some(), op, deeper)?;
                positive(*k, "k", op)?;
                Sort::Why
            }
            Node::Dropped {
                packages,
                sources,
                cross,
                ..
            } => {
                self.domain_sources(packages, sources.as_deref(), cross.is_some(), op, deeper)?;
                Sort::Dropped
            }
            Node::Explain {
                packages,
                overlays,
                sources,
                cross,
            } => {
                let (walk, allowed) =
                    self.domain_sources(packages, sources.as_deref(), cross.is_some(), op, deeper)?;
                let mut named = HashSet::default();
                for overlay in overlays {
                    if !named.insert(overlay) {
                        return query_error(
                            Rule::Overlay,
                            format!("{op} names overlay {overlay} twice"),
                        );
                    }
                    let Some(kind) = (self.overlay_kind)(overlay) else {
                        return query_error(
                            Rule::Overlay,
                            format!("No overlay {overlay} names subjects"),
                        );
                    };
                    let Some(last) = self.subject(&kind)?.levels.last() else {
                        return error(format!("Subject kind {kind} has no levels"));
                    };
                    if last.kind() != walk.node && !allowed.contains(&last.kind()) {
                        return query_error(
                            Rule::Sort,
                            format!(
                                "{op} takes overlays ending in the walk's nodes or sources, not {overlay} of {kind}"
                            ),
                        );
                    }
                }
                Sort::Explain
            }
            Node::Reaches { input } => {
                self.relation(input, deeper, op)?;
                Sort::Reaches
            }
            Node::Graph { input } => {
                self.relation(input, deeper, op)?;
                Sort::Graph
            }
            Node::Sources { input } => Sort::Nodes(self.relation(input, deeper, op)?),
            Node::Shortest { input, k } => {
                self.relation(input, deeper, op)?;
                positive(*k, "k", op)?;
                Sort::Shortest
            }
            Node::All { input } => {
                self.relation(input, deeper, op)?;
                Sort::All
            }
            Node::Count { input } => {
                self.relation(input, deeper, op)?;
                Sort::Count
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::Node;

    #[test]
    fn refuses_an_operand_its_op_does_not_take() {
        let stop = r#"{"op":"nodes","kind":"stop"}"#;
        assert!(Node::parse(&format!(r#"{{"op":"follow","input":{stop},"slot":"at"}}"#)).is_ok());
        let kinded = format!(r#"{{"op":"follow","input":{stop},"slot":"at","kind":"place"}}"#);
        assert!(Node::parse(&kinded).is_err());
    }

    #[test]
    fn names_each_overlay_once() {
        let stop = r#"{"op":"nodes","kind":"stop"}"#;
        let tested = |input: &str, overlay: &str| {
            format!(
                r#"{{"op":"where","input":{input},"overlay":"{overlay}","test":"exists","negate":false}}"#
            )
        };
        let packages = tested(&tested(stop, "b"), "a");
        let sources = tested(stop, "c");
        let explained = format!(
            r#"{{"op":"explain","packages":{packages},"overlays":["d","a"],"sources":{sources}}}"#
        );
        let node = format!(
            r#"{{"op":"set","operation":"union","left":{explained},"right":{}}}"#,
            tested(stop, "b")
        );
        let overlays = Node::parse(&node).map(|node| node.overlays());
        assert_eq!(
            overlays.ok(),
            Some(
                vec!["d", "a", "b", "c"]
                    .into_iter()
                    .map(String::from)
                    .collect()
            )
        );
    }
}
