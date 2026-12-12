use rustc_hash::FxHashMap;

use crate::graph::layout::{Layout, Sink, read_layout};
use crate::graph::members::{Light, Members};
use crate::spec::{Arity, ParseStep, Spec};
use crate::util::bytes::{HeapBytes, exact};
use crate::util::i_json::text_break;
use crate::util::interner::{Interner, Symbol};
use crate::util::js::number;
use crate::work::{Done, Fail};

/// A document's node records by position, numbered across the node blocks;
/// a record a reader refuses is left as no record.
#[derive(Clone)]
pub struct Records {
    pub size: usize,
    kinds: Vec<i32>,
    forms: Vec<u32>,
    list_at: Vec<u32>,
    list_start: Vec<u32>,
    targets: Vec<i32>,
    string_at: Vec<u32>,
    strings: Vec<Option<Symbol>>,
    interner: Interner,
}

impl HeapBytes for Records {
    fn heap_bytes(&self) -> usize {
        let Records {
            size: _,
            kinds,
            forms,
            list_at,
            list_start,
            targets,
            string_at,
            strings,
            interner,
        } = self;
        kinds.heap_bytes()
            + forms.heap_bytes()
            + list_at.heap_bytes()
            + list_start.heap_bytes()
            + targets.heap_bytes()
            + string_at.heap_bytes()
            + strings.heap_bytes()
            + interner.heap_bytes()
    }
}

impl Default for Records {
    fn default() -> Self {
        Records {
            size: 0,
            kinds: Vec::new(),
            forms: Vec::new(),
            list_at: vec![0],
            list_start: vec![0],
            targets: Vec::new(),
            string_at: vec![0],
            strings: Vec::new(),
            interner: Interner::default(),
        }
    }
}

/// A record of a node kind as its form reads it.
pub(crate) struct Parsed {
    kind: usize,
    form: usize,
    strings: Vec<Option<Symbol>>,
    lists: Vec<Vec<i32>>,
    /// Targets no 32-bit index holds, by slot and index, kept as `i32::MIN`.
    pub far: Vec<(usize, usize, f64)>,
    /// Slots the record writes as an empty list.
    pub empty: Vec<usize>,
}

impl Records {
    pub fn kind_of(&self, at: i32) -> i32 {
        usize::try_from(at)
            .ok()
            .and_then(|at| self.kinds.get(at).copied())
            .unwrap_or(-1)
    }

    pub fn has(&self, at: i32) -> bool {
        self.kind_of(at) >= 0
    }

    pub fn form_of(&self, at: i32) -> Option<usize> {
        self.has(at).then(|| self.forms[at as usize] as usize)
    }

    /// The targets a record lists in a slot of its form; none past its slots.
    pub fn list(&self, at: i32, slot: usize) -> &[i32] {
        let Ok(at) = usize::try_from(at) else {
            return &[];
        };
        if at >= self.size {
            return &[];
        }
        let first = self.list_at[at] as usize;
        let count = self.list_at[at + 1] as usize - first;
        if slot >= count {
            return &[];
        }
        let start = self.list_start[first + slot] as usize;
        let end = self.list_start[first + slot + 1] as usize;
        &self.targets[start..end]
    }

    pub fn symbol(&self, at: i32, column: usize) -> Option<Symbol> {
        let at = usize::try_from(at).ok().filter(|&at| at < self.size)?;
        let first = self.string_at[at] as usize;
        let count = self.string_at[at + 1] as usize - first;
        if column >= count {
            return None;
        }
        self.strings[first + column]
    }

    pub fn strings_of(&self, at: i32) -> &[Option<Symbol>] {
        match usize::try_from(at) {
            Ok(at) if at < self.size => {
                &self.strings[self.string_at[at] as usize..self.string_at[at + 1] as usize]
            }
            _ => &[],
        }
    }

    #[cfg(feature = "measure")]
    pub fn into_interner(self) -> Interner {
        self.interner
    }

