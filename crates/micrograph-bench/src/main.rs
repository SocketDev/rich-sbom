use std::alloc::{GlobalAlloc, Layout};
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Instant;

use serde::Deserialize;
use tikv_jemallocator::Jemalloc;

use micrograph::{
    Answer, Engine, HostMarks, LIMITS, Meter, Node, OverlayValues, Overlays, ParamValue, Plan,
    RUN_CHUNK_BYTES, Records, RunOptions, Spec, Stats, compile,
};

struct Counting;

static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);
// The live bytes when the audited run started, and the most any allocation of it passed what it counted by.
static START: AtomicUsize = AtomicUsize::new(usize::MAX);
static EXCESS: AtomicUsize = AtomicUsize::new(0);
static TRACED: AtomicUsize = AtomicUsize::new(0);
static TRACING: AtomicBool = AtomicBool::new(false);
static TRACE_FROM: AtomicUsize = AtomicUsize::new(usize::MAX);

fn grew(by: usize) {
    let now = LIVE.fetch_add(by, Ordering::Relaxed) + by;
    PEAK.fetch_max(now, Ordering::Relaxed);
    audit(now, by);
}

fn audit(now: usize, by: usize) {
    let start = START.load(Ordering::Relaxed);
    if start == usize::MAX || TRACING.load(Ordering::Relaxed) {
        return;
    }
    // SAFETY: the bench runs one query at a time on this thread.
    let Some(counted) = (unsafe { micrograph::audit::counted() }) else {
        return;
    };
    let excess = now.saturating_sub(start).saturating_sub(counted);
    if excess <= EXCESS.load(Ordering::Relaxed) {
        return;
    }
    EXCESS.store(excess, Ordering::Relaxed);
    let traced = TRACED.load(Ordering::Relaxed);
    if excess >= TRACE_FROM.load(Ordering::Relaxed) && excess > traced + traced / 4 {
        TRACING.store(true, Ordering::Relaxed);
        TRACED.store(excess, Ordering::Relaxed);
        let trace = std::backtrace::Backtrace::force_capture().to_string();
        if std::env::var_os("AUDIT_RAW").is_some() {
            eprintln!("{trace}");
        }
        let frames: Vec<&str> = trace
            .lines()
            .map(str::trim)
            .filter(|line| line.contains("crates/micrograph/src/") && !line.contains("src/work.rs"))
            .map(|line| line.rsplit("crates/micrograph/src/").next().unwrap_or(line))
            .take(6)
            .collect();
        eprintln!(
            "excess {} MB, allocating {} MB:\n    {}",
            mb(excess as f64),
            mb(by as f64),
            frames.join("\n    ")
        );
        TRACING.store(false, Ordering::Relaxed);
    }
}

