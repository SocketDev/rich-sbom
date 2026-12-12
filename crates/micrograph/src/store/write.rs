use std::fmt::Write;
use std::sync::Arc;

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
pub(crate) struct RecordWriter {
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
        let numbering = self.numbering(self.size())?;
        Ok(self.pieces(numbering)?.text(self.records()))
    }

    /// The micrograph `numbering` writes, to write in pieces. Refuses as `document`.
    pub fn pieces(&self, numbering: Arc<Numbering>) -> Done<Pieces> {
        self.refuse_unknown()?;
        Ok(Pieces::new(
            self.shared_spec().clone(),
            numbering,
            Vec::new(),
        ))
    }
}

#[derive(Clone, Copy)]
enum Place {
    Header,
    Nodes { block: usize, at: usize },
    After { block: usize, at: usize },
    Closed,
}

/// A micrograph's text (§3) handed out in pieces: its header, each node
/// block a numbering gives, then each of `after`'s blocks, a block key and
/// its records' text, the empty ones left out.
pub struct Pieces {
    spec: Arc<Spec>,
    numbering: Arc<Numbering>,
    writer: RecordWriter,
    after: Vec<(String, Vec<String>)>,
    place: Place,
    pending: String,
    // Byte offset of what `pending` has not yet handed out.
    start: usize,
    // `pending[start..]`'s length in UTF-16 code units.
    units: usize,
}

fn units(text: &str) -> usize {
    if text.is_ascii() {
        text.len()
    } else {
        text.encode_utf16().count()
    }
}

impl Pieces {
    pub fn new(
        spec: Arc<Spec>,
        numbering: Arc<Numbering>,
        after: Vec<(String, Vec<String>)>,
    ) -> Pieces {
        Pieces {
            writer: RecordWriter::new(&spec),
            spec,
            numbering,
            after: after
                .into_iter()
                .filter(|(_, records)| !records.is_empty())
                .collect(),
            place: Place::Header,
            pending: String::new(),
            start: 0,
            units: 0,
        }
    }

    /// The next piece: `size` UTF-16 code units, one fewer where a surrogate
    /// pair would straddle its end, or what is left at the end; none past it.
    pub fn next(&mut self, rows: &Records, size: usize) -> Option<String> {
        let size = size.max(2);
        while self.units <= size {
            self.pending.drain(..self.start);
            self.start = 0;
            let before = self.pending.len();
            if !self.advance(rows) {
                if self.pending.is_empty() {
                    return None;
                }
                self.units = 0;
                return Some(std::mem::take(&mut self.pending));
            }
            self.units += units(&self.pending[before..]);
        }
        let left = &self.pending[self.start..];
        let (cut, taken) = if left.len() == self.units {
            (size, size)
        } else {
            let mut taken = 0;
            let cut = left
                .char_indices()
                .find(|&(_, c)| {
                    if taken + c.len_utf16() > size {
                        return true;
                    }
                    taken += c.len_utf16();
                    false
                })
                .map_or(left.len(), |(at, _)| at);
            (cut, taken)
        };
        let piece = left[..cut].to_owned();
        self.start += cut;
        self.units -= taken;
        Some(piece)
    }

    /// The whole text left.
    pub fn text(&mut self, rows: &Records) -> String {
        while self.advance(rows) {}
        self.units = 0;
        self.pending.drain(..std::mem::take(&mut self.start));
        std::mem::take(&mut self.pending)
    }

    // Writes the next record, or the header or end, into `pending`; false once closed.
    fn advance(&mut self, rows: &Records) -> bool {
        let Pieces {
            spec,
            numbering,
            writer,
            after,
            place,
            pending: out,
            ..
        } = self;
        match *place {
            Place::Header => {
                write!(
                    out,
                    "{{\"spec\":{},\"version\":{}",
                    quoted(&spec.name),
                    number(spec.version)
                )
                .expect("a String takes any text");
                *place = Place::Nodes { block: 0, at: 0 };
            }
            Place::Nodes { block, at } => match spec
                .blocks
                .get(block)
                .map(|&kind| &numbering.tables[kind as usize])
            {
                None => *place = Place::After { block: 0, at: 0 },
                Some(table) if at >= table.len() => {
                    if at > 0 {
                        out.push(']');
                    }
                    *place = Place::Nodes {
                        block: block + 1,
                        at: 0,
                    };
                }
                Some(table) => {
                    let node = table[at];
                    let kind = spec.blocks[block] as usize;
                    if at == 0 {
                        write!(out, ",{}:[", quoted(&spec.kinds[kind].block_key))
                            .expect("a String takes any text");
                    } else {
                        out.push(',');
                    }
                    writer.write(rows, numbering, node, out);
                    *place = Place::Nodes { block, at: at + 1 };
                }
            },
            Place::After { block, at } => match after.get(block) {
                None => {
                    out.push('}');
                    *place = Place::Closed;
                }
                Some((key, records)) => match records.get(at) {
                    None => {
                        out.push(']');
                        *place = Place::After {
                            block: block + 1,
                            at: 0,
                        };
                    }
                    Some(record) => {
                        if at == 0 {
                            write!(out, ",{}:[", quoted(key)).expect("a String takes any text");
                        } else {
                            out.push(',');
                        }
                        out.push_str(record);
                        *place = Place::After { block, at: at + 1 };
                    }
                },
            },
            Place::Closed => return false,
        }
        true
    }
}
