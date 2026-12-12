use std::cmp::Ordering;

use super::{Numbering, Prefix};
use crate::graph::nodes::slots_of;
use crate::graph::records::Records;
use crate::spec::{Arity, IdentityField, PathTrie, Spec};
use crate::util::interner::Symbol;
use crate::util::js::compare_code_units;
use crate::util::lists::{Lists, for_each_strongly_connected};
use crate::util::refine::{Rankable, rank_in_order};
use crate::work::{Done, Fail};

/// The nodes `starts` reach, in the order a walk first meets them, and each
/// node's index there or -1.
pub(super) fn reachable(spec: &Spec, rows: &Records, starts: &[i32]) -> (Vec<i32>, Vec<i32>) {
    let mut reached = Vec::new();
    let mut local = vec![-1i32; rows.size];
    let mut pending = starts.to_vec();
    while let Some(node) = pending.pop() {
        if local[node as usize] != -1 {
            continue;
        }
        local[node as usize] = reached.len() as i32;
        reached.push(node);
        for slot in 0..slots_of(spec, rows, node).len() {
            pending.extend_from_slice(rows.list(node, slot));
        }
    }
    (reached, local)
}

/// Each node of the roots' kind among the first `size`, in the order they were added.
pub(super) fn roots(spec: &Spec, rows: &Records, size: usize) -> Vec<i32> {
    (0..size as i32)
        .filter(|&node| rows.kind_of(node) == spec.roots)
        .collect()
}

// Each string's rank in code-unit order, by symbol.
fn text_ranks(rows: &Records) -> Vec<u32> {
    let count = rows.string_count();
    let symbol = |id: usize| Symbol::from_first_seen(id as u32);
    let mut order: Vec<usize> = (1..=count).collect();
    order.sort_by(|&x, &y| compare_code_units(rows.resolve(symbol(x)), rows.resolve(symbol(y))));
    let mut rank = vec![0u32; count + 1];
    for (at, id) in order.into_iter().enumerate() {
        rank[id] = at as u32;
    }
    rank
}

impl Prefix {
    /// Numbers what the first `size` nodes' roots reach, which no later node joins.
    pub(super) fn number(&self) -> Done<Numbering> {
        let size = self.size;
        let spec = self.spec();
        let rows = self.records();
        let (reached, local) = reachable(spec, rows, &roots(spec, rows, size));
        let mut edges = Rankable::new();
        for &node in &reached {
            let slots = slots_of(spec, rows, node);
            for (slot, declared) in slots.iter().enumerate() {
                for &target in rows.list(node, slot) {
                    edges.target(local[target as usize]);
                }
                edges.end_list(declared.arity != Arity::Set);
            }
            edges.end_node();
        }
        let text_rank = text_ranks(rows);
        let compare_text = |x: Option<Symbol>, y: Option<Symbol>| match (x, y) {
            (None, None) => Ordering::Equal,
            (None, Some(_)) => Ordering::Less,
            (Some(_), None) => Ordering::Greater,
            (Some(x), Some(y)) => {
                text_rank[x.first_seen() as usize].cmp(&text_rank[y.first_seen() as usize])
            }
        };
        let rank = rank_in_order(&edges, |x, y| {
            let (left, right) = (reached[x as usize], reached[y as usize]);
            let kind = rows.kind_of(left);
            let kinds = kind.cmp(&rows.kind_of(right));
            if kinds != Ordering::Equal {
                return kinds;
            }
            let (left_form, right_form) = (rows.form_of(left), rows.form_of(right));
            let flag =
                |form: Option<usize>, flag: usize| spec.form_has(kind, form.unwrap_or(0), flag);
            for field in &spec.kinds[kind as usize].identity {
                let order = match *field {
                    IdentityField::Flag(at) => flag(left_form, at).cmp(&flag(right_form, at)),
                    IdentityField::String(column) => {
                        compare_text(rows.symbol(left, column), rows.symbol(right, column))
                    }
                };
                if order != Ordering::Equal {
                    return order;
                }
            }
            // Members the spec does not know are one identity field, after its own (§6).
            let known = spec.kinds[kind as usize].strings.len();
            let unknown = |node: i32| rows.strings_of(node).get(known).copied().flatten();
            compare_text(unknown(left), unknown(right))
        });
        let mut by_rank: Vec<usize> = (0..reached.len()).collect();
        by_rank.sort_by_key(|&at| rank[at]);
        let numbering = spec.numbering.as_ref();
        let mut tables: Vec<Vec<i32>> = vec![Vec::new(); spec.kinds.len()];
        for &at in &by_rank {
            let node = reached[at];
            let kind = rows.kind_of(node);
            if Some(kind) != numbering.map(|numbering| numbering.kind) {
                tables[kind as usize].push(node);
            }
        }
        if let Some(numbering) = numbering {
            let rank_of = |node: i32| rank[local[node as usize] as usize];
            let in_rank = |nodes: &[i32]| {
                let mut sorted = nodes.to_vec();
                sorted.sort_by_key(|&node| rank_of(node));
                sorted
            };
            let children = self.children_first(&tables, &in_rank);
            let mut numbered = vec![false; rows.size];
            for &node in &children {
                numbered[node as usize] = true;
            }
            for &node in &reached {
                if rows.kind_of(node) == numbering.kind && !numbered[node as usize] {
                    let name = &spec.kinds[numbering.kind as usize].name;
                    return Err(Fail::Error(format!(
                        "{}: {name} {node} is reached from none of the numbering's roots",
                        numbering.rule
                    )));
                }
            }
            tables[numbering.kind as usize] = children;
        }
        Numbering::new(spec, tables, size)
    }

