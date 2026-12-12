use std::sync::Arc;

use super::{Numbering, Store};
use crate::graph::layout::Layout;
use crate::graph::nodes::{Alike, copy_rows, list_break, node_breaks};
use crate::graph::records::{Records, read_records};
use crate::graph::unknown::{Unknown, UnknownParts};
use crate::graph::within::reached_within_breaks;
use crate::spec::Spec;
use crate::work::{Done, Fail, error};

fn refusal(rule: &str, message: String) -> Fail {
    Fail::Record {
        rule: rule.to_string(),
        message,
    }
}

/// The first node rule a node breaks, each node in turn: as a load checks
/// them, those a builder checks, then the lists, then the rest; else only the
/// rest, which a builder trusts its host for (§4).
pub(super) fn node_refusal(
    spec: &Spec,
    records: &Records,
    layout: &Layout,
    loading: bool,
) -> Option<Fail> {
    for node in 0..records.size as i32 {
        let first = |builder: bool| {
            node_breaks(spec, records, node, Alike::Merge)
                .find(|rule| rule.builder == builder)
                .map(|rule| (rule.rule.clone(), rule.detail.clone()))
        };
        let lists =
            || list_break(spec, records, node).map(|detail| (spec.rules.lists.clone(), detail));
        let broken = if loading {
            first(true).or_else(lists).or_else(|| first(false))
        } else {
            first(false)
        };
        if let Some((rule, detail)) = broken {
            let named = layout.named(spec, node as usize);
            return Some(refusal(&rule, format!("{rule}: {detail} ({named})")));
        }
    }
    None
}

/// The first module dependency a workspace reaches whose member it does not list.
pub(super) fn within_refusal(spec: &Spec, records: &Records, layout: &Layout) -> Option<Fail> {
    let within = spec.reached_within.as_ref()?;
    let of_kind = |kind: i32| -> Vec<i32> {
        (0..records.size as i32)
            .filter(|&node| records.kind_of(node) == kind)
            .collect()
    };
    let dependencies = of_kind(within.kind);
    if !dependencies
        .iter()
        .any(|&node| records.form_of(node) == Some(within.form))
    {
        return None;
    }
    let breaks = reached_within_breaks(
        within,
        records,
        &dependencies,
        &of_kind(within.scope),
        Some(1),
    );
    let &(workspace, member) = breaks.first()?;
    let scope = &spec.kinds[within.scope as usize];
    let node = &spec.kinds[within.kind as usize];
    let form = &node.forms[within.form].name;
    let listed = &scope.forms[scope.default_form].slots[within.within].name;
    let rule = &within.rule;
    Some(refusal(
        rule,
        format!(
            "{rule}: {} reaches a {form} {} on {}, which is none of its {listed}",
            layout.named(spec, workspace as usize),
            node.name,
            layout.named(spec, member as usize)
        ),
    ))
}

/// A document's records that passed the checks `add_document` makes.
pub struct ReadDocument(Records);

impl Store {
    /// Into an empty store, takes a document; the numbering is the
    /// document's own (§3).
    pub fn load(&mut self, json: &[u8]) -> Done<Arc<Numbering>> {
        if self.size() > 0 {
            return error("Only an empty store loads a written document");
        }
        self.atomically(|store| store.load_into(json))
    }

    fn load_into(&mut self, json: &[u8]) -> Done<Arc<Numbering>> {
        let spec = self.builder.shared_spec().clone();
        let layout = self.builder.read_document(json)?;
        let records = self.records();
        if let Some(fail) = node_refusal(&spec, records, &layout, true) {
            return Err(fail);
        }
        if let Some(fail) = within_refusal(&spec, records, &layout) {
            return Err(fail);
        }
        let mut tables = vec![Vec::new(); spec.kinds.len()];
        for node in 0..records.size as i32 {
            tables[records.kind_of(node) as usize].push(node);
        }
        let numbering = Arc::new(Numbering::new(&spec, tables, records.size)?);
        self.builder.loaded = records.size > 0;
        self.unknown = layout.unknown;
        self.builder.shrink_to_fit();
        self.builder.touched = false;
        self.numbered = Some(numbering.clone());
        self.read = Some(numbering.clone());
        Ok(numbering)
    }

    /// Unlike `load`, takes each block's records in any order, merging them
    /// with what the store holds. Refuses a document holding node blocks or
    /// members the spec does not know (E8), unless `drop_unknown`: then it
    /// takes the document without them and gives what it dropped.
    pub fn add_document(&mut self, json: &[u8], drop_unknown: bool) -> Done<UnknownParts> {
        let (records, dropped) = Store::read_document(self.spec(), json, drop_unknown)?;
        self.add_read(records)
            .map_err(|fail| Store::named(self.spec(), json, fail))?;
        Ok(dropped)
    }

    /// A document's records as `add_document` takes them, read apart from
    /// any store, and what of it `drop_unknown` dropped.
    pub fn read_document(
        spec: &Spec,
        json: &[u8],
        drop_unknown: bool,
    ) -> Done<(ReadDocument, UnknownParts)> {
        let mut records = Records::default();
        let layout = read_records(spec, json, &mut records, true, |_, _| None)?;
        if let Some(fail) = node_refusal(spec, &records, &layout, false) {
            return Err(fail);
        }
        if let Some(fail) = within_refusal(spec, &records, &layout) {
            return Err(fail);
        }
        let dropped = layout.unknown;
        if dropped.is_empty() {
            return Ok((ReadDocument(records), dropped));
        }
        if !drop_unknown && let Some(fail) = dropped.refusal(&spec.rules.unknown) {
            return Err(fail);
        }
        if !dropped
            .parts()
            .iter()
            .any(|part| matches!(part, Unknown::Member { .. }))
        {
            return Ok((ReadDocument(records), dropped));
        }
        let nodes: Vec<i32> = (0..records.size as i32).collect();
        let known = copy_rows(
            spec,
            &records,
            &nodes,
            |rows, text| rows.intern(text),
            |target| target,
        )?;
        Ok((ReadDocument(known), dropped))
    }

    /// Adds what `read_document` read.
    pub fn add_read(&mut self, ReadDocument(mut records): ReadDocument) -> Done<()> {
        self.atomically(|store| {
            records.rebase(|text| store.intern(text), |position| !position)?;
            store.commit_records(&records)
        })?;
        Ok(())
    }

    /// A refusal of adding the document, naming the first record that breaks its rule as read.
    pub fn named(spec: &Spec, json: &[u8], fail: Fail) -> Fail {
        let Fail::Record { rule, message } = fail else {
            return fail;
        };
        let mut records = Records::default();
        let named = read_records(spec, json, &mut records, true, |_, _| None)
            .ok()
            .and_then(|layout| {
                let node = (0..records.size as i32).find(|&node| {
                    node_breaks(spec, &records, node, Alike::Merge)
                        .any(|broken| broken.rule == rule)
                })?;
                Some(layout.named(spec, node as usize))
            });
        let message = match named {
            Some(named) => format!("{message} ({named})"),
            None => message,
        };
        Fail::Record { rule, message }
    }
}
