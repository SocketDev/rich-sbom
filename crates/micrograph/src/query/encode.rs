use std::sync::Arc;

use itoa::Integer;
use serde::Serialize;

use crate::query::counts::Count;
use crate::query::engine::{Failure, Nodes, Occurrences, Universe, Value};
use crate::query::explain::Explanation;
use crate::query::relation::{Chain, Chained, Dropped, GraphItem, GraphItems, Placed, Why};
use crate::query::subjects::SubjectSet;
use crate::work::{Budget, Done, Fail, Stats, Ticket, Work, error};

/// The sets and universes an answer names, each by its index here.
#[derive(Default)]
pub struct Handles {
    pub sets: Vec<SubjectSet>,
    pub universes: Vec<Arc<Universe>>,
}

impl Handles {
    fn set(&mut self, set: &SubjectSet) -> usize {
        self.sets.push(set.clone());
        self.sets.len() - 1
    }

    fn universe(&mut self, universe: &Arc<Universe>) -> usize {
        self.universes.push(universe.clone());
        self.universes.len() - 1
    }
}

// JSON written into a buffer whose growth, and `spare` bytes past it, the ticket counts first.
struct Counting<'a> {
    out: &'a mut Vec<u8>,
    ticket: &'a mut Ticket,
    spare: usize,
    refused: Option<Fail>,
}

impl std::io::Write for Counting<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if let Err(fail) = self.ticket.room(self.out, bytes.len() + self.spare) {
            self.refused = Some(fail);
            return Err(std::io::Error::other("memory"));
        }
        self.out.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Writes `value` into `out`, counting its growth on `ticket` first: the refusal if it cannot.
fn counted_json<T: Serialize + ?Sized>(
    out: &mut Vec<u8>,
    ticket: &mut Ticket,
    spare: usize,
    value: &T,
) -> Done<()> {
    let mut counting = Counting {
        out,
        ticket,
        spare,
        refused: None,
    };
    match serde_json::to_writer(&mut counting, value) {
        Ok(()) => Ok(()),
        Err(_) => Err(counting.refused.expect("a value is JSON")),
    }
}

/// An items chunk's JSON as it is written, each element charged a step and
/// its bytes held by the run.
pub struct Writer<'a> {
    out: Vec<u8>,
    work: &'a mut Work,
    ticket: &'a mut Ticket,
    item: usize,
    room: usize,
    closing: &'static str,
    largest: usize,
    kept: usize,
    refused: Option<Fail>,
}

