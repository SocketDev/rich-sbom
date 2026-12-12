use crate::graph::document::{Document, NodeProblem, Problem, Read, read_document};
use crate::graph::layout::Layout;
use crate::graph::nodes::{Alike, forward_break, list_break, node_breaks};
use crate::graph::records::Records;
use crate::graph::unknown::UnknownParts;
use crate::graph::within::reached_within_breaks;
use crate::spec::{Arity, Spec};
use crate::util::interner::Symbol;
use crate::util::lists::{Lists, for_each_strongly_connected};
use crate::util::refine::{Rankable, rank_in_order};
use crate::work::Done;

/// The spec's rules on a document's graph records; overlays are the host's.
/// Breaks of a record's members or targets are reported alone, as later rules
/// read edges.
pub fn core_problems(spec: &Spec, json: &[u8]) -> Done<Vec<Problem>> {
    Ok(core_graph(spec, json)?.problems)
}

/// A document's breaks of the spec's own rules, and its graph where it has none.
pub struct Core {
    pub problems: Vec<Problem>,
    pub graph: Option<(Layout, Records)>,
    /// The blocks and members the spec does not know, where the layout holds.
    pub unknown: UnknownParts,
}

/// What validating finds: the breaks, the parts the reader skips (E3),
/// and the workspaces whose W13 it cannot judge for them.
#[derive(Debug, Default)]
pub struct Validation {
    pub problems: Vec<Problem>,
    pub unknown: UnknownParts,
    pub unchecked: Vec<Problem>,
}

