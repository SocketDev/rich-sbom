use crate::query::encode::{self, Handles, Items, Writer};
use crate::query::engine::{Answer, Engine, Failure, Value, reported};
use crate::work::{Counted, Done, Fail, Stats, Ticket, Work, error};

/// A run's answer, written a chunk at a time, metered as the run.
pub struct Cursor {
    outcome: Result<Counted<Value>, Failure>,
    items: Option<Items>,
    unresolved: Vec<i32>,
    incomplete: Vec<i32>,
    caveat: Ticket,
    work: Work,
    // Written past the last chunk's bytes; it opens the next one.
    carried: Option<Vec<u8>>,
    writing: Ticket,
    opened: bool,
    ended: bool,
}

/// A chunk's JSON, naming its own sets and universes by their index in `handles`.
pub struct Chunk {
    pub json: String,
    pub handles: Handles,
    pub end: bool,
}

impl Cursor {
    pub(crate) fn new(
        outcome: Result<Counted<Value>, Failure>,
        (unresolved, incomplete, caveat): (Vec<i32>, Vec<i32>, Ticket),
        mut work: Work,
    ) -> Cursor {
        work.pause();
        Cursor {
            outcome,
            items: None,
            unresolved,
            incomplete,
            caveat,
            writing: work.ticket(),
            work,
            carried: None,
            opened: false,
            ended: false,
        }
    }

    pub fn into_answer(self) -> Answer {
        Answer {
            stats: self.work.stats(),
            outcome: self.outcome.map(Counted::into_inner),
            unresolved: self.unresolved,
            incomplete: self.incomplete,
        }
    }

    /// The next run of items, of at most `max_bytes` or one item, then the end,
    /// on the engine that started it. An empty value is one run. A chunk's JSON
    /// is at most `largest` bytes, or the run fails `memory`, and errs if its
    /// failure cannot fit either. The items written before a failure are one
    /// more run. The run's clock stops between calls.
    pub fn next(&mut self, engine: &mut Engine, max_bytes: usize, largest: usize) -> Done<Chunk> {
        if self.ended {
            return error("The query's stream has ended");
        }
        self.work.resume();
        let chunk = self.write(engine, max_bytes, largest);
        self.work.pause();
        if chunk.is_err() {
            self.ended = true;
        }
        chunk
    }

    fn write(&mut self, engine: &mut Engine, max_bytes: usize, largest: usize) -> Done<Chunk> {
        if let Ok(value) = &self.outcome
            && self.items.is_none()
        {
            match Items::new(value, &mut self.work) {
                Ok(items) => self.items = Some(items),
                Err(fail) => {
                    self.fail(engine, fail)?;
                    return self.end(engine, largest);
                }
            }
        }
        if let Ok(value) = &self.outcome
            && let Some(items) = &mut self.items
            && (!self.opened || self.carried.is_some() || !items.done())
        {
            let mut handles = Handles::default();
            let mut writer = Writer::new(&mut self.work, &mut self.writing, value, largest);
            let (written, failed) =
                writer.run(value, items, &mut self.carried, max_bytes, &mut handles);
            let json = writer.finish();
            if let Some(fail) = failed {
                self.fail(engine, fail)?;
                if written == 0 {
                    return self.end(engine, largest);
                }
            }
            self.opened = true;
            return Ok(Chunk {
                json,
                handles,
                end: false,
            });
        }
        self.end(engine, largest)
    }

    // The answer goes before the run's cache entries, which keep what something still holds.
    fn fail(&mut self, engine: &mut Engine, fail: Fail) -> Done<()> {
        self.items = None;
        let reported = reported::<()>(Err(fail));
        if let Ok(Err(failure)) = reported {
            self.outcome = Err(failure);
            engine.drop_run(&self.work);
            return Ok(());
        }
        engine.drop_run(&self.work);
        reported.map(|_| ())
    }

    // The end is held at its longest before its stats are read, so `held` counts it.
    fn end(&mut self, engine: &mut Engine, largest: usize) -> Done<Chunk> {
        self.ended = true;
        self.items = None;
        let longest = self.fit(engine, largest)?;
        if let Err(fail) = self.writing.resize(longest) {
            if self.outcome.is_ok() {
                self.fail(engine, fail)?;
            }
            self.fit(engine, largest)?;
        }
        Ok(Chunk {
            json: self.end_json(&self.work.stats()),
            handles: Handles::default(),
            end: true,
        })
    }