    pub fn resolve(&self, symbol: Symbol) -> &str {
        self.interner.resolve(symbol)
    }

    /// The symbol of a string; none for one no record holds, unless it is empty.
    pub fn symbol_of(&self, text: &str) -> Option<Symbol> {
        self.interner.get(text)
    }

    /// Reads the node records in record order, each target its position,
    /// refusing the first record a reader refuses.
    pub fn parse(spec: &Spec, json: &[u8]) -> Done<Records> {
        let mut records = Records::default();
        read_records(spec, json, &mut records, false, |_, _| None)?;
        records.shrink_to_fit();
        Ok(records)
    }

    /// Turns each target from its index in its kind's block into its position,
    /// in the order a record's form parses its slots; those past their block
    /// become -1 and are returned.
    pub(crate) fn bind(
        &mut self,
        spec: &Spec,
        layout: &Layout,
        far: &FxHashMap<(usize, usize, usize), f64>,
    ) -> Vec<Unbound> {
        let mut unbound = Vec::new();
        for at in 0..self.size {
            let Some(kind) = spec.kind(self.kinds[at]) else {
                continue;
            };
            let form = &kind.forms[self.forms[at] as usize];
            let first = self.list_at[at] as usize;
            for step in &form.parse {
                let ParseStep::Slot { slot } = *step else {
                    continue;
                };
                let Some(declared) = form.slots.get(slot) else {
                    continue;
                };
                let target = declared.target_kind as usize;
                let start = layout.starts.get(target).copied().unwrap_or(0);
                let count = layout.counts.get(target).copied().unwrap_or(0);
                let from = self.list_start[first + slot] as usize;
                let to = self.list_start[first + slot + 1] as usize;
                for (index, entry) in self.targets[from..to].iter_mut().enumerate() {
                    let far = (*entry == i32::MIN)
                        .then(|| far.get(&(at, slot, index)))
                        .flatten();
                    match usize::try_from(*entry) {
                        Ok(local) if far.is_none() && local < count => {
                            *entry = (start + local) as i32;
                        }
                        _ => {
                            unbound.push(Unbound {
                                at,
                                slot,
                                to: far.map_or_else(|| entry.to_string(), |&far| number(far)),
                            });
                            *entry = -1;
                        }
                    }
                }
            }
        }
        unbound
    }

    pub(crate) fn shrink_to_fit(&mut self) {
        exact(&mut self.kinds);
        exact(&mut self.forms);
        exact(&mut self.list_at);
        exact(&mut self.list_start);
        exact(&mut self.targets);
        exact(&mut self.string_at);
        exact(&mut self.strings);
        self.interner.shrink_to_fit();
    }

    /// Empty, with room for as many rows, lists, targets and strings as the first `size` of `from`.
    pub(crate) fn reserved_like(from: &Records, size: usize) -> Records {
        let lists = from.list_at[size] as usize;
        let reserved = |len: usize, first: u32| {
            let mut column = Vec::with_capacity(len);
            column.push(first);
            column
        };
        Records {
            size: 0,
            kinds: Vec::with_capacity(size),
            forms: Vec::with_capacity(size),
            list_at: reserved(size + 1, 0),
            list_start: reserved(lists + 1, 0),
            targets: Vec::with_capacity(from.list_start[lists] as usize),
            string_at: reserved(size + 1, 0),
            strings: Vec::with_capacity(from.string_at[size] as usize),
            interner: Interner::default(),
        }
    }

    pub(crate) fn push_none(&mut self) {
        self.kinds.push(-1);
        self.forms.push(0);
        self.close();
    }

    fn close(&mut self) {
        self.size += 1;
        self.list_at.push((self.list_start.len() - 1) as u32);
        self.string_at.push(self.strings.len() as u32);
    }

