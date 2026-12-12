use crate::overlay::error::{Read, refused};
use crate::overlay::json::{Ascending, Id, Pool, View, position};
use crate::util::bytes::HeapBytes;
use crate::util::js::number;

const BASE: usize = 62;

fn digit_of(unit: u16) -> Option<usize> {
    match unit {
        0x30..=0x39 => Some(usize::from(unit - 0x30)),
        0x61..=0x7a => Some(usize::from(unit - 0x61) + 10),
        0x41..=0x5a => Some(usize::from(unit - 0x41) + 36),
        _ => None,
    }
}

pub fn width_of(symbols: usize) -> usize {
    let mut width = 1;
    let mut reach = BASE;
    while reach < symbols {
        width += 1;
        reach = reach.saturating_mul(BASE);
    }
    width
}

pub fn column_width(values: usize, sparse: bool) -> usize {
    width_of(if sparse { values } else { values + 1 })
}

/// A non-negative integer of any size, as `isPosition` takes it.
pub fn is_position(value: f64) -> bool {
    position(value).is_some()
}

/// A value as `String(value)` writes it.
pub fn js_string(pool: &Pool, value: Id) -> String {
    match pool.view(value) {
        View::Null => "null".to_string(),
        View::Absent => "undefined".to_string(),
        View::Bool(value) => value.to_string(),
        View::Number(value) => number(value),
        View::Text(text) => text.to_string(),
        View::Array(elements) => elements
            .iter()
            .map(|&element| match pool.view(element) {
                View::Null | View::Absent => String::new(),
                _ => js_string(pool, element),
            })
            .collect::<Vec<_>>()
            .join(","),
        View::Object(_) => "[object Object]".to_string(),
    }
}

/// A record member as read: its list out of its chunks, or what was written in its place.
#[derive(Clone)]
pub enum Member {
    Absent,
    List(Vec<Id>),
    Other,
}

impl Member {
    fn present(&self) -> bool {
        !matches!(self, Member::Absent)
    }

    fn list(&self) -> Option<&[Id]> {
        match self {
            Member::List(list) => Some(list),
            _ => None,
        }
    }
}

#[derive(Clone)]
pub enum Column {
    Absent,
    Text(String),
    Other,
}

/// A scoped record's members that give its form (§8 Forms), lists read out of their chunks.
#[derive(Clone)]
pub struct FormRecord {
    pub at: Member,
    pub lengths: Member,
    pub values: Member,
    pub entries: Member,
    pub column: Column,
}

pub enum Symbols {
    Narrow(Vec<u8>),
    Middle(Vec<u16>),
    Wide(Vec<u32>),
}

impl Symbols {
    fn of(count: usize, symbols: usize) -> Symbols {
        if symbols <= 1 << 8 {
            Symbols::Narrow(vec![0; count])
        } else if symbols <= 1 << 16 {
            Symbols::Middle(vec![0; count])
        } else {
            Symbols::Wide(vec![0; count])
        }
    }

    pub fn len(&self) -> usize {
        match self {
            Symbols::Narrow(read) => read.len(),
            Symbols::Middle(read) => read.len(),
            Symbols::Wide(read) => read.len(),
        }
    }

    pub fn get(&self, at: usize) -> usize {
        match self {
            Symbols::Narrow(read) => usize::from(read[at]),
            Symbols::Middle(read) => usize::from(read[at]),
            Symbols::Wide(read) => read[at] as usize,
        }
    }

    // `symbol` is below the count the store was sized for.
    #[allow(clippy::cast_possible_truncation)]
    fn set(&mut self, at: usize, symbol: usize) {
        match self {
            Symbols::Narrow(read) => read[at] = symbol as u8,
            Symbols::Middle(read) => read[at] = symbol as u16,
            Symbols::Wide(read) => read[at] = symbol as u32,
        }
    }

    fn shrink_to_fit(&mut self) {
        match self {
            Symbols::Narrow(read) => read.shrink_to_fit(),
            Symbols::Middle(read) => read.shrink_to_fit(),
            Symbols::Wide(read) => read.shrink_to_fit(),
        }
    }
}

impl HeapBytes for Symbols {
    fn heap_bytes(&self) -> usize {
        match self {
            Symbols::Narrow(read) => read.heap_bytes(),
            Symbols::Middle(read) => read.heap_bytes(),
            Symbols::Wide(read) => read.heap_bytes(),
        }
    }
}

