use rustc_hash::FxHashMap;

use std::fmt;

use super::{Builder, Mark, Row, cycle, row_hash, row_of, slots_of};
use crate::graph::records::Records;
use crate::spec::{Arity, Form, Slot};
use crate::util::i_json::i_json_utf16;
use crate::util::lists::{Lists, for_each_strongly_connected};
use crate::work::{Done, Fail, error};

impl Builder {
    /// Adds inputs that name stored nodes or each other, `!at` for input `at`,
    /// and gives each input's node. Each input is its kind, each of its kind's
    /// strings by its length in UTF-16 code units of `text`, `ABSENT` or
    /// `OTHER`, then each of its kind's `input_members` as a list by length
    /// and targets, which may repeat, `ABSENT`, `TRUE` or `OTHER`. The members
    /// choose the form. A refused batch leaves the store as it was.
    pub fn commit(&mut self, inputs: &[i32], text: &[u16]) -> Done<Vec<i32>> {
        self.atomically(|builder| {
            let batch = builder.decode(inputs, text, true)?;
            builder.commit_rows(&batch)
        })
    }

    /// One input, as `commit` takes it, that names only stored nodes.
    pub fn add(&mut self, input: &[i32], text: &[u16]) -> Done<i32> {
        self.atomically(|builder| {
            let batch = builder.decode(input, text, false)?;
            if batch.size != 1 {
                return error("An add takes one input");
            }
            Ok(builder.commit_rows(&batch)?[0])
        })
    }

    fn atomically<T>(&mut self, write: impl FnOnce(&mut Builder) -> Done<T>) -> Done<T> {
        let mark = self.mark();
        let written = write(self);
        if written.is_err() {
            self.roll_back(mark);
        }
        written
    }

    pub(crate) fn mark(&self) -> Mark {
        Mark {
            size: self.size(),
            strings: self.rows.string_count(),
            cycles: self.cycles.mark(),
        }
    }

    pub(crate) fn roll_back(&mut self, mark: Mark) {
        let Builder {
            spec,
            rows,
            seed,
            index,
            ..
        } = self;
        let dropped = mark.size as i32..rows.size as i32;
        for node in dropped.clone() {
            let hash = row_hash(seed, spec, rows, node);
            if let Ok(entry) = index.find_entry(hash, |&found| found == node) {
                entry.remove();
            }
        }
        self.cycles.roll_back(mark.cycles, dropped);
        if self.rows.size > mark.size || self.rows.string_count() > mark.strings {
            let rows = self.rows_mut();
            rows.truncate(mark.size);
            rows.truncate_strings(mark.strings);
        }
    }

    /// Commits rows whose strings are this builder's symbols; a refused
    /// batch leaves what it added for the caller to roll back.
    pub(crate) fn commit_rows(&mut self, rows: &Records) -> Done<Vec<i32>> {
        let size = self.size() as i32;
        let mut edges = Lists::default();
        for row in 0..rows.size as i32 {
            let kind = &self.spec.kinds[rows.kind_of(row) as usize];
            for (index, slot) in slots_of(&self.spec, rows, row).iter().enumerate() {
                for &target in rows.list(row, index) {
                    if target >= 0 {
                        self.check_target(&kind.name, slot, target, size)?;
                        continue;
                    }
                    if !target >= rows.size as i32 {
                        return error(format!(
                            "{} {} names no row {}",
                            kind.name, slot.name, !target
                        ));
                    }
                    self.check_kind(&kind.name, slot, rows.kind_of(!target))?;
                    edges.targets.push(!target);
                }
            }
            edges.start.push(edges.targets.len() as i32);
        }
        let mut resolved = vec![-1i32; rows.size];
        let mut failed = None;
        for_each_strongly_connected(&edges, &mut |members| {
            if failed.is_none()
                && let Err(fail) = intern_component(self, rows, &edges, members, &mut resolved)
            {
                failed = Some(fail);
            }
        });
        match failed {
            Some(fail) => Err(fail),
            None => Ok(resolved),
        }
    }