    /// A record of `kind`, the `index`th of its block, parsed by its form, by
    /// its members' keys; each target is its index in its kind's block until `bind`.
    pub(crate) fn read(
        &mut self,
        spec: &Spec,
        record: Option<&Members>,
        kind: usize,
        index: usize,
        refuse_empty: bool,
    ) -> Result<Parsed, Refused> {
        let rules = &spec.rules;
        let kind = &spec.kinds[kind];
        let Some(record) = record else {
            return Err(Refused::whole(Fail::Record {
                rule: rules.record.clone(),
                message: format!("{}: {} {index} is no JSON object", rules.record, kind.name),
            }));
        };
        let has = |member: &str| record.has(kind.key(member));
        let is_true =
            |member: &str| matches!(record.get(kind.key(member)), Some(Light::Bool(true)));
        let form = kind
            .form_or_refusal(
                &rules.form,
                format_args!("{} {index}", kind.name),
                has,
                is_true,
            )
            .map_err(Refused::whole)?;
        let missing = |member: &str| Fail::Record {
            rule: rules.member.clone(),
            message: format!(
                "{}: {} {index} has no {member} as its form gives it",
                rules.member, kind.name
            ),
        };
        let mut parsed = Parsed {
            kind: kind.index,
            form: form.index,
            strings: vec![None; kind.strings.len()],
            lists: vec![Vec::new(); form.slots.len()],
            far: Vec::new(),
            empty: Vec::new(),
        };
        let target = |parsed: &mut Parsed, slot: usize, name: &str, value: Option<f64>| match value
            .and_then(integer)
        {
            Some(Ok(target)) => Ok(target),
            Some(Err(far)) => {
                parsed.far.push((slot, parsed.lists[slot].len(), far));
                Ok(i32::MIN)
            }
            None => Err(missing(name)),
        };
        let mut fill = || -> Done<()> {
            for step in &form.parse {
                match *step {
                    ParseStep::String { string } => {
                        let Some(field) = kind.strings.get(string) else {
                            continue;
                        };
                        match record.get(&field.key) {
                            None if field.optional => parsed.strings[string] = None,
                            Some(Light::Str(value)) => {
                                parsed.strings[string] = Some(self.interner.intern(value)?);
                            }
                            _ => return Err(missing(&field.name)),
                        }
                    }
                    ParseStep::Slot { slot } => {
                        let Some(declared) = form.slots.get(slot) else {
                            continue;
                        };
                        let value = record.get(&declared.key);
                        if matches!(declared.arity, Arity::One | Arity::Optional) {
                            if value.is_none() && declared.arity == Arity::Optional {
                                continue;
                            }
                            let Some(value) = value else {
                                return Err(missing(&declared.name));
                            };
                            let one = target(&mut parsed, slot, &declared.name, value.number())?;
                            parsed.lists[slot] = vec![one];
                            continue;
                        }
                        let Some(value) = value else {
                            continue;
                        };
                        let Light::Array(entries) = value else {
                            return Err(missing(&declared.name));
                        };
                        let entries = record.entries(entries);
                        if entries.is_empty() {
                            if refuse_empty {
                                return Err(Fail::Record {
                                    rule: rules.empty_list.clone(),
                                    message: format!(
                                        "{}: {} {index} has no {}",
                                        rules.empty_list, kind.name, declared.name
                                    ),
                                });
                            }
                            parsed.empty.push(slot);
                        }
                        parsed.lists[slot] = Vec::with_capacity(entries.len());
                        for entry in entries {
                            let next = target(&mut parsed, slot, &declared.name, *entry)?;
                            parsed.lists[slot].push(next);
                        }
                    }
                }
            }
            Ok(())
        };
        let filled = fill();
        if filled.is_ok()
            && let Some(text) = record.unknown_text()
        {
            match self.interner.intern(&text) {
                Ok(label) => parsed.strings.push(Some(label)),
                Err(fail) => return Err(Refused::whole(fail)),
            }
        }
        match filled {
            Ok(()) => Ok(parsed),
            Err(fail) => Err(Refused {
                fail,
                partial: Some(Box::new(parsed)),
            }),
        }
    }