// SAFETY: forwards every call to jemalloc unchanged; only counts the sizes.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let at = unsafe { Jemalloc.alloc(layout) };
        if !at.is_null() {
            grew(layout.size());
        }
        at
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let at = unsafe { Jemalloc.alloc_zeroed(layout) };
        if !at.is_null() {
            grew(layout.size());
        }
        at
    }

    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        unsafe { Jemalloc.dealloc(at, layout) };
        LIVE.fetch_sub(layout.size(), Ordering::Relaxed);
    }

    unsafe fn realloc(&self, at: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        let moved = unsafe { Jemalloc.realloc(at, layout, size) };
        if !moved.is_null() {
            match size.checked_sub(layout.size()) {
                // A move holds both blocks at once.
                Some(_) if moved != at => {
                    grew(size);
                    LIVE.fetch_sub(layout.size(), Ordering::Relaxed);
                }
                Some(more) => grew(more),
                None => {
                    LIVE.fetch_sub(layout.size() - size, Ordering::Relaxed);
                }
            }
        }
        moved
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

fn live() -> usize {
    LIVE.load(Ordering::Relaxed)
}

fn peak_from_now() -> usize {
    let now = live();
    PEAK.store(now, Ordering::Relaxed);
    now
}

fn peak() -> usize {
    PEAK.load(Ordering::Relaxed)
}

const USAGE: &str = "usage: micrograph-bench <dir> list
       micrograph-bench <dir> <query> cold|warm <runs>
       micrograph-bench <dir> <query> mem
       micrograph-bench <dir> <query> digest
       micrograph-bench <dir> <query> bound
       micrograph-bench <dir> session <rounds>

<dir> holds spec.json, doc.json, queries.json ({params, queries: [{name, node}]})
and optionally overlays.json ([{name, kind, starts, paths, texts}]).
MEMORY_LIMIT_MB sets the runs' memory limit: a number, or `default`.
`bound` runs the query under a fraction of each limit it needs warm, and reports how far
each refusal passed its limit and how far its allocations passed the bytes it counted;
AUDIT_TRACE_MB prints where allocations first pass what is counted by that much.
`session` runs every query in turn on one engine, `rounds` times, and reports per round
what the runs built and what the cache keeps; CACHE_LIMIT_MB sets its limit.";

#[derive(Deserialize)]
struct Query {
    name: String,
    node: serde_json::Value,
}

#[derive(Deserialize)]
struct Queries {
    #[serde(default)]
    params: HashMap<String, Vec<String>>,
    queries: Vec<Query>,
}

#[derive(Deserialize)]
struct Overlay {
    name: String,
    kind: String,
    starts: Vec<u32>,
    paths: Vec<i32>,
    texts: Vec<String>,
}

struct Setup {
    spec: Arc<Spec>,
    records: Arc<Records>,
    overlays: Overlays,
    node: Node,
    plan: Plan,
    params: HashMap<String, Vec<String>>,
}

fn mb(bytes: f64) -> String {
    format!("{:.2}", bytes / (1024.0 * 1024.0))
}

impl Queries {
    fn read(dir: &str) -> Result<Queries, String> {
        serde_json::from_str(&read(&format!("{dir}/queries.json"))?).map_err(|e| e.to_string())
    }
}

fn read(path: &str) -> Result<String, String> {
    std::fs::read_to_string(path).map_err(|problem| format!("{path}: {problem}"))
}

fn failed(fail: micrograph::Fail) -> String {
    format!("{fail:?}")
}

fn overlays(dir: &str) -> Result<Overlays, String> {
    let path = format!("{dir}/overlays.json");
    if !std::fs::exists(&path).map_err(|problem| problem.to_string())? {
        return Ok(Overlays::default());
    }
    let read: Vec<Overlay> = serde_json::from_str(&read(&path)?).map_err(|e| e.to_string())?;
    let mut overlays = Overlays {
        present: true,
        revision: 1.0,
        ..Overlays::default()
    };
    for Overlay {
        name,
        kind,
        starts,
        paths,
        texts,
    } in read
    {
        overlays.kinds.insert(name.clone(), kind);
        let values = OverlayValues {
            starts,
            paths,
            texts,
        };
        overlays.values.insert(name, Arc::new(values));
    }
    Ok(overlays)
}

impl Setup {
    fn read(dir: &str, name: &str) -> Result<Setup, String> {
        let spec = Spec::compile(&read(&format!("{dir}/spec.json"))?).map_err(|e| e.to_string())?;
        let spec = Arc::new(spec);
        let queries = Queries::read(dir)?;
        let query = queries
            .queries
            .iter()
            .find(|query| query.name == name)
            .ok_or_else(|| format!("{name} is not in the queries"))?;
        let overlays = overlays(dir)?;
        let node = Node::parse(&query.node.to_string()).map_err(failed)?;
        let kind_of = |name: &str| overlays.kind_of(name).map(str::to_string);
        let plan = compile(&spec, &node, &kind_of, LIMITS).map_err(failed)?;
        let document = format!("{dir}/doc.json");
        let bytes = std::fs::read(&document).map_err(|problem| format!("{document}: {problem}"))?;
        let records = Arc::new(Records::parse(&spec, &bytes).map_err(failed)?);
        Ok(Setup {
            spec,
            records,
            overlays,
            node,
            plan,
            params: queries.params,
        })
    }

    fn engine(&self) -> Result<Engine, String> {
        Engine::new(
            self.spec.clone(),
            self.records.clone(),
            HostMarks::default(),
        )
        .map_err(failed)
    }

    fn options(&self, engine: &Engine) -> Result<RunOptions, String> {
        let memory_limit = match std::env::var("MEMORY_LIMIT_MB").ok().as_deref() {
            None => f64::INFINITY,
            Some("default") => engine.default_memory_limit(),
            Some(mb) => {
                mb.parse::<f64>()
                    .map_err(|_| format!("MEMORY_LIMIT_MB is no number: {mb}"))?
                    * 1024.0
                    * 1024.0
            }
        };
        let mut params = micrograph::Params::default();
        for name in &self.plan.params {
            let values = self
                .params
                .get(name)
                .ok_or_else(|| format!("The queries give no parameter {name}"))?;
            params.insert(name.clone(), ParamValue::Many(values.clone()));
        }
        Ok(RunOptions {
            params,
            limits: LIMITS,
            meter: Meter {
                budget: f64::INFINITY,
                time_limit_ms: f64::INFINITY,
                memory_limit,
                asked: Instant::now(),
            },
        })
    }

    fn limited(&self, engine: &mut Engine, meter: Meter) -> Result<Answer, String> {
        let options = RunOptions {
            meter,
            ..self.options(engine)?
        };
        engine
            .run(&self.node, &self.plan, &options, self.overlays.clone())
            .map_err(failed)
    }

    fn run(&self, engine: &mut Engine) -> Result<Answer, String> {
        let options = self.options(engine)?;
        let answer = engine
            .run(&self.node, &self.plan, &options, self.overlays.clone())
            .map_err(failed)?;
        if let Err(failure) = &answer.outcome {
            return Err(format!("failed: {}: {}", failure.kind, failure.message));
        }
        Ok(answer)
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let outcome = match &args[..] {
        [dir, list] if list == "list" => listed(dir),
        [dir, name, round, runs] if round == "cold" || round == "warm" => runs
            .parse::<usize>()
            .map_err(|_| USAGE.to_string())
            .and_then(|runs| timed(dir, name, round == "warm", runs)),
        [dir, name, mem] if mem == "mem" => measured(dir, name),
        [dir, name, digest] if digest == "digest" => digested(dir, name),
        [dir, name, bound] if bound == "bound" => bounded(dir, name),
        [dir, session, rounds] if session == "session" => rounds
            .parse::<usize>()
            .map_err(|_| USAGE.to_string())
            .and_then(|rounds| sessions(dir, rounds)),
        _ => Err(USAGE.to_string()),
    };
    match outcome {
        Ok(()) => ExitCode::SUCCESS,
        Err(problem) => {
            eprintln!("{problem}");
            ExitCode::FAILURE
        }
    }
}

fn listed(dir: &str) -> Result<(), String> {
    let queries = Queries::read(dir)?;
    for query in queries.queries {
        println!("{}", query.name);
    }
    Ok(())
}

fn timed(dir: &str, name: &str, warm: bool, runs: usize) -> Result<(), String> {
    let setup = Setup::read(dir, name)?;
    let mut kept = None;
    let mut ms = Vec::with_capacity(runs);
    for _ in 0..runs.max(1) {
        if !warm {
            kept = None;
        }
        let engine = match &mut kept {
            Some(engine) => engine,
            None => {
                let mut engine = setup.engine()?;
                if warm {
                    setup.run(&mut engine)?;
                }
                kept.insert(engine)
            }
        };
        let started = Instant::now();
        let answer = setup.run(engine)?;
        ms.push(started.elapsed().as_secs_f64() * 1000.0);
        drop(std::hint::black_box(answer));
    }
    ms.sort_by(f64::total_cmp);
    let round = if warm { "warm" } else { "cold" };
    println!(
        "{name} {round}: runs {} min {:.1} median {:.1} ms",
        ms.len(),
        ms[0],
        ms[ms.len() / 2]
    );
    Ok(())
}

fn sessions(dir: &str, rounds: usize) -> Result<(), String> {
    let queries = Queries::read(dir)?;
    let first = queries.queries.first().ok_or("no queries")?;
    let setup = Setup::read(dir, &first.name)?;
    let mut engine = setup.engine()?;
    if let Ok(limit) = std::env::var("CACHE_LIMIT_MB") {
        let limit = limit
            .parse::<f64>()
            .map_err(|_| format!("CACHE_LIMIT_MB is no number: {limit}"))?;
        engine.ledger().set_limit(limit * 1024.0 * 1024.0);
    }
    println!("cache limit {} MB", mb(engine.ledger().limit()));
    let kind_of = |name: &str| setup.overlays.kind_of(name).map(str::to_string);
    let mut plans = Vec::new();
    for query in &queries.queries {
        let node = Node::parse(&query.node.to_string()).map_err(failed)?;
        let plan = compile(&setup.spec, &node, &kind_of, LIMITS).map_err(failed)?;
        plans.push((query.name.clone(), node, plan));
    }
    for round in 0..rounds {
        let (mut built, mut found, mut most, mut failed_runs) = (0.0, 0, 0, 0);
        for (_, node, plan) in &plans {
            let mut params = micrograph::Params::default();
            for name in &plan.params {
                let values = setup.params.get(name).cloned().unwrap_or_default();
                params.insert(name.clone(), ParamValue::Many(values));
            }
            let options = RunOptions {
                params,
                ..setup.options(&engine)?
            };
            let answer = engine
                .run(node, plan, &options, setup.overlays.clone())
                .map_err(failed)?;
            failed_runs += usize::from(answer.outcome.is_err());
            built += answer.stats.built;
            found += usize::from(answer.stats.built == 0.0);
            most = most.max(engine.ledger().bytes());
        }
        println!(
            "round {round}: runs {} built nothing {found} failed {failed_runs} built {} MB cache kept {} MB, after a run at most {} MB",
            plans.len(),
            mb(built),
            mb(engine.ledger().bytes() as f64),
            mb(most as f64)
        );
    }
    Ok(())
}

fn digested(dir: &str, name: &str) -> Result<(), String> {
    let setup = Setup::read(dir, name)?;
    let mut engine = setup.engine()?;
    let options = setup.options(&engine)?;
    let mut cursor = engine
        .start(&setup.node, &setup.plan, &options, setup.overlays.clone())
        .map_err(failed)?;
    let mut hasher = DefaultHasher::new();
    let mut listed = 0.0;
    loop {
        let chunk = cursor
            .next(&mut engine, RUN_CHUNK_BYTES, usize::MAX)
            .map_err(failed)?;
        if !chunk.end {
            chunk.json.hash(&mut hasher);
            let meter = &options.meter;
            let mut listings = Vec::new();
            for set in &chunk.handles.sets {
                listings.push(engine.subject_paths(set, meter, usize::MAX));
            }
            for universe in &chunk.handles.universes {
                listings.push(engine.universe_listing(universe, meter, usize::MAX));
            }
            for listing in listings {
                let (listing, steps) = without_stats(&listing.map_err(failed)?)?;
                if listing["ok"] != true {
                    return Err(format!("listing failed: {listing}"));
                }
                listing.to_string().hash(&mut hasher);
                listed += steps;
            }
            continue;
        }
        let (end, steps) = without_stats(&chunk.json)?;
        if end["status"] != "ok" {
            return Err(format!("failed: {end}"));
        }
        end.to_string().hash(&mut hasher);
        println!(
            "{name}: digest {:016x} steps {steps} listing steps {listed}",
            hasher.finish()
        );
        return Ok(());
    }
}

fn without_stats(json: &str) -> Result<(serde_json::Value, f64), String> {
    let mut value: serde_json::Value = serde_json::from_str(json).map_err(|e| e.to_string())?;
    let steps = value["stats"]["steps"]
        .as_f64()
        .ok_or_else(|| format!("no steps in {json}"))?;
    if let Some(value) = value.as_object_mut() {
        value.remove("stats");
    }
    Ok((value, steps))
}

fn row(part: &str, bytes: usize) {
    println!("  {part:<30} {:>10} MB", mb(bytes as f64));
}

fn freed(part: &str, release: impl FnOnce()) -> usize {
    let before = live();
    release();
    let bytes = before.saturating_sub(live());
    row(part, bytes);
    bytes
}

fn measured(dir: &str, name: &str) -> Result<(), String> {
    let before_setup = live();
    let setup = Setup::read(dir, name)?;
    let setup_bytes = live().saturating_sub(before_setup);
    let mut engine = setup.engine()?;
    for round in ["cold", "warm"] {
        let start = peak_from_now();
        let started = Instant::now();
        let answer = setup.run(&mut engine)?;
        let ms = started.elapsed().as_secs_f64() * 1000.0;
        let run_peak = peak().saturating_sub(start);
        let with_answer = live();
        let stats = &answer.stats;
        let (steps, held, built) = (stats.steps, stats.held, stats.built);
        drop(answer);
        let after = live();
        println!(
            "{name} {round}: {ms:.1} ms, steps {steps}, held {} MB, built {} MB | peak {} MB, answer {} MB, kept {} MB",
            mb(held),
            mb(built),
            mb(run_peak as f64),
            mb(with_answer as f64 - after as f64),
            mb(after as f64 - start as f64),
        );
    }
    println!("{name} parts, bytes each frees when dropped:");
    let before_parts = live();
    let mut listed = 0;
    for (part, value) in engine.parts() {
        listed += freed(part, || drop(value));
    }
    let mut total = before_parts.saturating_sub(live());
    row("engine (unlisted)", total.saturating_sub(listed));
    let Setup {
        spec,
        records,
        overlays,
        node,
        plan,
        params,
    } = setup;
    total += freed("query", || drop((node, plan, params)));
    total += freed("overlays", || drop(overlays));
    total += freed("records", || drop(records));
    total += freed("spec", || drop(spec));
    row("total", total);
    row("setup read", setup_bytes);
    Ok(())
}

fn bounded(dir: &str, name: &str) -> Result<(), String> {
    if let Ok(from) = std::env::var("AUDIT_TRACE_MB") {
        let from = from
            .parse::<f64>()
            .map_err(|_| format!("AUDIT_TRACE_MB is no number: {from}"))?;
        TRACE_FROM.store((from * 1048576.0) as usize, Ordering::Relaxed);
    }
    let budget = match std::env::var("AUDIT_BUDGET") {
        Ok(budget) => budget
            .parse::<f64>()
            .map_err(|_| format!("AUDIT_BUDGET is no number: {budget}"))?,
        Err(_) => f64::INFINITY,
    };
    let setup = Setup::read(dir, name)?;
    let unlimited = || Meter {
        budget,
        time_limit_ms: f64::INFINITY,
        memory_limit: f64::INFINITY,
        asked: Instant::now(),
    };
    let mut engine = setup.engine()?;
    let cold = audited(&setup, &mut engine, unlimited())?;
    report(name, "cold", &cold, None);
    let warm = audited(&setup, &mut engine, unlimited())?;
    report(name, "warm", &warm, None);
    let Stats {
        steps, held, ms, ..
    } = warm.answer.stats;
    let cases = [
        ("memory/4 cold", "memory", held / 4.0, true),
        ("memory/4", "memory", held / 4.0, false),
        ("memory/2", "memory", held / 2.0, false),
        ("steps/4", "steps", (steps / 4.0).floor(), false),
        ("time/4", "time", ms / 4.0, false),
    ];
    for (case, limit, value, fresh) in cases {
        let mut meter = unlimited();
        match limit {
            "memory" => meter.memory_limit = value,
            "steps" => meter.budget = value,
            _ => meter.time_limit_ms = value,
        }
        if fresh {
            engine = setup.engine()?;
        }
        let run = audited(&setup, &mut engine, meter)?;
        report(name, case, &run, Some((limit, value)));
    }
    Ok(())
}

struct Audited {
    answer: Answer,
    peak: usize,
    excess: usize,
}

fn audited(setup: &Setup, engine: &mut Engine, meter: Meter) -> Result<Audited, String> {
    EXCESS.store(0, Ordering::Relaxed);
    TRACED.store(0, Ordering::Relaxed);
    let start = peak_from_now();
    let timing = std::env::var_os("AUDIT_GAPS").is_some();
    micrograph::audit::gaps();
    micrograph::audit::TIMING.store(timing, Ordering::Relaxed);
    START.store(start, Ordering::Relaxed);
    let answer = setup.limited(engine, meter);
    START.store(usize::MAX, Ordering::Relaxed);
    micrograph::audit::TIMING.store(false, Ordering::Relaxed);
    if timing {
        for gap in micrograph::audit::gaps() {
            eprintln!(
                "gap {:.1} ms: {} ({}) to {} ({})",
                gap.ms, gap.from, gap.charged, gap.to, gap.charging
            );
        }
    }
    Ok(Audited {
        answer: answer?,
        peak: peak().saturating_sub(start),
        excess: EXCESS.load(Ordering::Relaxed),
    })
}

fn report(name: &str, case: &str, run: &Audited, limit: Option<(&str, f64)>) {
    let stats = &run.answer.stats;
    let outcome = match &run.answer.outcome {
        Ok(_) => "ok",
        Err(failure) => failure.kind,
    };
    let past = match limit {
        Some(("memory", value)) => format!(
            " limit {} MB, held past {} MB",
            mb(value),
            mb(stats.held - value)
        ),
        Some(("steps", value)) => format!(" budget {value}, past {}", stats.steps - value),
        Some((_, value)) => format!(" limit {value:.1} ms, past {:.1} ms", stats.ms - value),
        None => String::new(),
    };
    println!(
        "{name} {case}: {outcome}, {:.1} ms, steps {}, held {} MB, built {} MB, peak {} MB, uncounted {} MB;{past}",
        stats.ms,
        stats.steps,
        mb(stats.held),
        mb(stats.built),
        mb(run.peak as f64),
        mb(run.excess as f64),
    );
}