pub fn core_graph(spec: &Spec, json: &[u8]) -> Done<Core> {
    let Document {
        mut layout,
        records,
        mut empty,
        mut problems,
        unscoped,
    } = match read_document(spec, json)? {
        Read::Layout(problem) => {
            return Ok(Core {
                problems: vec![problem],
                graph: None,
                unknown: UnknownParts::default(),
            });
        }
        Read::Records(document) => *document,
    };
    let unknown = std::mem::take(&mut layout.unknown);
    let broken = |problems| {
        Ok(Core {
            problems,
            graph: None,
            unknown: unknown.clone(),
        })
    };
    let placed = |problems: Vec<NodeProblem>| -> Vec<Problem> {
        problems
            .into_iter()
            .map(|problem| problem.placed(spec, &layout))
            .chain(unscoped.iter().cloned())
            .collect()
    };
    let named = |position: i32| layout.named(spec, position as usize);
    let rules = &spec.rules;
    let size = records.size;
    let present: Vec<i32> = (0..size as i32).filter(|&at| records.has(at)).collect();
    let form_of = |at: i32| {
        let kind = &spec.kinds[records.kind_of(at) as usize];
        &kind.forms[records.form_of(at).unwrap_or(0)]
    };

    let stopping = [&rules.target, &rules.member, &rules.form];
    if problems
        .iter()
        .any(|problem| stopping.contains(&&problem.rule))
    {
        return broken(placed(problems));
    }

    empty.sort_unstable();
    let mut empty = empty.into_iter().peekable();
    for &at in &present {
        for rule in node_breaks(spec, &records, at, Alike::Break) {
            problems.push(NodeProblem::at(
                &rule.rule,
                at as usize,
                rule.detail.clone(),
            ));
        }
        if let Some(detail) = list_break(spec, &records, at) {
            problems.push(NodeProblem::at(&rules.lists, at as usize, detail));
        }
        while let Some((_, slot)) = empty.next_if(|&(record, _)| record == at as usize) {
            let name = &form_of(at).slots[slot].name;
            problems.push(NodeProblem::at(
                &rules.empty_list,
                at as usize,
                format!("{name} is empty"),
            ));
        }
    }

    let of_kind = |kind: i32| -> Vec<i32> {
        present
            .iter()
            .copied()
            .filter(|&at| records.kind_of(at) == kind)
            .collect()
    };
    if let Some(within) = &spec.reached_within {
        let kind = &spec.kinds[within.kind as usize];
        let form = &kind.forms[within.form];
        let target = &form.slots[within.target].target;
        let breaks = reached_within_breaks(
            within,
            &records,
            &of_kind(within.kind),
            &of_kind(within.scope),
            None,
        );
        for (workspace, member) in breaks {
            problems.push(NodeProblem::at(
                &within.rule,
                workspace as usize,
                format!(
                    "a {} {} names {} of no {target} here",
                    form.name,
                    kind.name,
                    named(member)
                ),
            ));
        }
    }

    let mut acyclic = Lists::default();
    let mut cycle_edges = Lists::default();
    for at in 0..size as i32 {
        if records.has(at) {
            let kind = records.kind_of(at);
            let form = records.form_of(at).unwrap_or(0);
            for slot in 0..form_of(at).slots.len() {
                let cyclic = spec.cycles.edge(kind, form, slot).is_some();
                let in_cycle = spec
                    .references
                    .edge(kind, form, slot)
                    .is_some_and(|edge| edge.within_cycle);
                for &to in records.list(at, slot) {
                    if !cyclic {
                        acyclic.targets.push(to);
                    }
                    if in_cycle {
                        cycle_edges.targets.push(to);
                    }
                }
            }
        }
        for lists in [&mut acyclic, &mut cycle_edges] {
            lists.start.push(lists.targets.len() as i32);
        }
    }
    for_each_strongly_connected(&acyclic, &mut |members| {
        let first = members[0];
        if members.len() > 1 || acyclic.of(first).contains(&first) {
            problems.push(NodeProblem::at(
                &spec.cycles.rule,
                first as usize,
                format!(
                    "a cycle of {} records passes through none of the edges a cycle may pass through",
                    members.len()
                ),
            ));
        }
    });
    drop(acyclic);

    let mut component = vec![-1i32; size];
    let mut components = 0;
    for_each_strongly_connected(&cycle_edges, &mut |members| {
        for &member in members.iter() {
            component[member as usize] = components;
        }
        components += 1;
    });
    for &at in &present {
        let one_cycle = |from: i32, to: i32| component[from as usize] == component[to as usize];
        if let Some(detail) = forward_break(spec, &records, at, one_cycle, named) {
            problems.push(NodeProblem::at(&spec.references.rule, at as usize, detail));
        }
    }
    drop((component, cycle_edges));

    let mut reached = vec![false; size];
    let mut pending = of_kind(spec.roots);
    while let Some(at) = pending.pop() {
        if reached[at as usize] {
            continue;
        }
        reached[at as usize] = true;
        if records.has(at) {
            for slot in 0..form_of(at).slots.len() {
                pending.extend_from_slice(records.list(at, slot));
            }
        }
    }
    let root = spec
        .kind(spec.roots)
        .map_or("undefined", |kind| kind.name.as_str());
    for &at in &present {
        if !reached[at as usize] {
            problems.push(NodeProblem::at(
                &rules.reachable,
                at as usize,
                format!("not reachable from a {root}"),
            ));
        }
    }

    let mut index_of = vec![-1i32; size];
    for (index, &at) in present.iter().enumerate() {
        index_of[at as usize] = index as i32;
    }
    let mut nodes = Rankable::new();
    for &at in &present {
        for (slot, declared) in form_of(at).slots.iter().enumerate() {
            for &to in records.list(at, slot) {
                nodes.target(index_of[to as usize]);
            }
            nodes.end_list(declared.arity != Arity::Set);
        }
        nodes.end_node();
    }
    let label = |index: u32| {
        let at = present[index as usize];
        let strings = records.strings_of(at).iter();
        (
            records.kind_of(at),
            records.form_of(at),
            strings.map(|string| string.map(Symbol::first_seen)),
        )
    };
    // W8 reads only which records share a rank, so any order of labels will do.
    let ranks = rank_in_order(&nodes, |a, b| {
        let ((kind, form, strings), (other_kind, other_form, other_strings)) = (label(a), label(b));
        (kind, form)
            .cmp(&(other_kind, other_form))
            .then_with(|| strings.cmp(other_strings))
    });
    let mut first_of_class = vec![-1i32; present.len()];
    for (index, rank) in ranks.into_iter().enumerate() {
        let at = present[index];
        let first = &mut first_of_class[rank as usize];
        if *first < 0 {
            *first = at;
        } else {
            problems.push(NodeProblem::at(
                &rules.shared,
                at as usize,
                format!("equal to {}", named(*first)),
            ));
        }
    }
    let problems = placed(problems);
    let graph = problems.is_empty().then_some((layout, records));
    Ok(Core {
        problems,
        graph,
        unknown,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::graph::records::Records;
    use crate::testing::ROUTES;
    use crate::util::i_json::GRAPH_MAX_DEPTH;
    use crate::work::Fail;

    type Found = (String, Option<String>, Option<usize>, String);

    fn problems(json: &str) -> Vec<Found> {
        let spec = Spec::compile(ROUTES).expect("a spec");
        core_problems(&spec, json.as_bytes())
            .expect("a document of JSON")
            .into_iter()
            .map(
                |Problem {
                     rule,
                     block,
                     at,
                     detail,
                 }| (rule, block, at, detail),
            )
            .collect()
    }

    fn found(rule: &str, block: &str, at: usize, detail: &str) -> Found {
        (rule.into(), Some(block.into()), Some(at), detail.into())
    }

    fn alone(rule: &str, detail: &str) -> Found {
        (rule.into(), None, None, detail.into())
    }

    fn doc(blocks: &str) -> String {
        format!(r#"{{ "spec": "routes", "version": 1, {blocks} }}"#)
    }

    #[test]
    fn reports_a_document_of_no_object_alone() {
        assert_eq!(
            problems(r#"[{ "spec": "routes", "version": 1 }]"#),
            [alone("R0", "the document is no JSON object")]
        );
    }

    #[test]
    fn reports_a_break_of_the_header_before_one_of_the_blocks() {
        assert_eq!(
            problems(r#"{ "r": [], "spec": "routes", "version": 2 }"#),
            [alone("R0", "no reader for version 2")]
        );
        assert_eq!(
            problems(r#"{ "version": "1", "spec": "routes" }"#),
            [alone(
                "R0",
                "the document's version is a string, not a number"
            )]
        );
        assert_eq!(
            problems(r#"{ "version": 1 }"#),
            [alone("R0", "the document's spec is not routes")]
        );
    }

    #[test]
    fn reports_blocks_out_of_order_empty_or_no_list() {
        assert_eq!(
            problems(&doc(r#""r": [{ "s": [0] }], "s": [{}]"#)),
            [alone("R6", "s is out of its place")]
        );
        assert_eq!(
            problems(&doc(r#""s": [], "r": [{ "s": [0] }]"#)),
            [alone("R6", "block s is empty")]
        );
        assert_eq!(
            problems(&doc(r#""s": {}, "r": [{ "s": [0] }]"#)),
            [alone("R6", "block s is no list of records")]
        );
        assert_eq!(
            problems(&doc(r#""x": 1, "s": [{}], "r": [{ "s": [0] }]"#)),
            []
        );
    }

    #[test]
    fn reads_declarations_after_the_nodes_and_before_the_chunks() {
        assert_eq!(
            problems(&doc(
                r#""s": [{}], "r": [{ "s": [0] }], "e": [{}, 1], "c": [2], "o": [3]"#
            )),
            [
                found(
                    "R1",
                    "declaration",
                    1,
                    "R1: declaration 1 is no JSON object"
                ),
                found("R1", "chunk", 0, "R1: chunk 0 is no JSON object"),
                found("R1", "overlay", 0, "R1: overlay 0 is no JSON object"),
            ]
        );
        assert_eq!(
            problems(&doc(
                r#""s": [{}], "r": [{ "s": [0] }], "c": [{}], "e": [{}]"#
            )),
            [alone("R6", "e is out of its place")]
        );
    }

    #[test]
    fn refuses_text_that_is_no_json() {
        let spec = Spec::compile(ROUTES).expect("a spec");
        let refused = "Document text: is no JSON: EOF while parsing an object at line 1 column 1";
        assert!(
            matches!(core_problems(&spec, b"{"), Err(Fail::Text(message)) if message == refused)
        );
        assert!(
            matches!(Records::parse(&spec, b"{"), Err(Fail::Text(message)) if message == refused)
        );
    }

    #[test]
    fn reads_values_as_deep_as_the_limit_and_refuses_deeper() {
        let spec = Spec::compile(ROUTES).expect("a spec");
        let nested = |depth: usize| format!("{}1{}", "[".repeat(depth), "]".repeat(depth));
        let deep = |depth: usize| {
            doc(&format!(
                r#""s": [{{ "more": {} }}], "r": [{{ "s": [0] }}]"#,
                nested(depth)
            ))
        };
        assert_eq!(problems(&deep(GRAPH_MAX_DEPTH - 3)), []);
        let refused = format!("Document text: nests deeper than {GRAPH_MAX_DEPTH}");
        let deeper = deep(GRAPH_MAX_DEPTH - 2);
        assert!(
            matches!(core_problems(&spec, deeper.as_bytes()), Err(Fail::Text(message)) if message == refused)
        );
        assert!(
            matches!(Records::parse(&spec, deeper.as_bytes()), Err(Fail::Text(message)) if message == refused)
        );
    }

    #[test]
    fn refuses_a_repeated_name_and_text_that_is_no_json() {
        let spec = Spec::compile(ROUTES).expect("a spec");
        let broken = doc(r#""s": [{ "n": [0], "x": }]"#);
        assert!(matches!(
            core_problems(&spec, broken.as_bytes()),
            Err(Fail::Text(_))
        ));
        assert!(matches!(
            Records::parse(&spec, broken.as_bytes()),
            Err(Fail::Text(_))
        ));
        let repeated = doc(r#""s": [{ "n": [], "n": 1 }], "r": [{ "s": [0] }]"#);
        let refused = r#"Document text: duplicate member "n""#;
        assert!(
            matches!(core_problems(&spec, repeated.as_bytes()), Err(Fail::Text(message)) if message == refused)
        );
        assert!(
            matches!(Records::parse(&spec, repeated.as_bytes()), Err(Fail::Text(message)) if message == refused)
        );
    }

    #[test]
    fn reads_a_valid_document_as_valid() {
        assert_eq!(problems(&doc(r#""s": [{}], "r": [{ "s": [0] }]"#)), []);
    }

    #[test]
    fn reports_targets_past_their_block_and_records_of_no_object() {
        let read = doc(r#""s": [{ "n": [3] }, 7], "r": [{ "s": [0, -1] }], "o": [1]"#);
        assert_eq!(
            problems(&read),
            [
                found("R4", "stop", 0, "next names no stop at 3"),
                found("R1", "stop", 1, "R1: stop 1 is no JSON object"),
                found("R4", "route", 0, "starts names no stop at -1"),
                found("R1", "overlay", 0, "R1: overlay 0 is no JSON object"),
            ]
        );
        let spec = Spec::compile(ROUTES).expect("a spec");
        assert!(matches!(
            Records::parse(&spec, read.as_bytes()),
            Err(Fail::Record { message, .. }) if message == "R4: stop 0's next names no stop at 3"
        ));
    }

    #[test]
    fn resolves_each_target_in_its_kind_s_block() {
        let spec = Spec::compile(ROUTES).expect("a spec");
        let read = doc(
            r#""s": [{}, { "n": [0] }], "d": [{ "s": 1, "t": 0 }], "r": [{ "s": [1], "d": [0] }]"#,
        );
        let records = Records::parse(&spec, read.as_bytes()).expect("records");
        assert_eq!(records.list(1, 0), [0]);
        assert_eq!(records.list(2, 0), [1]);
        assert_eq!(records.list(2, 1), [0]);
        assert_eq!(records.list(3, 0), [1]);
        assert_eq!(records.list(3, 1), [2]);
    }

    #[test]
    fn reports_cycles_and_equal_records() {
        let read = doc(r#""s": [{ "n": [0] }, { "n": [1] }], "r": [{ "s": [0, 1] }]"#);
        assert_eq!(
            problems(&read),
            [
                found(
                    "R9",
                    "stop",
                    0,
                    "a cycle of 1 records passes through none of the edges a cycle may pass through"
                ),
                found(
                    "R9",
                    "stop",
                    1,
                    "a cycle of 1 records passes through none of the edges a cycle may pass through"
                ),
                found("R9", "stop", 0, "next names the later stop 0"),
                found("R9", "stop", 1, "next names the later stop 1"),
                found("R7", "stop", 1, "equal to stop 0"),
            ]
        );
    }
}