    pub(crate) fn push_row<'a>(
        &mut self,
        kind: usize,
        form: usize,
        strings: &[Option<Symbol>],
        lists: impl IntoIterator<Item = &'a [i32]>,
    ) {
        self.kinds.push(kind as i32);
        self.forms.push(form as u32);
        for list in lists {
            self.targets.extend_from_slice(list);
            self.list_start.push(self.targets.len() as u32);
        }
        self.strings.extend_from_slice(strings);
        self.close();
    }

    /// Drops the rows from `size` on; the strings they interned stay.
    pub(crate) fn truncate(&mut self, size: usize) {
        if size >= self.size {
            return;
        }
        let lists = self.list_at[size] as usize;
        self.targets.truncate(self.list_start[lists] as usize);
        self.list_start.truncate(lists + 1);
        self.strings.truncate(self.string_at[size] as usize);
        self.kinds.truncate(size);
        self.forms.truncate(size);
        self.list_at.truncate(size + 1);
        self.string_at.truncate(size + 1);
        self.size = size;
    }

    /// Names its strings as `intern` gives them, each distinct one once, and
    /// its targets as `to` does. Its own texts are gone, so nothing resolves here after.
    pub(crate) fn rebase(
        &mut self,
        mut intern: impl FnMut(&str) -> Done<Symbol>,
        to: impl Fn(i32) -> i32,
    ) -> Done<()> {
        let interner = std::mem::take(&mut self.interner);
        let mut rebased: Vec<Option<Symbol>> = vec![None; interner.count() + 1];
        for string in self.strings.iter_mut().flatten() {
            let at = string.first_seen() as usize;
            *string = match rebased[at] {
                Some(symbol) => symbol,
                None => {
                    let symbol = intern(interner.resolve(*string))?;
                    rebased[at] = Some(symbol);
                    symbol
                }
            };
        }
        for target in &mut self.targets {
            *target = to(*target);
        }
        Ok(())
    }

    pub(crate) fn intern(&mut self, text: &str) -> Done<Symbol> {
        self.interner.intern(text)
    }

    pub(crate) fn string_count(&self) -> usize {
        self.interner.count()
    }

    /// The texts of the string ids from `from` on; ids start at 1, the empty string's.
    pub fn texts(&self, from: usize) -> impl Iterator<Item = &str> {
        (from.max(1)..=self.string_count())
            .map(|id| self.resolve(Symbol::from_first_seen(id as u32)))
    }

    /// Forgets the strings interned after the first `count`; no row may name them.
    pub(crate) fn truncate_strings(&mut self, count: usize) {
        self.interner.truncate(count);
    }

    pub(crate) fn add_read(
        &mut self,
        parsed: Parsed,
        far: &mut FxHashMap<(usize, usize, usize), f64>,
    ) {
        for &(slot, index, target) in &parsed.far {
            far.insert((self.size, slot, index), target);
        }
        self.add(parsed);
    }

    pub(crate) fn add(&mut self, parsed: Parsed) {
        let lists = parsed.lists.iter().map(Vec::as_slice);
        self.push_row(parsed.kind, parsed.form, &parsed.strings, lists);
    }
}

/// A record a loader refuses, with what it parsed of it before the refusal.
pub(crate) struct Refused {
    pub fail: Fail,
    pub partial: Option<Box<Parsed>>,
}

impl Refused {
    fn whole(fail: Fail) -> Refused {
        Refused {
            fail,
            partial: None,
        }
    }
}

/// A target its block holds no record at, as the record writes it.
pub(crate) struct Unbound {
    pub at: usize,
    pub slot: usize,
    pub to: String,
}