impl<'a> Writer<'a> {
    /// A chunk of `value`'s items, whose JSON is at most `largest` bytes.
    pub fn new(
        work: &'a mut Work,
        ticket: &'a mut Ticket,
        value: &Value,
        largest: usize,
    ) -> Writer<'a> {
        let (opening, closing) = frame(value);
        Writer {
            room: largest.saturating_sub(opening.len() + closing.len()),
            item: opening.len(),
            out: opening.into_bytes(),
            work,
            ticket,
            closing,
            largest,
            kept: 0,
            refused: None,
        }
    }

    /// Writes `value`'s items left in `items`, carrying over the one that would
    /// pass `max_bytes` or the host's largest string: how many it wrote, and
    /// what failed.
    pub fn run(
        &mut self,
        value: &Value,
        items: &mut Items,
        carried: &mut Option<Vec<u8>>,
        max_bytes: usize,
        handles: &mut Handles,
    ) -> (usize, Option<Fail>) {
        if self.over() {
            return (0, Some(too_long(self.largest)));
        }
        let (mut written, mut bytes) = (0, 0usize);
        if let Some(item) = carried.take() {
            self.start(true);
            self.put(&item);
            if let Err(fail) = self.held() {
                return (0, Some(fail));
            }
            (written, bytes) = (1, item.len());
        }
        while !items.done() {
            let mark = self.out.len();
            self.start(written == 0);
            if let Err(fail) = self.item(value, items, handles) {
                self.out.truncate(mark);
                return (written, Some(fail));
            }
            let size = self.out.len() - self.item;
            if written > 0 && (bytes.saturating_add(size) > max_bytes || self.over()) {
                if let Err(fail) = self.ticket.add(size) {
                    self.out.truncate(mark);
                    return (written, Some(fail));
                }
                let item = self.out.split_off(self.item);
                self.kept = item.capacity();
                *carried = Some(item);
                self.out.truncate(mark);
                break;
            }
            written += 1;
            bytes += size;
        }
        (written, None)
    }

    fn start(&mut self, first: bool) {
        if !first {
            self.put(b",");
        }
        self.item = self.out.len();
    }

    fn over(&self) -> bool {
        self.out.len() + self.closing.len() > self.largest
    }

    /// Holds what is written, failing `memory` once the item could not fit
    /// in a chunk of the host's largest string.
    fn held(&mut self) -> Done<()> {
        if let Some(fail) = self.refused.take() {
            return Err(fail);
        }
        self.ticket.resize(self.out.capacity())?;
        if self.out.len() - self.item > self.room {
            return Err(too_long(self.largest));
        }
        Ok(())
    }

    fn element(&mut self) -> Done<()> {
        self.work.one()?;
        self.held()
    }

    /// The chunk's JSON, holding only the item it carries over.
    pub fn finish(mut self) -> String {
        self.out.extend_from_slice(self.closing.as_bytes());
        self.ticket.shrink(self.kept);
        String::from_utf8(self.out).expect("JSON is UTF-8")
    }

    /// Room for `more` bytes and the closing after them, counted before the
    /// buffer grows; once refused, nothing more is written and the next
    /// element fails.
    fn room(&mut self, more: usize) -> bool {
        if self.refused.is_none()
            && let Err(fail) = self.ticket.room(&mut self.out, more + self.closing.len())
        {
            self.refused = Some(fail);
        }
        self.refused.is_none()
    }

    fn put(&mut self, bytes: &[u8]) {
        if self.room(bytes.len()) {
            self.out.extend_from_slice(bytes);
        }
    }

    fn raw(&mut self, text: &str) {
        self.put(text.as_bytes());
    }

    fn number(&mut self, number: impl Integer) {
        self.put(itoa::Buffer::new().format(number).as_bytes());
    }

    fn json<T: Serialize + ?Sized>(&mut self, value: &T) {
        if self.refused.is_none()
            && let Err(fail) = counted_json(&mut self.out, self.ticket, self.closing.len(), value)
        {
            self.refused = Some(fail);
        }
    }

    fn comma(&mut self, at: usize) {
        if at > 0 {
            self.raw(",");
        }
    }

    fn bool(&mut self, value: bool) {
        self.raw(if value { "true" } else { "false" });
    }

    fn list<T: Copy>(&mut self, list: &[T], mut each: impl FnMut(&mut Self, T)) -> Done<()> {
        self.raw("[");
        for (at, &entry) in list.iter().enumerate() {
            self.element()?;
            self.comma(at);
            each(self, entry);
        }
        self.raw("]");
        Ok(())
    }

    fn numbers(&mut self, list: &[i32]) -> Done<()> {
        self.list(list, |writer, number| writer.number(number))
    }

    fn pairs<A: Integer + Copy, B: Integer + Copy>(&mut self, list: &[(A, B)]) -> Done<()> {
        self.list(list, |writer, (a, b)| {
            writer.raw("[");
            writer.number(a);
            writer.raw(",");
            writer.number(b);
            writer.raw("]");
        })
    }

    fn triples<A: Integer + Copy, B: Integer + Copy, C: Integer + Copy>(
        &mut self,
        list: &[(A, B, C)],
    ) -> Done<()> {
        self.list(list, |writer, (a, b, c)| {
            writer.raw("[");
            writer.number(a);
            writer.raw(",");
            writer.number(b);
            writer.raw(",");
            writer.number(c);
            writer.raw("]");
        })
    }

    fn set(&mut self, set: &SubjectSet, handle: usize) {
        self.raw(r#"{"complemented":"#);
        self.bool(set.complemented);
        self.raw(r#","handle":"#);
        self.number(handle);
        self.raw(r#","kind":"#);
        self.json(&set.kind);
        self.raw("}");
    }

    fn nodes(&mut self, value: &Nodes, handles: &mut Handles) -> Done<()> {
        self.raw("{");
        if value.complemented {
            self.raw(r#""complemented":true,"#);
        }
        self.raw(r#""nodes":"#);
        self.numbers(&value.nodes)?;
        self.raw(r#","sort":"nodes""#);
        if let Some(universe) = &value.universe {
            let handle = handles.universe(universe);
            self.raw(r#","universe":{"handle":"#);
            self.number(handle);
            self.raw(r#","key":"#);
            self.json(&universe.key);
            self.raw(r#","kind":"#);
            self.json(&universe.kind);
            self.raw("}");
        }
        if let Some(within) = &value.within {
            self.raw(r#","within":"#);
            self.json(within);
        }
        self.raw("}");
        Ok(())
    }

    fn occurrences(&mut self, value: &Occurrences, handles: &mut Handles) -> Done<()> {
        let reached = handles.set(&value.reached);
        let crossed = handles.set(&value.crossed);
        self.raw(r#"{"occurrences":{"crossed":"#);
        self.set(&value.crossed, crossed);
        self.raw(r#","into":"#);
        self.numbers(&value.into)?;
        self.raw(r#","kind":"#);
        self.json(&value.kind);
        self.raw(r#","reached":"#);
        self.set(&value.reached, reached);
        self.raw(r#","targets":"#);
        self.numbers(&value.targets)?;
        self.raw(r#"},"sort":"occurrences"}"#);
        Ok(())
    }

    // JSON.parse reads every number as a double; the wrapper revives this shape as a bigint.
    fn count(&mut self, value: &Count) {
        match value {
            Count::Small(small) => self.number(*small),
            Count::Big(big) => {
                self.raw(r#"{"$bigint":"#);
                self.json(&big.to_string());
                self.raw("}");
            }
        }
    }

    fn graph_item(&mut self, item: &GraphItem) -> Done<()> {
        match item {
            GraphItem::Block(block) => {
                self.raw(r#"{"crossings":"#);
                self.triples(&block.crossings)?;
                self.raw(r#","edges":"#);
                self.pairs(&block.edges)?;
                self.raw(r#","nodes":"#);
                self.numbers(&block.nodes)?;
                self.raw(r#","read":"#);
                self.number(block.read);
                self.raw("}");
            }
            GraphItem::Source { source, reads } => {
                self.raw(r#"{"reads":"#);
                self.numbers(reads)?;
                self.raw(r#","source":"#);
                self.number(*source);
                self.raw("}");
            }
        }
        Ok(())
    }

    fn placed(&mut self, found: &Placed, at: usize) -> Done<()> {
        let ((source, target), places, starts) = found.item(at);
        self.raw(r#"{"count":"#);
        self.count(&found.counts.get(at));
        self.raw(r#","places":["#);
        for id in places.clone() {
            self.element()?;
            self.comma(id - places.start);
            let place = found.places[id];
            self.raw("[");
            self.number(place.read);
            self.raw(",");
            self.number(place.node);
            for &next in found.next(id) {
                self.element()?;
                self.raw(",");
                self.number(next);
            }
            self.raw("]");
        }
        self.raw(r#"],"source":"#);
        self.number(source);
        self.raw(r#","starts":"#);
        self.list(starts, |writer, start| writer.number(start))?;
        self.raw(r#","target":"#);
        self.number(target);
        self.raw("}");
        Ok(())
    }

    fn chains(&mut self, chains: &[Chain]) -> Done<()> {
        self.list(chains, |writer, chain| {
            writer.raw("[");
            writer.number(chain.read);
            writer.raw(",");
            writer.number(chain.node);
            if let Some(next) = chain.next() {
                writer.raw(",");
                writer.number(next);
            }
            writer.raw("]");
        })
    }

    fn shortest(&mut self, found: &Chained<(i32, i32)>, at: usize) -> Done<()> {
        let (&(source, target), chains, paths) = found.item(at);
        self.raw(r#"{"chains":"#);
        self.chains(chains)?;
        self.raw(r#","paths":"#);
        self.list(paths, |writer, path| writer.number(path))?;
        self.raw(r#","source":"#);
        self.number(source);
        self.raw(r#","target":"#);
        self.number(target);
        self.raw("}");
        Ok(())
    }

    fn why(&mut self, found: &Why, at: usize) -> Done<()> {
        let (&(package, source), chains, paths) = found.chained.item(at);
        self.raw(r#"{"chains":"#);
        self.chains(chains)?;
        self.raw(r#","package":"#);
        self.number(package);
        self.raw(r#","paths":"#);
        self.list(paths, |writer, path| writer.number(path))?;
        if let Some(source) = source {
            self.raw(r#","source":"#);
            self.number(source);
        }
        if let Some(totals) = &found.totals {
            self.raw(r#","total":"#);
            self.count(&totals.get(at));
        }
        self.raw("}");
        Ok(())
    }

    fn dropped(&mut self, item: &Dropped) -> Done<()> {
        self.raw(r#"{"incomplete":"#);
        self.numbers(&item.incomplete)?;
        self.raw(r#","nodes":"#);
        self.numbers(&item.nodes)?;
        self.raw(r#","packages":"#);
        self.numbers(&item.packages)?;
        if let Some(source) = item.source {
            self.raw(r#","source":"#);
            self.number(source);
        }
        self.raw(r#","unresolved":"#);
        self.numbers(&item.unresolved)?;
        self.raw("}");
        Ok(())
    }

    fn explanation(&mut self, explanation: &Explanation) -> Done<()> {
        self.raw(r#"{"attributions":["#);
        for (at, each) in explanation.attributions.iter().enumerate() {
            self.element()?;
            self.comma(at);
            self.raw(r#"{"overlay":"#);
            self.json(&each.overlay);
            self.raw(r#","state":"#);
            self.number(each.state);
            self.raw(r#","subject":"#);
            self.numbers(&each.subject)?;
            self.raw(r#","value":"#);
            self.json(&each.value);
            self.raw("}");
        }
        self.raw(r#"],"edges":"#);
        self.pairs(&explanation.edges)?;
        self.raw(r#","package":"#);
        self.number(explanation.package);
        self.raw(r#","states":"#);
        self.pairs(&explanation.states)?;
        self.raw("}");
        Ok(())
    }

    fn item(&mut self, value: &Value, items: &mut Items, handles: &mut Handles) -> Done<()> {
        self.element()?;
        match items {
            Items::Graphs(graphs) => {
                let Some(item) = graphs.next(self.work)? else {
                    unreachable!("graphs are written until done");
                };
                self.graph_item(&item)?;
            }
            Items::Listed { at, .. } => {
                self.entry(value, *at, handles)?;
                *at += 1;
            }
        }
        self.held()
    }

    fn entry(&mut self, value: &Value, at: usize, handles: &mut Handles) -> Done<()> {
        match value {
            Value::Nodes(found) if written_whole(found) => self.nodes(found, handles)?,
            Value::Nodes(found) => self.number(found.nodes[at]),
            Value::Subjects(set) => {
                let handle = handles.set(set);
                self.raw(r#"{"set":"#);
                self.set(set, handle);
                self.raw(r#","sort":"subjects"}"#);
            }
            Value::Occurrences(found) => self.occurrences(found, handles)?,
            Value::Relation(_) => unreachable!("compile refuses a relation as an answer"),
            Value::Rewrites(uses) => {
                let each = &uses[at];
                self.raw(r#"{"from":"#);
                self.number(each.from);
                self.raw(r#","pair":"#);
                self.number(each.pair);
                self.raw(r#","sources":"#);
                self.numbers(&each.sources)?;
                self.raw(r#","to":"#);
                self.number(each.to);
                self.raw("}");
            }
            Value::PathCounts(counts) => {
                let (source, target, found) = &counts[at];
                self.raw(r#"{"count":"#);
                self.count(found);
                self.raw(r#","source":"#);
                self.number(*source);
                self.raw(r#","target":"#);
                self.number(*target);
                self.raw("}");
            }
            Value::Reaches(reaches) => {
                let each = &reaches[at];
                self.raw(r#"{"incomplete":"#);
                self.numbers(&each.incomplete)?;
                self.raw(r#","reaches":"#);
                self.bool(each.reaches);
                self.raw(r#","source":"#);
                self.number(each.source);
                self.raw(r#","unresolved":"#);
                self.numbers(&each.unresolved)?;
                self.raw("}");
            }
            Value::Graphs(_) => unreachable!("graphs are written from their items"),
            Value::Shortest(found) => self.shortest(found, at)?,
            Value::All(found) => self.placed(found, at)?,
            Value::Why(found) => self.why(found, at)?,
            Value::Dropped(found) => self.dropped(&found[at])?,
            Value::Variants(found) => {
                let variant = &found[at];
                self.raw(r#"{"dependencies":"#);
                self.numbers(&variant.dependencies)?;
                self.raw(r#","package":"#);
                self.number(variant.package);
                self.raw(r#","workspace":"#);
                self.numbers(&variant.workspace)?;
                self.raw("}");
            }
            Value::Explain(found) => self.explanation(&found[at])?,
        }
        Ok(())
    }
}

/// What is left of a value's items to write: a list's entries, the value whole as one, or
/// graphs as they are built.
pub enum Items {
    Listed { at: usize, len: usize },
    Graphs(GraphItems),
}

impl Items {
    pub fn new(value: &Value, work: &mut Work) -> Done<Items> {
        let len = match value {
            Value::Graphs(relation) => {
                return Ok(Items::Graphs(GraphItems::new(relation.clone(), work)?));
            }
            Value::Nodes(found) if !written_whole(found) => found.nodes.len(),
            Value::Rewrites(uses) => uses.len(),
            Value::PathCounts(counts) => counts.len(),
            Value::Reaches(reaches) => reaches.len(),
            Value::Shortest(found) => found.items.len(),
            Value::All(found) => found.len(),
            Value::Why(found) => found.chained.items.len(),
            Value::Dropped(found) => found.len(),
            Value::Variants(found) => found.len(),
            Value::Explain(found) => found.len(),
            Value::Nodes(_) | Value::Subjects(_) | Value::Occurrences(_) => 1,
            Value::Relation(_) => unreachable!("compile refuses a relation as an answer"),
        };
        Ok(Items::Listed { at: 0, len })
    }

    pub fn done(&self) -> bool {
        match self {
            Items::Listed { at, len } => at >= len,
            Items::Graphs(graphs) => graphs.done(),
        }
    }
}

fn written_whole(found: &Nodes) -> bool {
    found.complemented || found.universe.is_some()
}

fn listed(value: &Value) -> Option<&'static str> {
    Some(match value {
        Value::Nodes(found) if !written_whole(found) => "nodes",
        Value::Nodes(_) | Value::Subjects(_) | Value::Occurrences(_) => return None,
        Value::Relation(_) => unreachable!("compile refuses a relation as an answer"),
        Value::Rewrites(_) => "rewrites",
        Value::PathCounts(_) => "counts",
        Value::Reaches(_) => "reaches",
        Value::Graphs(_) => "graphs",
        Value::Shortest(_)
        | Value::All(_)
        | Value::Why(_)
        | Value::Dropped(_)
        | Value::Variants(_)
        | Value::Explain(_) => "listings",
    })
}

/// An items chunk's JSON before and after its items.
fn frame(value: &Value) -> (String, &'static str) {
    let Some(key) = listed(value) else {
        return (r#"{"chunk":"items","value":"#.to_string(), "}");
    };
    let mut opening = format!(r#"{{"chunk":"items","value":{{"sort":"{}""#, value.sort());
    if let Value::Nodes(Nodes {
        within: Some(within),
        ..
    }) = value
    {
        opening.push_str(r#","within":"#);
        opening.push_str(&serde_json::to_string(within).expect("a key is JSON"));
    }
    opening.push_str(&format!(r#","{key}":["#));
    (opening, "]}}")
}

pub fn too_long(largest: usize) -> Fail {
    Fail::Budget {
        budget: Budget::Memory,
        message: format!(
            "The answer needs a string longer than the host's largest, {largest} bytes"
        ),
    }
}

pub fn unheld<T>(failure: &Failure, largest: usize) -> Done<T> {
    error(format!(
        "The run failed {}, and not even that fits the host's largest string, {largest} bytes",
        failure.kind
    ))
}

const LISTING_OPEN: &str = r#"{"ok":true,"value":"#;
const LISTING_STATS: &str = r#","stats":"#;

/// A listing's JSON up to its stats, with room for them, counted as it is
/// written, if the whole fits in `largest` bytes.
pub fn listing_value<T: Serialize>(items: &[T], work: &mut Work, largest: usize) -> Done<Vec<u8>> {
    let stats = serde_json::to_string(&LONGEST_STATS).expect("stats are JSON");
    let closed = LISTING_STATS.len() + stats.len() + "}".len();
    let fits = |out: &Vec<u8>, open: usize| {
        if out.len().saturating_add(open + closed) > largest {
            return Err(too_long(largest));
        }
        Ok(())
    };
    let mut holding = work.take(LISTING_OPEN.len() + "[".len())?;
    let mut out = Vec::with_capacity(holding.bytes());
    out.extend_from_slice(LISTING_OPEN.as_bytes());
    out.push(b'[');
    for (at, item) in items.iter().enumerate() {
        work.tick()?;
        if at > 0 {
            holding.room(&mut out, 1)?;
            out.push(b',');
        }
        counted_json(&mut out, &mut holding, 0, item)?;
        fits(&out, "]".len())?;
    }
    fits(&out, "]".len())?;
    let ending = "]".len() + closed;
    if out.len() + ending > out.capacity() {
        holding.add(out.len() + ending)?;
        out.reserve_exact(ending);
        holding.resize(out.capacity())?;
    }
    out.push(b']');
    Ok(out)
}

// -2.2250738585072014e-308 is as long as a double's JSON gets.
pub const LONGEST_STATS: Stats = Stats {
    ms: -f64::MIN_POSITIVE,
    steps: -f64::MIN_POSITIVE,
    held: -f64::MIN_POSITIVE,
    built: -f64::MIN_POSITIVE,
};

#[derive(Serialize)]
struct Problem<'a> {
    kind: &'static str,
    nodes: &'a [i32],
}

#[derive(Serialize)]
struct EndChunk<'a> {
    chunk: &'static str,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'a Failure>,
    problems: Vec<Problem<'a>>,
    stats: &'a Stats,
}

/// A stream's last chunk: how its run ended, its caveat and its stats.
pub fn end_chunk(
    outcome: Result<(), &Failure>,
    unresolved: &[i32],
    incomplete: &[i32],
    stats: &Stats,
) -> String {
    let problems = [("unresolved", unresolved), ("incomplete", incomplete)]
        .into_iter()
        .filter(|(_, nodes)| !nodes.is_empty())
        .map(|(kind, nodes)| Problem { kind, nodes })
        .collect();
    let written = EndChunk {
        chunk: "end",
        status: if outcome.is_ok() { "ok" } else { "error" },
        error: outcome.err(),
        problems,
        stats,
    };
    serde_json::to_string(&written).expect("a chunk is JSON")
}
#[derive(Serialize)]
struct FailedListing<'a> {
    ok: bool,
    error: &'a Failure,
    stats: &'a Stats,
}

pub fn listing(outcome: Result<Vec<u8>, Failure>, stats: &Stats, largest: usize) -> Done<String> {
    match outcome {
        Ok(mut out) => {
            out.extend_from_slice(LISTING_STATS.as_bytes());
            serde_json::to_writer(&mut out, stats).expect("stats are JSON");
            out.push(b'}');
            Ok(String::from_utf8(out).expect("JSON is UTF-8"))
        }
        Err(error) => {
            let failed = |stats| {
                serde_json::to_string(&FailedListing {
                    ok: false,
                    error: &error,
                    stats,
                })
                .expect("a listing is JSON")
            };
            if failed(&LONGEST_STATS).len() > largest {
                return unheld(&error, largest);
            }
            Ok(failed(stats))
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Instant;

    use num_bigint::BigUint;
    use serde_json::json;

    use super::{Handles, Items, Writer};
    use crate::graph::records::Records;
    use crate::query::counts::{Count, Counts};
    use crate::query::engine::{Engine, HostMarks, Nodes, RewriteUse, RunOptions, Value, Variant};
    use crate::query::explain::{Attribution, Explanation};
    use crate::query::node::{LIMITS, Node, compile};
    use crate::query::overlays::Overlays;
    use crate::query::relation::{Chain, Chained, Place, Placed, Reach, Why};
    use crate::spec::Spec;
    use crate::testing::{ROUTE_DOCUMENT, ROUTES};
    use crate::work::{Meter, Work, unmetered};

    // A reference encoding through serde's value tree.
    mod tree {
        use serde::Serialize;
        use serde::ser::{SerializeMap, Serializer};
        use serde_json::value::RawValue;
        use serde_json::{Map, Value as Json, json};

        use num_bigint::BigUint;

        use super::super::{Handles, listed};
        use crate::query::counts::Count;
        use crate::query::engine::{Nodes, Occurrences, Value, Variant};
        use crate::query::explain::Explanation;
        use crate::query::relation::{Chained, Dropped, GraphItem, Placed, Why};
        use crate::query::subjects::SubjectSet;

        fn set(handles: &mut Handles, set: &SubjectSet) -> Json {
            let handle = handles.set(set);
            json!({ "kind": set.kind, "complemented": set.complemented, "handle": handle })
        }

        fn nodes(value: &Nodes, handles: &mut Handles) -> Json {
            let mut out = Map::new();
            out.insert("sort".into(), json!("nodes"));
            out.insert("nodes".into(), json!(value.nodes.as_slice()));
            if value.complemented {
                out.insert("complemented".into(), json!(true));
            }
            if let Some(universe) = &value.universe {
                let handle = handles.universe(universe);
                out.insert(
                    "universe".into(),
                    json!({ "key": universe.key, "kind": universe.kind, "handle": handle }),
                );
            }
            if let Some(within) = &value.within {
                out.insert("within".into(), json!(within));
            }
            Json::Object(out)
        }

        fn occurrences(value: &Occurrences, handles: &mut Handles) -> Json {
            json!({
                "kind": value.kind,
                "targets": value.targets.as_slice(),
                "reached": set(handles, &value.reached),
                "crossed": set(handles, &value.crossed),
                "into": value.into.as_slice(),
            })
        }

        fn bigint(value: &BigUint) -> Json {
            json!({ "$bigint": value.to_string() })
        }

        fn count(value: &Count) -> Json {
            match value {
                Count::Small(small) => json!(small),
                Count::Big(big) => bigint(big),
            }
        }

        fn variant(variant: &Variant) -> Json {
            json!({
                "workspace": variant.workspace,
                "package": variant.package,
                "dependencies": variant.dependencies,
            })
        }

        fn explanation(explanation: &Explanation) -> Json {
            json!({
                "package": explanation.package,
                "states": explanation.states,
                "edges": explanation.edges,
                "attributions": explanation
                    .attributions
                    .iter()
                    .map(|each| json!({
                        "state": each.state,
                        "overlay": each.overlay,
                        "subject": each.subject,
                        "value": each.value,
                    }))
                    .collect::<Vec<_>>(),
            })
        }

        fn chained<K>(found: &Chained<K>, at: usize) -> (Json, &K) {
            let (of, chains, paths) = found.item(at);
            let chains: Vec<Json> = chains
                .iter()
                .map(|chain| match chain.next() {
                    None => json!([chain.read, chain.node]),
                    Some(next) => json!([chain.read, chain.node, next]),
                })
                .collect();
            (json!({ "chains": chains, "paths": paths }), of)
        }

        fn why(found: &Why, at: usize) -> Json {
            let (mut written, &(package, source)) = chained(&found.chained, at);
            written["package"] = json!(package);
            if let Some(source) = source {
                written["source"] = json!(source);
            }
            if let Some(totals) = &found.totals {
                written["total"] = count(&totals.get(at));
            }
            written
        }

        fn dropped(item: &Dropped) -> Json {
            let mut written = json!({
                "nodes": item.nodes,
                "packages": item.packages,
                "unresolved": item.unresolved,
                "incomplete": item.incomplete,
            });
            if let Some(source) = item.source {
                written["source"] = json!(source);
            }
            written
        }

        fn shortest(found: &Chained<(i32, i32)>, at: usize) -> Json {
            let (mut written, &(source, target)) = chained(found, at);
            written["source"] = json!(source);
            written["target"] = json!(target);
            written
        }

        fn placed(found: &Placed, at: usize) -> Json {
            let ((source, target), places, starts) = found.item(at);
            let places: Vec<Json> = places
                .map(|id| {
                    let place = found.places[id];
                    let mut written = vec![json!(place.read), json!(place.node)];
                    written.extend(found.next(id).iter().map(|&next| json!(next)));
                    Json::Array(written)
                })
                .collect();
            json!({
                "source": source,
                "target": target,
                "count": count(&found.counts.get(at)),
                "places": places,
                "starts": starts,
            })
        }

        pub fn graph_item(item: &GraphItem) -> Box<RawValue> {
            let written = match item {
                GraphItem::Block(block) => {
                    json!({ "read": block.read, "nodes": block.nodes, "edges": block.edges, "crossings": block.crossings })
                }
                GraphItem::Source { source, reads } => json!({ "source": source, "reads": reads }),
            };
            serde_json::value::to_raw_value(&written).expect("an item is JSON")
        }

        pub fn item(value: &Value, at: usize, handles: &mut Handles) -> Box<RawValue> {
            let written = match value {
                Value::Nodes(found) if found.complemented || found.universe.is_some() => {
                    nodes(found, handles)
                }
                Value::Nodes(found) => json!(found.nodes[at]),
                Value::Subjects(found) => json!({ "sort": "subjects", "set": set(handles, found) }),
                Value::Occurrences(found) => {
                    json!({ "sort": "occurrences", "occurrences": occurrences(found, handles) })
                }
                Value::Relation(_) => unreachable!("compile refuses a relation as an answer"),
                Value::Rewrites(uses) => {
                    let each = &uses[at];
                    json!({ "pair": each.pair, "from": each.from, "to": each.to, "sources": each.sources })
                }
                Value::PathCounts(counts) => {
                    let (source, target, found) = &counts[at];
                    json!({ "source": source, "target": target, "count": count(found) })
                }
                Value::Reaches(reaches) => {
                    let each = &reaches[at];
                    json!({ "source": each.source, "reaches": each.reaches, "unresolved": each.unresolved, "incomplete": each.incomplete })
                }
                Value::Graphs(_) => unreachable!("graphs are written from their items"),
                Value::Shortest(found) => shortest(found, at),
                Value::All(found) => placed(found, at),
                Value::Why(found) => why(found, at),
                Value::Dropped(found) => dropped(&found[at]),
                Value::Variants(found) => variant(&found[at]),
                Value::Explain(found) => explanation(&found[at]),
            };
            serde_json::value::to_raw_value(&written).expect("an item is JSON")
        }

        enum Run<'a> {
            Whole(&'a RawValue),
            Listed {
                sort: &'static str,
                within: Option<&'a str>,
                key: &'static str,
                items: &'a [Box<RawValue>],
            },
        }

        impl Serialize for Run<'_> {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                match self {
                    Run::Whole(item) => item.serialize(serializer),
                    Run::Listed {
                        sort,
                        within,
                        key,
                        items,
                    } => {
                        let mut map = serializer.serialize_map(None)?;
                        map.serialize_entry("sort", sort)?;
                        if let Some(within) = within {
                            map.serialize_entry("within", within)?;
                        }
                        map.serialize_entry(key, items)?;
                        map.end()
                    }
                }
            }
        }

        #[derive(Serialize)]
        struct ItemsChunk<'a> {
            chunk: &'static str,
            value: Run<'a>,
        }

        pub fn items_chunk(value: &Value, items: &[Box<RawValue>]) -> String {
            let run = match (listed(value), items) {
                (None, [item]) => Run::Whole(item),
                (None, _) => unreachable!("a value written whole is one item"),
                (Some(key), _) => Run::Listed {
                    sort: value.sort(),
                    within: match value {
                        Value::Nodes(found) => found.within.as_deref(),
                        _ => None,
                    },
                    key,
                    items,
                },
            };
            serde_json::to_string(&ItemsChunk {
                chunk: "items",
                value: run,
            })
            .expect("a chunk is JSON")
        }
    }

    fn written(value: &Value, work: &mut Work) -> String {
        let mut items = Items::new(value, work).expect("items");
        let mut ticket = work.ticket();
        let mut writer = Writer::new(work, &mut ticket, value, usize::MAX);
        let mut carried = None;
        let (_, failed) = writer.run(
            value,
            &mut items,
            &mut carried,
            usize::MAX,
            &mut Handles::default(),
        );
        assert!(failed.is_none() && carried.is_none() && items.done());
        writer.finish()
    }

    fn by_tree(value: &Value) -> String {
        let mut handles = Handles::default();
        let mut work = unmetered();
        let items: Vec<_> = match Items::new(value, &mut work).expect("items") {
            Items::Graphs(mut graphs) => {
                std::iter::from_fn(|| graphs.next(&mut work).expect("an item"))
                    .map(|item| tree::graph_item(&item))
                    .collect()
            }
            Items::Listed { len, .. } => (0..len)
                .map(|at| tree::item(value, at, &mut handles))
                .collect(),
        };
        tree::items_chunk(value, &items)
    }

    fn written_values() -> Vec<Value> {
        let big = Count::Big(BigUint::from(u64::MAX) * BigUint::from(u64::MAX));
        vec![
            Value::Nodes(Nodes {
                nodes: Arc::new(vec![3, -1, 7]),
                complemented: false,
                universe: None,
                within: Some("ends \"leg\"\n\u{e9}".into()),
            }),
            Value::Nodes(Nodes {
                nodes: Arc::new(Vec::new()),
                complemented: false,
                universe: None,
                within: None,
            }),
            Value::Rewrites(Arc::new(vec![
                RewriteUse {
                    pair: 4,
                    from: 1,
                    to: 2,
                    sources: vec![7, 8],
                },
                RewriteUse {
                    pair: 5,
                    from: 2,
                    to: 3,
                    sources: Vec::new(),
                },
            ])),
            Value::PathCounts(Arc::new(vec![
                (1, 2, Count::Small(u64::MAX)),
                (3, 4, big.clone()),
            ])),
            Value::Reaches(Arc::new(vec![Reach {
                source: 1,
                reaches: true,
                unresolved: vec![2, 3],
                incomplete: vec![4],
            }])),
            Value::All(Arc::new(Placed {
                places: vec![
                    Place {
                        read: 5,
                        node: 4,
                        end: 0,
                    },
                    Place {
                        read: 1,
                        node: 2,
                        end: 2,
                    },
                    Place {
                        read: 1,
                        node: 4,
                        end: 2,
                    },
                ],
                next: vec![0, 0],
                sources: vec![(1, 1), (2, 2)],
                items: vec![((0, 4), 2), ((1, 4), 3)],
                starts: vec![1, 2],
                counts: {
                    let (mut counts, mut held) = (Counts::default(), unmetered().ticket());
                    counts.push(Count::Small(2), &mut held).expect("push");
                    counts.push(Count::Small(1), &mut held).expect("push");
                    counts
                },
            })),
            Value::Shortest(Arc::new(Chained {
                chains: vec![
                    Chain::new(1, 4, None),
                    Chain::new(1, 2, Some(0)),
                    Chain::new(5, 3, None),
                ],
                paths: vec![0, 1, 1, 2],
                items: vec![((1, 4), 2, 3), ((2, 3), 3, 4)],
            })),
            Value::Why(Arc::new(Why {
                chained: Chained {
                    chains: vec![Chain::new(1, 4, None), Chain::new(7, 1, Some(0))],
                    paths: vec![1, 0, 1],
                    items: vec![((4, Some(1)), 2, 1), ((5, None), 2, 3), ((6, None), 2, 3)],
                },
                totals: Some({
                    let (mut totals, mut held) = (Counts::default(), unmetered().ticket());
                    for total in [
                        Count::Big(BigUint::from(7u8).pow(40)),
                        Count::Small(3),
                        Count::Small(0),
                    ] {
                        totals.push(total, &mut held).expect("push");
                    }
                    totals
                }),
            })),
            Value::Why(Arc::new(Why {
                chained: Chained {
                    chains: vec![Chain::new(2, 9, None)],
                    paths: vec![0],
                    items: vec![((6, None), 1, 1)],
                },
                totals: None,
            })),
            Value::Variants(Arc::new(vec![Variant {
                workspace: vec![1, 2],
                package: 3,
                dependencies: vec![4, 5, 6],
            }])),
            Value::Explain(Arc::new(vec![Explanation {
                package: 4,
                states: vec![(1, 0), (4, 2)],
                edges: vec![(0, 1)],
                attributions: vec![
                    Attribution {
                        state: 1,
                        overlay: "atlas.\"scenic\"".into(),
                        subject: vec![1, 4],
                        value: json!({ "z": [1, 2.5, null], "a": { "\u{1f600}": "\t" } }),
                    },
                    Attribution {
                        state: 0,
                        overlay: "atlas.rank".into(),
                        subject: Vec::new(),
                        value: json!(-0.0),
                    },
                ],
            }])),
        ]
    }

    const QUERIES: [&str; 7] = [
        r#"{"op":"nodes","kind":"stop"}"#,
        r#"{"op":"subjects","kind":"leg"}"#,
        r#"{"op":"ends","input":{"op":"subjects","kind":"leg"}}"#,
        r#"{"op":"occurrences","kind":"leg","input":{"op":"nodes","kind":"stop"}}"#,
        r#"{"op":"graph","input":{"op":"paths","walk":"route","sources":{"op":"nodes","kind":"route"},"targets":{"op":"nodes","kind":"stop"}}}"#,
        r#"{"op":"rewrites","walk":"route","input":{"op":"nodes","kind":"route"}}"#,
        r#"{"op":"ends","input":{"op":"set","operation":"except","left":{"op":"subjects","kind":"leg"},"right":{"op":"set","operation":"except","left":{"op":"subjects","kind":"leg"},"right":{"op":"subjects","kind":"leg"}}}}"#,
    ];

    fn answered(query: &str) -> Value {
        let spec = Arc::new(Spec::compile(ROUTES).expect("spec"));
        let records = Arc::new(Records::parse(&spec, ROUTE_DOCUMENT).expect("records"));
        let mut engine = Engine::new(spec, records, HostMarks::default()).expect("engine");
        let node = Node::parse(query).expect("query");
        let plan = compile(&engine.spec, &node, &|_| None, LIMITS).expect("plan");
        let options = RunOptions {
            params: Default::default(),
            limits: LIMITS,
            meter: Meter {
                budget: f64::INFINITY,
                time_limit_ms: f64::INFINITY,
                memory_limit: f64::INFINITY,
                asked: Instant::now(),
            },
        };
        let answer = engine
            .run(&node, &plan, &options, Overlays::default())
            .expect("answer");
        answer.outcome.ok().expect("a value")
    }

    #[test]
    fn writes_what_the_value_tree_wrote() {
        let values = written_values()
            .into_iter()
            .chain(QUERIES.iter().map(|query| answered(query)));
        let mut sorts = Vec::new();
        for value in values {
            assert_eq!(
                written(&value, &mut unmetered()),
                by_tree(&value),
                "{}",
                value.sort()
            );
            sorts.push(match &value {
                Value::Nodes(found) if found.universe.is_some() => "all but",
                _ => value.sort(),
            });
        }
        sorts.sort_unstable();
        sorts.dedup();
        assert_eq!(sorts.len(), 13);
    }

    #[test]
    fn charges_a_step_per_element_written() {
        let explained = |size: usize| {
            Value::Explain(Arc::new(vec![Explanation {
                package: 1,
                states: (0..size as i32).map(|node| (1, node)).collect(),
                edges: (1..size).map(|at| (at - 1, at)).collect(),
                attributions: Vec::new(),
            }]))
        };
        let steps = |size: usize| {
            let mut work = unmetered();
            written(&explained(size), &mut work);
            work.spent
        };
        assert_eq!(steps(0), 1.0);
        assert_eq!(steps(10), 1.0 + 10.0 + 9.0);
        assert_eq!(steps(1000), 1.0 + 1000.0 + 999.0);
    }
}