    // Measured with its stats at their longest, so its stats never decide.
    fn fit(&mut self, engine: &mut Engine, largest: usize) -> Done<usize> {
        let longest = self.end_json(&encode::LONGEST_STATS).len();
        if longest <= largest {
            return Ok(longest);
        }
        if self.outcome.is_ok() {
            self.fail(engine, encode::too_long(largest))?;
        }
        self.unresolved.clear();
        self.incomplete.clear();
        self.caveat.shrink(0);
        let longest = self.end_json(&encode::LONGEST_STATS).len();
        match &self.outcome {
            Err(failure) if longest > largest => encode::unheld(failure, largest),
            _ => Ok(longest),
        }
    }

    fn end_json(&self, stats: &Stats) -> String {
        encode::end_chunk(
            self.outcome.as_ref().map(|_| ()),
            &self.unresolved,
            &self.incomplete,
            stats,
        )
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Instant;

    use serde_json::{Value as Json, json};

    use super::Cursor;
    use crate::graph::records::Records;
    use crate::query::encode;
    use crate::query::engine::{Answer, Engine, HostMarks, RunOptions, Value};
    use crate::query::explain::Explanation;
    use crate::query::node::{LIMITS, Node, compile};
    use crate::query::overlays::Overlays;
    use crate::spec::Spec;
    use crate::testing::{ROUTE_DOCUMENT, ROUTES};
    use crate::util::bytes::HeapBytes;
    use crate::work::Work;
    use crate::work::{Counted, Done, Fail, Meter};

    const STOPS: &str = r#"{"op":"nodes","kind":"stop"}"#;

    fn listed_paths() -> String {
        format!(
            r#"{{"op":"shortest","k":1,"input":{{"op":"paths","walk":"route","sources":{{"op":"nodes","kind":"route"}},"targets":{STOPS}}}}}"#
        )
    }

    fn placed_paths() -> String {
        format!(
            r#"{{"op":"all","input":{{"op":"paths","walk":"route","sources":{{"op":"nodes","kind":"route"}},"targets":{STOPS}}}}}"#
        )
    }

    fn graphs() -> String {
        format!(
            r#"{{"op":"graph","input":{{"op":"paths","walk":"route","sources":{{"op":"nodes","kind":"route"}},"targets":{STOPS}}}}}"#
        )
    }

    fn engine() -> Engine {
        engine_of(ROUTE_DOCUMENT)
    }

    fn engine_of(document: &[u8]) -> Engine {
        let spec = Arc::new(Spec::compile(ROUTES).expect("spec"));
        let records = Arc::new(Records::parse(&spec, document).expect("records"));
        Engine::new(spec, records, HostMarks::default()).expect("engine")
    }

    // A memory failure's end fits; the path to stop 1, through every stop, does not.
    const HOLDS_A_FAILURE: usize = 400;

    fn long_route() -> Engine {
        let stops = 200;
        let mut records = vec![r#"{"n":[2]}"#.to_string(), "{}".to_string()];
        records.extend((2..stops - 1).map(|at| format!(r#"{{"n":[{}]}}"#, at + 1)));
        records.push(r#"{"n":[1]}"#.to_string());
        let document = format!(
            r#"{{"spec":"routes","version":1,"s":[{}],"r":[{{"s":[0]}}]}}"#,
            records.join(",")
        );
        engine_of(document.as_bytes())
    }

    fn options(budget: f64) -> RunOptions {
        RunOptions {
            params: Default::default(),
            limits: LIMITS,
            meter: Meter {
                budget,
                time_limit_ms: f64::INFINITY,
                memory_limit: f64::INFINITY,
                asked: Instant::now(),
            },
        }
    }

    fn started(engine: &mut Engine, query: &str, budget: f64) -> Cursor {
        started_with(engine, query, options(budget))
    }

    fn started_with(engine: &mut Engine, query: &str, options: RunOptions) -> Cursor {
        let node = Node::parse(query).expect("query");
        let plan = compile(&engine.spec, &node, &|_| None, LIMITS).expect("plan");
        engine
            .start(&node, &plan, &options, Overlays::default())
            .expect("cursor")
    }

    fn ran(engine: &mut Engine, query: &str) -> Answer {
        let node = Node::parse(query).expect("query");
        let plan = compile(&engine.spec, &node, &|_| None, LIMITS).expect("plan");
        engine
            .run(&node, &plan, &options(f64::INFINITY), Overlays::default())
            .expect("answer")
    }

    fn drained(engine: &mut Engine, cursor: &mut Cursor, max_bytes: usize) -> Vec<Json> {
        let mut chunks = Vec::new();
        loop {
            let chunk = cursor.next(engine, max_bytes, usize::MAX).expect("chunk");
            chunks.push(serde_json::from_str(&chunk.json).expect("JSON"));
            if chunk.end {
                break;
            }
        }
        assert!(cursor.next(engine, max_bytes, usize::MAX).is_err());
        chunks
    }

    fn streamed_on(engine: &mut Engine, query: &str, options: RunOptions) -> Vec<Json> {
        let mut cursor = started_with(engine, query, options);
        drained(engine, &mut cursor, 0)
    }

    fn streamed(query: &str, budget: f64, max_bytes: usize) -> Vec<Json> {
        let mut engine = engine();
        let mut cursor = started(&mut engine, query, budget);
        drained(&mut engine, &mut cursor, max_bytes)
    }

    fn ends_once_last(chunks: &[Json]) -> &Json {
        let ends = chunks
            .iter()
            .filter(|chunk| chunk["chunk"] == "end")
            .count();
        assert_eq!(ends, 1);
        let last = chunks.last().expect("a chunk");
        assert_eq!(last["chunk"], "end");
        last
    }

    fn items(chunks: &[Json], key: &str) -> Vec<Json> {
        chunks
            .iter()
            .filter(|chunk| chunk["chunk"] == "items")
            .flat_map(|chunk| chunk["value"][key].as_array().expect("items").clone())
            .collect()
    }

    #[test]
    fn streams_each_item_once_in_order() {
        for (query, key) in [
            (STOPS.to_string(), "nodes"),
            (listed_paths(), "listings"),
            (placed_paths(), "listings"),
            (graphs(), "graphs"),
        ] {
            let whole = streamed(&query, f64::INFINITY, usize::MAX);
            let cut = streamed(&query, f64::INFINITY, 0);
            assert_eq!(whole.len(), 2);
            assert_eq!(items(&cut, key), items(&whole, key));
            assert_eq!(cut.len(), items(&whole, key).len() + 1);
            assert_eq!(ends_once_last(&cut)["status"], "ok");
            assert_eq!(
                ends_once_last(&cut)["stats"]["steps"],
                ends_once_last(&whole)["stats"]["steps"]
            );
        }
        assert_eq!(
            items(&streamed(STOPS, f64::INFINITY, 0), "nodes"),
            [json!(0), json!(1), json!(2), json!(3)]
        );
    }

    fn runs(max_bytes: usize) -> Vec<Vec<usize>> {
        streamed(&listed_paths(), f64::INFINITY, max_bytes)
            .iter()
            .filter(|chunk| chunk["chunk"] == "items")
            .map(|chunk| {
                chunk["value"]["listings"]
                    .as_array()
                    .expect("items")
                    .iter()
                    .map(|item| item.to_string().len())
                    .collect()
            })
            .collect()
    }

    #[test]
    fn fills_each_run_to_its_bytes_but_one_item() {
        let sizes: Vec<usize> = runs(usize::MAX).concat();
        let (least, most) = (
            sizes.iter().min().expect("items"),
            sizes.iter().max().expect("items"),
        );
        for max_bytes in [0, least + most - 1, least + most, *most - 1] {
            let found = runs(max_bytes);
            assert_eq!(found.concat(), sizes);
            for (run, next) in found.iter().zip(found.iter().skip(1)) {
                assert!(run.iter().sum::<usize>() + next[0] > max_bytes);
            }
            for run in &found {
                assert!(run.len() == 1 || run.iter().sum::<usize>() <= max_bytes);
            }
        }
        assert!(runs(least + most).iter().any(|run| run.len() > 1));
        assert!(runs(most - 1).iter().any(|run| run[0] > most - 1));
    }

    #[test]
    fn writes_an_empty_or_whole_value_as_one_run() {
        let empty =
            format!(r#"{{"op":"set","operation":"except","left":{STOPS},"right":{STOPS}}}"#);
        let chunks = streamed(&empty, f64::INFINITY, 0);
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0]["value"], json!({ "sort": "nodes", "nodes": [] }));
        let chunks = streamed(r#"{"op":"subjects","kind":"leg"}"#, f64::INFINITY, 0);
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0]["value"]["sort"], "subjects");
    }

    #[test]
    fn ends_in_error_once_writing_passes_the_budget() {
        let steps = ends_once_last(&streamed(STOPS, f64::INFINITY, 0))["stats"]["steps"]
            .as_f64()
            .expect("steps");
        for max_bytes in [0, usize::MAX] {
            let chunks = streamed(STOPS, steps - 1.0, max_bytes);
            assert_eq!(items(&chunks, "nodes"), [json!(0), json!(1), json!(2)]);
            let end = ends_once_last(&chunks);
            assert_eq!(end["status"], "error");
            assert_eq!(end["error"]["kind"], "steps");
            assert!(end.get("problems").is_some());
        }
        let failed = streamed(STOPS, 0.0, 0);
        assert_eq!(failed.len(), 1);
        assert_eq!(ends_once_last(&failed)["status"], "error");
    }

    #[test]
    fn keeps_the_graph_items_written_before_a_failure() {
        let whole = streamed(&graphs(), f64::INFINITY, 0);
        let steps = ends_once_last(&whole)["stats"]["steps"]
            .as_f64()
            .expect("steps");
        let all = items(&whole, "graphs");
        let failed = streamed(&graphs(), steps - 1.0, 0);
        let some = items(&failed, "graphs");
        assert!(!some.is_empty() && some.len() < all.len());
        assert_eq!(some, all[..some.len()]);
        assert_eq!(ends_once_last(&failed)["error"]["kind"], "steps");
    }

    fn stat(chunks: &[Json], name: &str) -> f64 {
        ends_once_last(chunks)["stats"][name]
            .as_f64()
            .expect("a stat")
    }

    #[test]
    fn fails_a_graph_stream_at_any_step_keeping_the_items_before() {
        let whole = streamed(&graphs(), f64::INFINITY, 0);
        let all = items(&whole, "graphs");
        for budget in 0..stat(&whole, "steps") as usize {
            let failed = streamed(&graphs(), budget as f64, 0);
            let some = items(&failed, "graphs");
            assert_eq!(some, all[..some.len()]);
            assert_eq!(ends_once_last(&failed)["error"]["kind"], "steps");
            assert!(stat(&failed, "steps") <= budget as f64);
        }
    }

    #[test]
    fn fails_a_graph_stream_past_its_memory_keeping_the_items_before() {
        let warmed = || {
            let mut engine = engine();
            ran(&mut engine, &graphs());
            engine
        };
        let whole = streamed_on(&mut warmed(), &graphs(), options(f64::INFINITY));
        let (all, held) = (items(&whole, "graphs"), stat(&whole, "held"));
        let mut midway = false;
        for limit in (0..held as usize).rev().step_by(16) {
            let mut options = options(f64::INFINITY);
            options.meter.memory_limit = limit as f64;
            let failed = streamed_on(&mut warmed(), &graphs(), options);
            let some = items(&failed, "graphs");
            assert_eq!(some, all[..some.len()]);
            assert_eq!(ends_once_last(&failed)["error"]["kind"], "memory");
            assert!(stat(&failed, "held") <= limit as f64);
            midway |= !some.is_empty();
        }
        assert!(midway);
    }

    #[test]
    fn runs_as_a_drained_stream_pays() {
        for query in [STOPS.to_string(), listed_paths(), placed_paths()] {
            let streamed = ends_once_last(&streamed(&query, f64::INFINITY, 0))["stats"]["steps"]
                .as_f64()
                .expect("steps");
            assert_eq!(ran(&mut engine(), &query).stats.steps, streamed);
        }
    }

    #[test]
    fn drops_a_failed_stream_s_entries_after_other_runs() {
        let stream = format!(
            r#"{{"op":"set","operation":"intersect","left":{{"op":"ends","input":{{"op":"subjects","kind":"leg"}}}},"right":{STOPS}}}"#
        );
        let other = r#"{"op":"ends","input":{"op":"subjects","kind":"route"}}"#;
        let full = ran(&mut engine(), &stream).stats.steps;
        let mut fresh = engine();
        ran(&mut fresh, other);
        let expected = ran(&mut fresh, &stream).stats;
        let mut kept = engine();
        let mut cursor = started(&mut kept, &stream, full - 1.0);
        ran(&mut kept, other);
        let chunks = drained(&mut kept, &mut cursor, 0);
        assert!(!items(&chunks, "nodes").is_empty());
        assert_eq!(ends_once_last(&chunks)["status"], "error");
        let again = ran(&mut kept, &stream).stats;
        assert_eq!(
            (again.steps, again.held, again.built),
            (expected.steps, expected.held, expected.built)
        );
    }

    #[test]
    fn fails_memory_while_writing_an_item_and_keeps_those_before() {
        let explained = |package: i32, size: usize| Explanation {
            package,
            states: (0..size as i32).map(|node| (1, node)).collect(),
            edges: (1..size).map(|at| (at - 1, at)).collect(),
            attributions: Vec::new(),
        };
        let value = Value::Explain(Arc::new(vec![
            explained(1, 2),
            explained(2, 2),
            explained(3, 100_000),
        ]));
        let answer = value.heap_bytes() as f64;
        let mut meter = options(f64::INFINITY).meter;
        meter.memory_limit = answer + 1000.0;
        let mut work = Work::new("graph", &meter);
        let value = Counted::new(value, &mut work).expect("held");
        let caveat = (Vec::new(), Vec::new(), work.ticket());
        let mut cursor = Cursor::new(Ok(value), caveat, work);
        let chunks = drained(&mut engine(), &mut cursor, usize::MAX);
        let packages: Vec<Json> = items(&chunks, "listings")
            .iter()
            .map(|listing| listing["package"].clone())
            .collect();
        assert_eq!(packages, [json!(1), json!(2)]);
        let end = ends_once_last(&chunks);
        assert_eq!(end["error"]["kind"], "memory");
        assert!(end["stats"]["steps"].as_f64().expect("steps") < 1000.0);
        assert!(end["stats"]["held"].as_f64().expect("held") < answer + 2100.0);
    }

    #[test]
    fn frees_its_answer_when_dropped() {
        let mut engine = engine();
        let cursor = started(&mut engine, STOPS, f64::INFINITY);
        let Ok(Value::Nodes(found)) = cursor.outcome.as_deref() else {
            panic!("Expected nodes");
        };
        let answer = Arc::downgrade(&found.nodes);
        drop(cursor);
        assert!(answer.upgrade().is_none());
    }

    fn texts(mut engine: Engine, query: &str, largest: usize) -> (Engine, Vec<String>) {
        let mut cursor = started(&mut engine, query, f64::INFINITY);
        let mut texts = Vec::new();
        loop {
            let chunk = cursor
                .next(&mut engine, usize::MAX, largest)
                .expect("chunk");
            texts.push(chunk.json);
            if chunk.end {
                return (engine, texts);
            }
        }
    }

    #[test]
    fn keeps_each_chunk_within_the_largest_string_or_fails_memory() {
        let query = listed_paths();
        let (_, whole) = texts(engine(), &query, usize::MAX);
        let sizes: Vec<usize> = runs(usize::MAX).concat();
        let frame = whole[0].len() - sizes.iter().sum::<usize>() - (sizes.len() - 1);
        let longest = encode::end_chunk(Ok(()), &[], &[], &encode::LONGEST_STATS).len();
        let mut fit = frame + sizes[0];
        for size in &sizes[1..] {
            if fit >= longest {
                break;
            }
            fit += 1 + size;
        }
        assert!(fit >= longest);
        let (_, cut) = texts(engine(), &query, fit);
        assert_eq!(cut[0].len(), fit);
        assert!(cut.len() > 2);
        assert!(cut.iter().all(|text| text.len() <= fit));
        let parsed: Vec<Json> = cut
            .iter()
            .map(|text| serde_json::from_str(text).expect("JSON"))
            .collect();
        assert_eq!(
            items(&parsed, "listings"),
            items(&streamed(&query, f64::INFINITY, usize::MAX), "listings")
        );

        let (mut kept, failed) = texts(long_route(), &query, HOLDS_A_FAILURE);
        assert!(failed.iter().all(|text| text.len() <= HOLDS_A_FAILURE));
        let failed: Vec<Json> = failed
            .iter()
            .map(|text| serde_json::from_str(text).expect("JSON"))
            .collect();
        assert_eq!(items(&failed, "listings").len(), 1);
        let end = ends_once_last(&failed);
        assert_eq!(end["status"], "error");
        assert_eq!(end["error"]["kind"], "memory");
        let again = ran(&mut kept, &query).stats;
        let fresh = ran(&mut long_route(), &query).stats;
        assert_eq!(
            (again.steps, again.held, again.built),
            (fresh.steps, fresh.held, fresh.built)
        );
    }

    #[test]
    fn checks_each_call_s_largest_string_for_what_it_carried() {
        let second = |largest: usize| {
            let mut engine = long_route();
            let mut cursor = started(&mut engine, &listed_paths(), f64::INFINITY);
            assert!(!cursor.next(&mut engine, 0, usize::MAX).expect("chunk").end);
            cursor.next(&mut engine, 0, largest).expect("chunk")
        };
        let carried = second(usize::MAX).json.len();
        assert!(!second(carried).end);
        let next = second(carried - 1);
        assert!(next.end && next.json.len() < carried);
        let end: Json = serde_json::from_str(&next.json).expect("JSON");
        assert_eq!(end["error"]["kind"], "memory");
        assert_eq!(end["problems"], json!([]));
    }

    fn assert_unheld(written: Done<String>) {
        let Err(Fail::Error(message)) = written else {
            panic!("Expected the failure not to fit");
        };
        assert!(message.contains("not even that fits"));
    }

    #[test]
    fn throws_when_not_even_its_failure_fits() {
        let mut engine = engine();
        let empty =
            format!(r#"{{"op":"set","operation":"except","left":{STOPS},"right":{STOPS}}}"#);
        let mut cursor = started(&mut engine, &empty, f64::INFINITY);
        assert_unheld(cursor.next(&mut engine, 0, 1).map(|chunk| chunk.json));
        assert!(cursor.next(&mut engine, 0, usize::MAX).is_err());
    }

    #[test]
    fn decides_the_end_without_its_time() {
        let longest = encode::end_chunk(Ok(()), &[], &[], &encode::LONGEST_STATS).len();
        let ended = |largest: usize| {
            let mut engine = engine();
            let mut cursor = started(&mut engine, STOPS, f64::INFINITY);
            let items = cursor
                .next(&mut engine, usize::MAX, largest)
                .expect("items");
            assert!(!items.end);
            cursor.next(&mut engine, usize::MAX, largest).is_ok()
        };
        assert!(ended(longest));
        assert!(!ended(longest - 1));
    }

    #[test]
    fn holds_a_listing_and_fails_memory_past_the_largest_string() {
        let mut engine = long_route();
        let Ok(Value::Subjects(set)) =
            ran(&mut engine, r#"{"op":"subjects","kind":"leg"}"#).outcome
        else {
            panic!("Expected subjects");
        };
        let meter = options(f64::INFINITY).meter;
        let text = engine
            .subject_paths(&set, &meter, usize::MAX)
            .expect("listing");
        let whole: Json = serde_json::from_str(&text).expect("JSON");
        assert_eq!(whole["ok"], true);
        assert!(whole["stats"]["held"].as_f64().expect("held") >= text.len() as f64);
        let failed = engine
            .subject_paths(&set, &meter, text.len() - 1)
            .expect("listing");
        assert!(failed.len() < text.len());
        let failed: Json = serde_json::from_str(&failed).expect("JSON");
        assert_eq!(failed["error"]["kind"], "memory");

        let legs = r#"{"op":"subjects","kind":"leg"}"#;
        let none = format!(r#"{{"op":"set","operation":"except","left":{legs},"right":{legs}}}"#);
        let Ok(Value::Subjects(empty)) = ran(&mut engine, &none).outcome else {
            panic!("Expected subjects");
        };
        let text = engine
            .subject_paths(&empty, &meter, usize::MAX)
            .expect("listing");
        assert_unheld(engine.subject_paths(&empty, &meter, text.len() - 1));
    }
}