    fn decode(&mut self, inputs: &[i32], text: &[u16], refs: bool) -> Done<Records> {
        let short = || Fail::Error("The inputs end inside an input".into());
        let next = |at: &mut usize| {
            let value = inputs.get(*at).copied().ok_or_else(short);
            *at += 1;
            value
        };
        let spec = self.spec.clone();
        let mut batch = Records::default();
        let (mut at, mut unit) = (0, 0);
        let mut decoded = String::new();
        let mut symbols = Vec::new();
        let mut codes = Vec::new();
        let mut bounds = Vec::new();
        let member_refusal = |message: String| Fail::Record {
            rule: spec.rules.member.clone(),
            message: format!("{}: {message}", spec.rules.member),
        };
        for input in 0.. {
            if at == inputs.len() {
                break;
            }
            let index = next(&mut at)?;
            let Some(kind) = spec.kind(index) else {
                return error(format!("No {} kind {index}", spec.name));
            };
            let subject = Subject {
                kind: &kind.name,
                input: refs.then_some(input),
            };
            symbols.clear();
            for field in &kind.strings {
                let length = next(&mut at)?;
                if length == Builder::OTHER || (length == Builder::ABSENT && !field.optional) {
                    return Err(member_refusal(format!("{subject} has no {}", field.name)));
                }
                if length == Builder::ABSENT {
                    symbols.push(None);
                    continue;
                }
                let Ok(length) = usize::try_from(length) else {
                    return error(format!("A string has length {length}"));
                };
                let Some(units) = text.get(unit..unit + length) else {
                    return error("The text does not hold the inputs' strings");
                };
                unit += length;
                i_json_utf16(units, &mut decoded).map_err(|fail| match fail {
                    Fail::Error(message) => Fail::Type(message),
                    fail => fail,
                })?;
                symbols.push(Some(self.intern(&decoded)?));
            }
            codes.clear();
            for _ in &kind.input_members {
                let code = next(&mut at)?;
                if code < Builder::OTHER {
                    return error(format!("A member has code {code}"));
                }
                let length = usize::try_from(code).unwrap_or(0);
                if length > inputs.len() - at {
                    return Err(short());
                }
                codes.push((code, at..at + length));
                at += length;
            }
            let code = |name: &str| {
                let member = kind
                    .input_members
                    .iter()
                    .position(|member| member == name)?;
                Some(codes[member].0)
            };
            let has = |name: &str| code(name).is_some_and(|code| code != Builder::ABSENT);
            let is_true = |name: &str| code(name) == Some(Builder::TRUE);
            let form = kind.form_or_refusal(&spec.rules.form, subject, has, is_true)?;
            bounds.clear();
            for (slot, &member) in form.slots.iter().zip(&kind.slot_members[form.index]) {
                let (code, list) = &codes[member];
                if *code == Builder::TRUE || *code == Builder::OTHER {
                    return Err(member_refusal(format!("{subject} has no {}", slot.name)));
                }
                if !refs
                    && let Some(&target) = inputs[list.clone()].iter().find(|&&target| target < 0)
                {
                    return error(format!("{subject} {} names no node {target}", slot.name));
                }
                if let Some(refused) = list_refusal(subject, form, slot, list.len()) {
                    return Err(member_refusal(refused));
                }
                bounds.push(list.clone());
            }
            let lists = bounds.iter().map(|range| &inputs[range.clone()]);
            batch.push_row(kind.index, form.index, &symbols, lists);
        }
        if unit != text.len() {
            return error("The text does not hold the inputs' strings");
        }
        Ok(batch)
    }
}

// A builder input by its kind, and by its place in a batch.
#[derive(Clone, Copy)]
struct Subject<'a> {
    kind: &'a str,
    input: Option<usize>,
}

impl fmt::Display for Subject<'_> {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self.input {
            Some(input) => write!(f, "{} input {input}", self.kind),
            None => f.write_str(self.kind),
        }
    }
}

/// Why a row of `form` refuses `length` targets in `slot`, if it does.
pub(crate) fn list_refusal(
    named: impl fmt::Display,
    form: &Form,
    slot: &Slot,
    length: usize,
) -> Option<String> {
    let member = &slot.name;
    match (form.allowed.contains(member), slot.arity) {
        (false, _) if length > 0 => Some(format!("{} {named} has no {member}", form.name)),
        (true, Arity::One) if length != 1 => Some(format!("{named} has no {member}")),
        (true, Arity::Optional) if length > 1 => {
            Some(format!("{named} has more than one {member}"))
        }
        _ => None,
    }
}

// Components come after those they reach, so their targets are resolved.
fn intern_component(
    builder: &mut Builder,
    rows: &Records,
    edges: &Lists,
    members: &[i32],
    resolved: &mut [i32],
) -> Done<()> {
    let first = members[0];
    let cyclic = members.len() > 1 || edges.of(first).contains(&first);
    let resolve = |target: i32| -> Done<i32> {
        if target >= 0 {
            return Ok(target);
        }
        match resolved[!target as usize] {
            node if node >= 0 => Ok(node),
            _ => error(format!("Row {} is not committed yet", !target)),
        }
    };
    if !cyclic {
        resolved[first as usize] = builder.intern_from(rows, first, resolve)?;
        return Ok(());
    }
    let inside: FxHashMap<i32, usize> = members
        .iter()
        .enumerate()
        .map(|(at, &member)| (!member, at))
        .collect();
    let component: Vec<Row> = members
        .iter()
        .map(|&member| row_of(builder.spec(), rows, member))
        .collect();
    let quotient = cycle::quotient(builder.spec(), &component, &inside, resolve)?;
    let nodes = builder.intern_cycle(&quotient.text, &quotient.rows)?;
    for (at, &member) in members.iter().enumerate() {
        resolved[member as usize] = nodes[quotient.classes[at]];
    }
    Ok(())
}