/// Ascending positions, each at most the bound they were sized for, in the
/// narrowest type that holds the bound exactly.
enum Positions {
    Narrow(Vec<u16>),
    Middle(Vec<u32>),
    Wide(Vec<f64>),
}

impl Positions {
    fn with_capacity(count: usize, most: f64) -> Positions {
        if most <= f64::from(u16::MAX) {
            Positions::Narrow(Vec::with_capacity(count))
        } else if most <= f64::from(u32::MAX) {
            Positions::Middle(Vec::with_capacity(count))
        } else {
            Positions::Wide(Vec::with_capacity(count))
        }
    }

    // `position` is a position at most the bound they were sized for.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    fn push(&mut self, position: f64) {
        match self {
            Positions::Narrow(read) => read.push(position as u16),
            Positions::Middle(read) => read.push(position as u32),
            Positions::Wide(read) => read.push(position),
        }
    }

    fn len(&self) -> usize {
        match self {
            Positions::Narrow(read) => read.len(),
            Positions::Middle(read) => read.len(),
            Positions::Wide(read) => read.len(),
        }
    }

    fn get(&self, at: usize) -> f64 {
        match self {
            Positions::Narrow(read) => f64::from(read[at]),
            Positions::Middle(read) => f64::from(read[at]),
            Positions::Wide(read) => read[at],
        }
    }

    fn last_at_most(&self, value: f64) -> Option<usize> {
        let below = match self {
            Positions::Narrow(read) => read.partition_point(|&each| f64::from(each) <= value),
            Positions::Middle(read) => read.partition_point(|&each| f64::from(each) <= value),
            Positions::Wide(read) => read.partition_point(|&each| each <= value),
        };
        below.checked_sub(1)
    }

    fn iter(&self) -> impl Iterator<Item = f64> + '_ {
        (0..self.len()).map(|at| self.get(at))
    }

    fn shrink_to_fit(&mut self) {
        match self {
            Positions::Narrow(read) => read.shrink_to_fit(),
            Positions::Middle(read) => read.shrink_to_fit(),
            Positions::Wide(read) => read.shrink_to_fit(),
        }
    }
}

impl HeapBytes for Positions {
    fn heap_bytes(&self) -> usize {
        match self {
            Positions::Narrow(read) => read.heap_bytes(),
            Positions::Middle(read) => read.heap_bytes(),
            Positions::Wide(read) => read.heap_bytes(),
        }
    }
}

enum Layout {
    /// Each subject at `positions[k]` has `listed[k]`, or `listed[symbols[k]]`.
    Sparse {
        positions: Positions,
        symbols: Option<Symbols>,
    },
    Entries,
    Column {
        symbols: Symbols,
    },
    Runs {
        symbols: Symbols,
        starts: Positions,
    },
}

/// A record's form as written, never expanded per subject.
pub struct Reading {
    pub listed: Vec<Id>,
    pub valued: usize,
    layout: Layout,
}

pub fn last_at_most(sorted: &[f64], value: f64) -> Option<usize> {
    sorted.partition_point(|&each| each <= value).checked_sub(1)
}

impl Reading {
    pub fn index_at(&self, position: f64) -> Option<usize> {
        let none = self.listed.len();
        match &self.layout {
            Layout::Sparse { positions, symbols } => {
                let k = positions.last_at_most(position)?;
                if positions.get(k) != position {
                    return None;
                }
                Some(symbols.as_ref().map_or(k, |symbols| symbols.get(k)))
            }
            Layout::Entries => {
                (is_position(position) && position < none as f64).then_some(position as usize)
            }
            Layout::Column { symbols } => {
                let at = position as usize;
                (is_position(position) && at < symbols.len())
                    .then(|| symbols.get(at))
                    .filter(|&symbol| symbol != none)
            }
            Layout::Runs { symbols, starts } => {
                let run = starts.last_at_most(position)?;
                (run < symbols.len())
                    .then(|| symbols.get(run))
                    .filter(|&symbol| symbol != none)
            }
        }
    }