impl Unbound {
    fn slot<'s>(&self, spec: &'s Spec, records: &Records) -> Option<&'s crate::spec::Slot> {
        let kind = spec.kind(records.kinds[self.at])?;
        kind.forms[records.forms[self.at] as usize]
            .slots
            .get(self.slot)
    }

    /// As a validator gives it, the record left to its place.
    pub fn detail(&self, spec: &Spec, records: &Records) -> String {
        let (name, target) = self
            .slot(spec, records)
            .map_or(("", ""), |slot| (slot.name.as_str(), slot.target.as_str()));
        format!("{name} names no {target} at {}", self.to)
    }

    pub(crate) fn refused(&self, spec: &Spec, layout: &Layout, records: &Records) -> Fail {
        let rule = &spec.rules.target;
        Fail::Record {
            rule: rule.clone(),
            message: format!(
                "{rule}: {}'s {}",
                layout.named(spec, self.at),
                self.detail(spec, records)
            ),
        }
    }
}

// A JSON integer, as `Number.isInteger` takes it; indexes are 32-bit.
// A whole number past 32 bits is the index of no record.
fn integer(float: f64) -> Option<Result<i32, f64>> {
    if float.fract() != 0.0 {
        return None;
    }
    Some(if float >= i32::MIN as f64 && float <= i32::MAX as f64 {
        Ok(float as i32)
    } else {
        Err(float)
    })
}

/// Reads a document's node records in order into `records`, until the first
/// a reader refuses.
struct Reader<'r> {
    records: &'r mut Records,
    refuse_empty: bool,
    far: FxHashMap<(usize, usize, usize), f64>,
    failed: Option<(usize, Fail)>,
}

impl Sink for Reader<'_> {
    fn node(
        &mut self,
        spec: &Spec,
        kind: usize,
        index: usize,
        record: Option<&Members>,
    ) -> Done<()> {
        if self.failed.is_some() {
            return Ok(());
        }
        let at = self.records.size;
        match self
            .records
            .read(spec, record, kind, index, self.refuse_empty)
        {
            Ok(parsed) => self.records.add_read(parsed, &mut self.far),
            Err(Refused {
                fail: fail @ Fail::Record { .. },
                partial,
            }) => {
                // A target out of its block, read before the refusal, is refused first.
                match partial {
                    Some(partial) => self.records.add_read(*partial, &mut self.far),
                    None => self.records.push_none(),
                }
                self.failed = Some((at, fail));
            }
            Err(Refused { fail, .. }) => return Err(fail),
        }
        Ok(())
    }
}

/// A document's records read in order, each target its position, refused at
/// the first record that breaks a reader's rule or, as `alike` finds, repeats
/// an earlier one.
pub(crate) fn read_records(
    spec: &Spec,
    json: &[u8],
    records: &mut Records,
    refuse_empty: bool,
    mut alike: impl FnMut(&Records, i32) -> Option<i32>,
) -> Done<Layout> {
    let text = text_break(json)?;
    let mut reader = Reader {
        records,
        refuse_empty,
        far: FxHashMap::default(),
        failed: None,
    };
    let layout = match read_layout(spec, text, &mut reader)? {
        Ok(layout) => layout,
        Err(broken) => return Err(broken.refused()),
    };
    let Reader { far, failed, .. } = reader;
    let unbound = records.bind(spec, &layout, &far);
    let mut unbound = unbound.iter().peekable();
    let mut failed = failed;
    for at in 0..records.size {
        if let Some(target) = unbound.next_if(|target| target.at == at) {
            return Err(target.refused(spec, &layout, records));
        }
        if let Some((_, fail)) = failed.take_if(|(failed, _)| *failed == at) {
            return Err(fail);
        }
        if let Some(same) = alike(&*records, at as i32) {
            let rule = &spec.rules.shared;
            return Err(Fail::Record {
                rule: rule.clone(),
                message: format!(
                    "{rule}: {} repeats {}",
                    layout.named(spec, at),
                    layout.named(spec, same as usize)
                ),
            });
        }
    }
    Ok(layout)
}
