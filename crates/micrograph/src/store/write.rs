use std::fmt::Write;

use super::Numbering;
use super::Store;
use crate::graph::records::Records;
use crate::spec::{Arity, Spec};
use crate::util::js::{compare_code_units, number};
use crate::work::Done;

enum Value {
    Flag,
    String {
        column: usize,
    },
    Targets {
        slot: usize,
        arity: Arity,
        kind: usize,
    },
}

struct Field {
    quoted: String,
    value: Value,
}

fn quoted(text: &str) -> String {
    serde_json::to_string(text).expect("a string is JSON")
}

/// Each node's record as §6 writes it: canonical JSON, each form's members by
/// key in code-unit order, each target its index in its kind's block.
pub struct RecordWriter {
    fields: Vec<Vec<Vec<Field>>>,
}

impl RecordWriter {
    pub fn new(spec: &Spec) -> Self {
        let fields = spec
            .kinds
            .iter()
            .map(|kind| {
                kind.forms
                    .iter()
                    .map(|form| {
                        let mut fields: Vec<(&str, Value)> = Vec::new();
                        for (at, key) in kind.flag_keys.iter().enumerate() {
                            if form.flags.get(at).copied().unwrap_or(false) {
                                fields.push((key, Value::Flag));
                            }
                        }
                        for (column, field) in kind.strings.iter().enumerate() {
                            fields.push((&field.key, Value::String { column }));
                        }
                        for (slot, declared) in form.slots.iter().enumerate() {
                            let value = Value::Targets {
                                slot,
                                arity: declared.arity,
                                kind: declared.target_kind as usize,
                            };
                            fields.push((&declared.key, value));
                        }
                        fields.sort_by(|(x, _), (y, _)| compare_code_units(x, y));
                        fields
                            .into_iter()
                            .map(|(key, value)| Field {
                                quoted: quoted(key),
                                value,
                            })
                            .collect()
                    })
                    .collect()
            })
            .collect();
        RecordWriter { fields }
    }

    pub fn write(&self, rows: &Records, numbering: &Numbering, node: i32, out: &mut String) {
        let kind = rows.kind_of(node) as usize;
        let form = rows.form_of(node).unwrap_or(0);
        let position = |target: i32, kind: usize| {
            let at = numbering
                .position(target)
                .expect("a node's targets are numbered with it");
            at - numbering.start(kind)
        };
        out.push('{');
        let mut first = true;
        let mut member = |out: &mut String, quoted: &str| {
            if !first {
                out.push(',');
            }
            first = false;
            out.push_str(quoted);
            out.push(':');
        };
        let mut targets = Vec::new();
        for field in &self.fields[kind][form] {
            match field.value {
                Value::Flag => {
                    member(out, &field.quoted);
                    out.push_str("true");
                }
                Value::String { column } => {
                    if let Some(symbol) = rows.symbol(node, column) {
                        member(out, &field.quoted);
                        out.push_str(&quoted(rows.resolve(symbol)));
                    }
                }
                Value::Targets { slot, arity, kind } => {
                    let listed = rows.list(node, slot);
                    if listed.is_empty() {
                        continue;
                    }
                    member(out, &field.quoted);
                    if matches!(arity, Arity::One | Arity::Optional) {
                        write!(out, "{}", position(listed[0], kind))
                            .expect("a String takes any text");
                        continue;
                    }
                    targets.clear();
                    targets.extend(listed.iter().map(|&target| position(target, kind)));
                    if arity == Arity::Set {
                        targets.sort_unstable();
                    }
                    out.push('[');
                    for (at, target) in targets.iter().enumerate() {
                        if at > 0 {
                            out.push(',');
                        }
                        write!(out, "{target}").expect("a String takes any text");
                    }
                    out.push(']');
                }
            }
        }
        out.push('}');
    }
}

impl Store {
    /// The micrograph's text (§3): its header, then each block's records in turn.
    /// Refuses where it holds what its spec does not know (E8).
    pub fn document(&mut self) -> Done<String> {
        self.refuse_unknown()?;
        let numbering = self.numbering(self.size())?;
        let writer = RecordWriter::new(self.spec());
        let spec = self.spec();
        let mut out = format!(
            "{{\"spec\":{},\"version\":{}",
            quoted(&spec.name),
            number(spec.version)
        );
        for &kind in &spec.blocks {
            let table = &numbering.tables[kind as usize];
            if table.is_empty() {
                continue;
            }
            write!(out, ",{}:[", quoted(&spec.kinds[kind as usize].block_key))
                .expect("a String takes any text");
            for (at, &node) in table.iter().enumerate() {
                if at > 0 {
                    out.push(',');
                }
                writer.write(self.records(), &numbering, node, &mut out);
            }
            out.push(']');
        }
        out.push('}');
        Ok(out)
    }
}