    /// The positions of the subjects with a value, in order.
    pub fn positions(&self) -> Box<dyn Iterator<Item = f64> + '_> {
        let none = self.listed.len();
        match &self.layout {
            Layout::Sparse { positions, .. } => Box::new(positions.iter()),
            Layout::Entries => Box::new((0..none).map(|at| at as f64)),
            Layout::Column { symbols } => Box::new(
                (0..symbols.len())
                    .filter(move |&at| symbols.get(at) != none)
                    .map(|at| at as f64),
            ),
            Layout::Runs { symbols, starts } => Box::new(
                (0..symbols.len())
                    .filter(move |&run| symbols.get(run) != none)
                    .flat_map(move |run| {
                        let (start, end) = (starts.get(run) as u64, starts.get(run + 1) as u64);
                        (start..end).map(|position| position as f64)
                    }),
            ),
        }
    }

    /// Each index into `listed` some subject has, in the order subjects first have it.
    pub fn used(&self) -> Box<dyn Iterator<Item = usize> + '_> {
        match &self.layout {
            Layout::Entries | Layout::Sparse { symbols: None, .. } => {
                Box::new(0..self.listed.len())
            }
            Layout::Sparse {
                symbols: Some(symbols),
                ..
            }
            | Layout::Column { symbols }
            | Layout::Runs { symbols, .. } => Box::new(first_uses(symbols, self.listed.len())),
        }
    }

    pub fn shrink_to_fit(&mut self) {
        self.listed.shrink_to_fit();
        match &mut self.layout {
            Layout::Sparse { positions, symbols } => {
                positions.shrink_to_fit();
                if let Some(symbols) = symbols {
                    symbols.shrink_to_fit();
                }
            }
            Layout::Entries => {}
            Layout::Column { symbols } => symbols.shrink_to_fit(),
            Layout::Runs { symbols, starts } => {
                symbols.shrink_to_fit();
                starts.shrink_to_fit();
            }
        }
    }
}

impl HeapBytes for Reading {
    fn heap_bytes(&self) -> usize {
        self.listed.heap_bytes()
            + match &self.layout {
                Layout::Sparse { positions, symbols } => {
                    positions.heap_bytes() + symbols.heap_bytes()
                }
                Layout::Entries => 0,
                Layout::Column { symbols } => symbols.heap_bytes(),
                Layout::Runs { symbols, starts } => symbols.heap_bytes() + starts.heap_bytes(),
            }
    }
}

fn unfit<T>(name: &str, detail: impl Into<String>) -> Read<T> {
    refused("O2", name, detail)
}

fn read_values(name: &str, pool: &Pool, values: &Member, in_order: bool) -> Read<Vec<Id>> {
    let Some(listed) = values.list().filter(|listed| !listed.is_empty()) else {
        return unfit(name, "has no values");
    };
    if in_order {
        let mut ascending = Ascending::default();
        if !listed.iter().all(|&value| ascending.next(pool, value)) {
            return refused("O3", name, "has values out of order or repeated");
        }
    }
    Ok(listed.to_vec())
}

fn read_symbols(name: &str, column: &Column, count: f64, symbols: usize) -> Read<Symbols> {
    let width = width_of(symbols);
    let units: Option<Vec<u16>> = match column {
        Column::Text(text) => Some(text.encode_utf16().collect()),
        _ => None,
    };
    let fits = |units: &Vec<u16>| Some(units.len()) == (count as usize).checked_mul(width);
    let Some(units) = units.filter(fits) else {
        return unfit(
            name,
            format!(
                "has a column that is not {} symbols of {width}",
                number(count)
            ),
        );
    };
    let count = count as usize;
    let mut read = Symbols::of(count, symbols);
    for (at, symbol) in units.chunks_exact(width).enumerate() {
        let mut index = 0usize;
        for &unit in symbol {
            let Some(digit) = digit_of(unit) else {
                return unfit(name, "has a column with a non-digit");
            };
            index = index.saturating_mul(BASE).saturating_add(digit);
        }
        if index >= symbols {
            return unfit(name, format!("has no value {index}"));
        }
        read.set(at, index);
    }
    Ok(read)
}

fn read_positions(name: &str, pool: &Pool, at: &Member, subjects: f64) -> Read<Positions> {
    let Some(gaps) = at.list().filter(|gaps| !gaps.is_empty()) else {
        return unfit(name, "has no positions");
    };
    let mut positions = Positions::with_capacity(gaps.len(), subjects);
    let mut position = -1.0;
    for (k, &gap) in gaps.iter().enumerate() {
        let least = if k == 0 { 0.0 } else { 1.0 };
        let Some(step) = pool
            .as_number(gap)
            .filter(|&step| is_position(step) && step >= least)
        else {
            return unfit(name, format!("has a gap {}", js_string(pool, gap)));
        };
        position = if k == 0 { step } else { position + step };
        if position >= subjects {
            return unfit(
                name,
                format!("names subject {} of {}", number(position), number(subjects)),
            );
        }
        positions.push(position);
    }
    Ok(positions)
}