    fn children_first(
        &self,
        tables: &[Vec<i32>],
        in_rank: &dyn Fn(&[i32]) -> Vec<i32>,
    ) -> Vec<i32> {
        let spec = self.spec();
        let rows = self.records();
        let Some(numbering) = &spec.numbering else {
            return Vec::new();
        };
        let mut roots = Vec::new();
        for &root in &tables[spec.roots as usize] {
            visit(spec, rows, root, &numbering.roots, in_rank, &mut roots);
        }
        let step_is_set = spec.kinds[numbering.kind as usize].arities[numbering.step] == Arity::Set;
        // Vertex 0 points at the roots; vertex v > 0 is node stepped[v - 1].
        let mut stepped: Vec<i32> = Vec::new();
        let mut vertex_of = vec![-1i32; rows.size];
        let mut edges = Lists::default();
        let mut point = |nodes: &[i32], stepped: &mut Vec<i32>, edges: &mut Lists| {
            for &node in nodes {
                let mut vertex = vertex_of[node as usize];
                if vertex < 0 {
                    stepped.push(node);
                    vertex = stepped.len() as i32;
                    vertex_of[node as usize] = vertex;
                }
                edges.targets.push(vertex);
            }
            edges.start.push(edges.targets.len() as i32);
        };
        point(&roots, &mut stepped, &mut edges);
        let mut at = 0;
        while at < stepped.len() {
            let listed = rows.list(stepped[at], numbering.step);
            let targets = if step_is_set {
                in_rank(listed)
            } else {
                listed.to_vec()
            };
            point(&targets, &mut stepped, &mut edges);
            at += 1;
        }
        let mut numbered = Vec::new();
        for_each_strongly_connected(&edges, &mut |members| {
            let nodes: Vec<i32> = members
                .iter()
                .filter(|&&member| member != 0)
                .map(|&member| stepped[member as usize - 1])
                .collect();
            numbered.extend(in_rank(&nodes));
        });
        numbered
    }
}

// Recurses only as deep as the spec's paths.
fn visit(
    spec: &Spec,
    rows: &Records,
    node: i32,
    tries: &[PathTrie],
    in_rank: &dyn Fn(&[i32]) -> Vec<i32>,
    roots: &mut Vec<i32>,
) {
    let kind = &spec.kinds[rows.kind_of(node) as usize];
    for trie in tries {
        let listed = rows.list(node, trie.slot);
        let targets = if kind.arities[trie.slot] == Arity::Set {
            in_rank(listed)
        } else {
            listed.to_vec()
        };
        for target in targets {
            if trie.leaf {
                roots.push(target);
            }
            if !trie.below.is_empty() {
                visit(spec, rows, target, &trie.below, in_rank, roots);
            }
        }
    }
}