fn first_uses(symbols: &Symbols, none: usize) -> impl Iterator<Item = usize> + '_ {
    let mut seen = vec![false; none];
    (0..symbols.len())
        .map(|at| symbols.get(at))
        .filter(move |&symbol| symbol != none && !std::mem::replace(&mut seen[symbol], true))
}

fn no_form<T>(name: &str) -> Read<T> {
    unfit(name, "is in no form")
}

/// Reads a record's form over `subjects` subjects (O2); `in_order`, checks
/// that `values` are in order, as an overlay's own records hold them.
pub fn read_form(
    name: &str,
    pool: &Pool,
    record: &FormRecord,
    subjects: f64,
    in_order: bool,
) -> Read<Reading> {
    let FormRecord {
        at,
        lengths,
        values,
        entries,
        column,
    } = record;
    let column_present = !matches!(column, Column::Absent);
    if at.present() {
        if lengths.present() {
            return no_form(name);
        }
        let positions = read_positions(name, pool, at, subjects)?;
        if entries.present() {
            let Some(listed) = entries.list() else {
                return no_form(name);
            };
            if values.present() || column_present || listed.len() != positions.len() {
                return no_form(name);
            }
            return Ok(Reading {
                listed: listed.to_vec(),
                valued: positions.len(),
                layout: Layout::Sparse {
                    positions,
                    symbols: None,
                },
            });
        }
        let listed = read_values(name, pool, values, in_order)?;
        let symbols = read_symbols(name, column, positions.len() as f64, listed.len())?;
        return Ok(Reading {
            listed,
            valued: positions.len(),
            layout: Layout::Sparse {
                positions,
                symbols: Some(symbols),
            },
        });
    }
    if entries.present() {
        let Some(listed) = entries.list() else {
            return no_form(name);
        };
        if values.present() || column_present || lengths.present() {
            return no_form(name);
        }
        if listed.is_empty() || listed.len() as f64 != subjects {
            return unfit(
                name,
                format!(
                    "has {} entries for {} subjects",
                    listed.len(),
                    number(subjects)
                ),
            );
        }
        return Ok(Reading {
            listed: listed.to_vec(),
            valued: listed.len(),
            layout: Layout::Entries,
        });
    }
    let listed = read_values(name, pool, values, in_order)?;
    let none = listed.len();
    if !lengths.present() {
        let symbols = read_symbols(name, column, subjects, none + 1)?;
        let valued = (0..symbols.len())
            .filter(|&at| symbols.get(at) != none)
            .count();
        return Ok(Reading {
            listed,
            valued,
            layout: Layout::Column { symbols },
        });
    }
    let Some(runs) = lengths.list().filter(|runs| !runs.is_empty()) else {
        return unfit(name, "has no run lengths");
    };
    let symbols = read_symbols(name, column, runs.len() as f64, none + 1)?;
    let mut starts = Positions::with_capacity(runs.len() + 1, subjects);
    starts.push(0.0);
    let mut valued = 0usize;
    for (run, &length) in runs.iter().enumerate() {
        let start = starts.get(run);
        let fits = pool.as_number(length).filter(|&length| {
            is_position(length)
                && length >= 1.0
                && start + length <= subjects
                && !(run > 0 && symbols.get(run - 1) == symbols.get(run))
        });
        let Some(length) = fits else {
            return unfit(name, format!("has a run {}", js_string(pool, length)));
        };
        starts.push(start + length);
        if symbols.get(run) != none {
            valued += length as usize;
        }
    }
    let end = starts.get(runs.len());
    if end != subjects {
        return unfit(
            name,
            format!(
                "has runs over {} of {} subjects",
                number(end),
                number(subjects)
            ),
        );
    }
    Ok(Reading {
        listed,
        valued,
        layout: Layout::Runs { symbols, starts },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn widths_hold_every_symbol() {
        assert_eq!(width_of(62), 1);
        assert_eq!(width_of(63), 2);
        assert_eq!(column_width(61, false), 1);
        assert_eq!(column_width(62, false), 2);
    }

    #[test]
    fn reads_runs_and_sparse_columns() {
        let mut pool = Pool::default();
        let a = pool.text("a").unwrap();
        let b = pool.text("b").unwrap();
        let [one, two] = [1.0, 2.0].map(|n| pool.number(n).unwrap());
        let runs = FormRecord {
            at: Member::Absent,
            lengths: Member::List(vec![two, one, two]),
            values: Member::List(vec![a, b]),
            entries: Member::Absent,
            column: Column::Text("120".into()),
        };
        let reading = read_form("x", &pool, &runs, 5.0, true).unwrap();
        let read: Vec<Option<usize>> = (0..5).map(|at| reading.index_at(at as f64)).collect();
        assert_eq!(read, [Some(1), Some(1), None, Some(0), Some(0)]);
        assert_eq!(
            reading.positions().collect::<Vec<_>>(),
            [0.0, 1.0, 3.0, 4.0]
        );
        assert_eq!(
            (reading.valued, reading.used().collect::<Vec<_>>()),
            (4, vec![1, 0])
        );

        let zero = pool.number(0.0).unwrap();
        let sparse = FormRecord {
            at: Member::List(vec![zero, two]),
            lengths: Member::Absent,
            values: Member::List(vec![a, b]),
            entries: Member::Absent,
            column: Column::Text("10".into()),
        };
        let reading = read_form("x", &pool, &sparse, 3.0, true).unwrap();
        let read: Vec<Option<usize>> = (0..3).map(|at| reading.index_at(at as f64)).collect();
        assert_eq!(read, [Some(1), None, Some(0)]);

        for subjects in [70_000.0, 2f64.powi(40)] {
            let last = subjects - 1.0;
            let gaps = [0.0, last].map(|n| pool.number(n).unwrap());
            let wide = FormRecord {
                at: Member::List(gaps.to_vec()),
                lengths: Member::Absent,
                values: Member::Absent,
                entries: Member::List(vec![a, b]),
                column: Column::Absent,
            };
            let reading = read_form("x", &pool, &wide, subjects, true).unwrap();
            assert_eq!(reading.positions().collect::<Vec<_>>(), [0.0, last]);
            assert_eq!(
                [0.0, last - 1.0, last].map(|at| reading.index_at(at)),
                [Some(0), None, Some(1)]
            );
        }

        let unsorted = FormRecord {
            values: Member::List(vec![b, a]),
            ..sparse
        };
        let Err(refusal) = read_form("x", &pool, &unsorted, 3.0, true) else {
            panic!("values out of order were read");
        };
        assert!(
            matches!(refusal, crate::overlay::error::Refusal::Overlay(error) if error.message() == "O3: overlay x has values out of order or repeated")
        );
    }

    fn form(pool: &mut Pool, members: serde_json::Value) -> FormRecord {
        let mut list = |name: &str| match members.get(name) {
            None => Member::Absent,
            Some(serde_json::Value::Array(elements)) => Member::List(
                elements
                    .iter()
                    .map(|element| pool.add(element).unwrap())
                    .collect(),
            ),
            Some(_) => Member::Other,
        };
        let (at, lengths, values, entries) =
            (list("at"), list("lengths"), list("values"), list("entries"));
        let column = match members.get("column") {
            None => Column::Absent,
            Some(serde_json::Value::String(text)) => Column::Text(text.clone()),
            Some(_) => Column::Other,
        };
        FormRecord {
            at,
            lengths,
            values,
            entries,
            column,
        }
    }

    fn read_of(
        members: serde_json::Value,
        subjects: f64,
        positions: &[f64],
    ) -> Read<Vec<serde_json::Value>> {
        let mut pool = Pool::default();
        let record = form(&mut pool, members);
        let reading = read_form("x", &pool, &record, subjects, true)?;
        Ok(positions
            .iter()
            .map(|&at| match reading.index_at(at) {
                Some(index) => pool.json(reading.listed[index]),
                None => serde_json::Value::Null,
            })
            .collect())
    }

    fn every(subjects: usize) -> Vec<f64> {
        (0..subjects).map(|at| at as f64).collect()
    }

    #[test]
    fn reads_each_form() {
        use serde_json::{Value, json};
        let read = |members, subjects| read_of(members, subjects as f64, &every(subjects)).unwrap();
        assert_eq!(
            read(json!({ "at": [0, 2, 1], "entries": ["a", "b", "c"] }), 4),
            json!(["a", null, "b", "c"]).as_array().unwrap().clone()
        );
        assert_eq!(
            read(json!({ "entries": ["a", "b", "c"] }), 3),
            json!(["a", "b", "c"]).as_array().unwrap().clone()
        );
        let per_subject: Vec<Value> = (0..12)
            .map(|at| {
                if at % 3 == 2 {
                    Value::Null
                } else {
                    json!(at % 2 == 0)
                }
            })
            .collect();
        assert_eq!(
            read(
                json!({ "values": [false, true], "column": "102012102012" }),
                12
            ),
            per_subject
        );
        let per_run: Vec<Value> = (0..100)
            .map(|at| match at {
                0..40 => json!("x"),
                40..70 => Value::Null,
                _ => json!("y"),
            })
            .collect();
        assert_eq!(
            read(
                json!({ "values": ["x", "y"], "column": "021", "lengths": [40, 30, 30] }),
                100
            ),
            per_run
        );
        let stated: Vec<Value> = (0..100)
            .map(|at| {
                if at % 10 == 0 {
                    json!(at % 20 == 0)
                } else {
                    Value::Null
                }
            })
            .collect();
        assert_eq!(
            read(
                json!({ "values": [false, true], "at": [0, 10, 10, 10, 10, 10, 10, 10, 10, 10], "column": "1010101010" }),
                100
            ),
            stated
        );
        let digits = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".as_bytes();
        let wide: Vec<Value> = (0..100).map(|at| json!(format!("{at:03}"))).collect();
        let column: String = (0..100)
            .flat_map(|at| [digits[at / 62] as char, digits[at % 62] as char])
            .collect();
        assert_eq!(read(json!({ "values": wide, "column": column }), 100), wide);
    }

    #[test]
    fn reads_counts_past_32_bits() {
        use serde_json::json;
        let run = 2f64.powi(31);
        assert_eq!(
            read_of(
                json!({ "values": [1, 2], "column": "01", "lengths": [run - 1.0, 1] }),
                run,
                &[0.0, run - 1.0]
            )
            .unwrap(),
            [json!(1), json!(2)]
        );
        let far = 2f64.powi(32);
        assert_eq!(
            read_of(
                json!({ "at": [far], "entries": ["far"] }),
                2.0 * far,
                &[0.0, far]
            )
            .unwrap(),
            [json!(null), json!("far")]
        );
    }

    #[test]
    fn refuses_a_form_that_does_not_fit_its_subjects() {
        use serde_json::json;
        let big = 2f64.powi(31);
        for (members, subjects) in [
            (json!({ "values": [true], "column": "01" }), 3.0),
            (json!({ "values": [true], "column": "02" }), 2.0),
            (
                json!({ "values": [true], "column": "01", "lengths": [1, 1] }),
                3.0,
            ),
            (
                json!({ "values": [true], "column": "00", "lengths": [1, 1] }),
                2.0,
            ),
            (json!({ "at": [0, 0], "entries": [true, true] }), 3.0),
            (json!({ "at": [3], "entries": [true] }), 3.0),
            (json!({ "at": [0], "values": [true], "column": "1" }), 3.0),
            (json!({ "at": [0], "entries": [true], "column": "0" }), 3.0),
            (json!({ "at": [0], "entries": [true], "lengths": [1] }), 3.0),
            (json!({ "entries": [true, true] }), 3.0),
            (json!({ "entries": [] }), 0.0),
            (json!({ "entries": [true, true, true, true] }), 3.0),
            (
                json!({ "entries": [true, true, true], "column": "000" }),
                3.0,
            ),
            (json!({ "values": [1], "column": "0" }), 2f64.powi(40)),
            (
                json!({ "values": [1], "column": "0", "lengths": [2f64.powi(32)] }),
                big,
            ),
            (json!({ "at": [0, big], "entries": [1, 1] }), big),
            (json!({ "at": [0] }), 1.0),
        ] {
            let Err(refusal) = read_of(members.clone(), subjects, &[0.0]) else {
                panic!("{members} was read over {subjects} subjects");
            };
            assert!(
                matches!(&refusal, crate::overlay::error::Refusal::Overlay(error) if error.message().starts_with("O2: ")),
                "{members}"
            );
        }
    }
}
