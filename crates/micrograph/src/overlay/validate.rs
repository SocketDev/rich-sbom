use std::sync::Arc;

use crate::util::seeded::{HashMap, HashSet};

use crate::graph::document::Problem;
use crate::graph::layout::Layout;
use crate::graph::problems::{Validation, core_graph};
use crate::graph::records::Records;
use crate::graph::unknown::UnknownParts;
use crate::lockfile::extension_breaks;
use crate::lockfile::form::{Declared, bind_extensions};
use crate::overlay::chunks::RecordReader;
use crate::overlay::error::{OverlayError, Read, Refusal};
use crate::overlay::items::ItemReader;
use crate::overlay::json::Id;
use crate::overlay::load::{
    Document, ReadScope, Registered, ValueCheck, item_budget, prepare_items, read_document,
    read_record, registered, scope_count_error, scope_positions, scopes_of,
};
use crate::overlay::owners::Owners;
use crate::overlay::records::Kept;
use crate::overlay::registry::{Declaration, Registry};
use crate::overlay::subject_graph::Graph;
use crate::overlay::trees::{TreeMeter, Trees};
use crate::spec::Spec;
use crate::util::i_json::text_refused;

/// What validating an overlay's values found: the breaks of its values in
/// walk order, and its subjects' paths, flat, where they are kept.
struct Walked {
    problems: Vec<Problem>,
    paths: Option<Vec<i32>>,
}

struct Scope {
    read: ReadScope,
    count: f64,
    reached: bool,
}

struct Walk<'a> {
    scopes: Vec<Scope>,
    by_positions: HashMap<Vec<i32>, usize>,
    deepest: usize,
    check: ValueCheck<'a>,
    refused: HashSet<Id>,
    found: Walked,
}

fn overlay_problem(owners: &Owners, error: &OverlayError) -> Problem {
    Problem::of(error.rule, owners.written_error(error).message())
}

/// The overlay rules' breaks, and the subjects' paths of each overlay named
/// in `kept` whose values were read; none where the records cannot be read.
pub struct OverlayProblems {
    pub problems: Vec<Problem>,
    pub paths: Option<HashMap<String, Vec<i32>>>,
    /// The declarations and undeclared records skipped (E3).
    pub unknown: UnknownParts,
}

/// The overlay rules (O1 to O4, and W8 of declarations and chunks) on a
/// document whose core breaks none; a host limit on reading stops it.
#[allow(clippy::too_many_arguments)]
pub fn overlay_problems(
    spec: Arc<Spec>,
    text: &str,
    layout: &Layout,
    records: Arc<Records>,
    registry: &Registry,
    built_ins: impl Into<Arc<Registry>>,
    budget: Option<f64>,
    tree_budget: f64,
    kept: &[&str],
) -> Read<OverlayProblems> {
    let Document {
        owners,
        mut pool,
        records: overlay,
    } = match read_document(&spec, text, registry, built_ins, Kept::Whole)? {
        Ok(document) => document,
        Err(error) => {
            return Ok(OverlayProblems {
                problems: vec![Problem::of(error.rule, error.message())],
                paths: None,
                unknown: UnknownParts::default(),
            });
        }
    };
    let unknown = overlay.unknown.clone();
    let mut problems = Vec::new();
    let declarations = &spec.declarations.name;
    let mut declaration_at: HashMap<&str, usize> = HashMap::default();
    for (at, declared) in &overlay.declarations {
        if let Some(first) = declaration_at.insert(&declared.exact, *at) {
            problems.push(Problem::in_block(
                "W8",
                declarations,
                *at,
                format!("a declaration equal to declaration {first}"),
            ));
        }
    }
    let budget = match budget {
        Some(budget) => budget,
        None => item_budget(text)?,
    };
    let chunks = &spec.chunks.name;
    let mut chunk_at: HashMap<(&str, Id), usize> = HashMap::default();
    let mut ordered: Vec<_> = overlay.chunks.iter().collect();
    ordered.sort_by_key(|(at, _)| **at);
    for (&at, record) in ordered {
        let Some(value) = record.value else {
            problems.push(Problem::in_block(
                "O3",
                chunks,
                at,
                format!(
                    "overlay {} has a chunk with no JSON value",
                    owners.written(&record.name)
                ),
            ));
            continue;
        };
        if let Some(first) = chunk_at.insert((&record.name, value), at) {
            problems.push(Problem::in_block(
                "W8",
                chunks,
                at,
                format!("a chunk equal to {chunks} {first}"),
            ));
        }
        if !(record.name.ends_with("/chunk") || record.name.ends_with("/chunks")) {
            problems.push(Problem::in_block(
                "O1",
                chunks,
                at,
                format!(
                    "overlay {} has a chunk that is no chunk of a list",
                    owners.written(&record.name)
                ),
            ));
        }
    }
    // An overlay with no records has no subjects with values.
    let mut paths: HashMap<String, Vec<i32>> = kept
        .iter()
        .filter(|&&name| !overlay.scoped.iter().any(|(scoped, _)| scoped == name))
        .map(|&name| (name.to_string(), Vec::new()))
        .collect();
    let mut reader = RecordReader::new(&mut pool, &overlay.chunks, budget);
    let mut items = ItemReader::default();
    match prepare_items(&owners, &overlay.scoped, &mut reader, &mut items) {
        Ok(()) => {}
        Err(Refusal::Overlay(error)) => {
            problems.push(overlay_problem(&owners, &error));
            return Ok(OverlayProblems {
                problems,
                paths: Some(paths),
                unknown,
            });
        }
        Err(other) => return Err(other),
    }
    let overlays = registered(&owners, &overlay.scoped);
    let graph = Graph::new(&spec, records);
    let mut trees = Trees::new(spec.clone(), graph, TreeMeter::new(tree_budget));
    let report = |error: &OverlayError, path: &[i32]| {
        let at: Vec<String> = path
            .iter()
            .map(|&position| layout.place(&spec, position as usize).1.to_string())
            .collect();
        Problem::of(
            error.rule,
            format!(
                "{}, at [{}]",
                owners.written_error(error).message(),
                at.join(",")
            ),
        )
    };
    let walked = overlay_values(
        &spec,
        &mut trees,
        &overlays,
        &mut reader,
        &mut items,
        &report,
        kept,
    )?;
    let mut every_value_read = true;
    for (overlay, walked) in overlays.iter().zip(walked) {
        match walked {
            Ok(walked) => {
                problems.extend(walked.problems);
                if let Some(found) = walked.paths {
                    paths.insert(overlay.name.to_string(), found);
                }
            }
            Err(error) => {
                problems.push(overlay_problem(&owners, &error));
                every_value_read = false;
            }
        }
    }
    match items.finish(&mut reader, every_value_read) {
        Ok(()) => {}
        Err(Refusal::Overlay(error)) => problems.push(overlay_problem(&owners, &error)),
        Err(other) => return Err(other),
    }
    Ok(OverlayProblems {
        problems,
        paths: Some(paths),
        unknown,
    })
}

/// One walk per subject kind serves every overlay, checking each value as
/// it is reached and `report`ing its breaks; one whose records do not fit
/// the walk gives its error in place of its breaks.
fn overlay_values<'a>(
    spec: &Spec,
    trees: &mut Trees,
    overlays: &'a [Registered<'a>],
    reader: &mut RecordReader<'_>,
    items: &mut ItemReader,
    report: &dyn Fn(&OverlayError, &[i32]) -> Problem,
    kept: &[&str],
) -> Read<Vec<Result<Walked, OverlayError>>> {
    let mut walks: Vec<Result<Walk<'a>, OverlayError>> = Vec::with_capacity(overlays.len());
    let mut by_subject: Vec<(String, Vec<usize>)> = Vec::new();
    for (at, overlay) in overlays.iter().enumerate() {
        let (name, subject) = (overlay.name, &overlay.subject);
        let type_ = overlay.subject_type();
        let depth = trees.depth(subject)?;
        let read = scopes_of(
            name,
            depth,
            overlay.records,
            reader,
            &mut |reader, record| read_record(reader, items, name, &type_, record),
            &|scope| scope_positions(spec, &trees.graph, subject, scope),
        );
        let scopes = match read {
            Ok(scopes) => scopes,
            Err(Refusal::Overlay(error)) => {
                walks.push(Err(error));
                continue;
            }
            Err(other) => return Err(other),
        };
        let mut by_positions = HashMap::default();
        let mut deepest = 0;
        let scopes: Vec<Scope> = scopes
            .into_iter()
            .enumerate()
            .map(|(index, read)| {
                deepest = deepest.max(read.scope.len());
                by_positions.insert(read.scope.clone(), index);
                Scope {
                    read,
                    count: 0.0,
                    reached: false,
                }
            })
            .collect();
        walks.push(Ok(Walk {
            scopes,
            by_positions,
            deepest,
            check: ValueCheck::new(overlay),
            refused: HashSet::default(),
            found: Walked {
                problems: Vec::new(),
                paths: kept.contains(&name).then(Vec::new),
            },
        }));
        match by_subject.iter_mut().find(|(known, _)| known == subject) {
            Some((_, of)) => of.push(at),
            None => by_subject.push((subject.clone(), vec![at])),
        }
    }
    let pool = reader.pool_ref();
    for (subject, of_subject) in &by_subject {
        let subjects = trees.count(subject, &[])?.unwrap_or(0.0);
        trees.meter.charge(subjects)?;
        trees.for_each(subject, &mut |path| {
            for &at in of_subject {
                let Ok(walk) = &mut walks[at] else { continue };
                let depth = walk.deepest.min(path.len());
                for length in 0..=depth {
                    let Some(&index) = walk.by_positions.get(&path[..length]) else {
                        continue;
                    };
                    let scope = &mut walk.scopes[index];
                    scope.reached = true;
                    let position = scope.count;
                    scope.count += 1.0;
                    let Some(k) = scope.read.reading.index_at(position) else {
                        break;
                    };
                    if let Some(paths) = &mut walk.found.paths {
                        paths.extend_from_slice(path);
                    }
                    let value = scope.read.reading.listed[k];
                    if let Err(error) = walk.check.check(pool, value)
                        && walk.refused.insert(value)
                    {
                        walk.found.problems.push(report(&error, path));
                    }
                    break;
                }
            }
            Ok(())
        })?;
    }
    Ok(walks
        .into_iter()
        .zip(overlays)
        .map(|(walk, overlay)| {
            let walk = walk?;
            for Scope {
                read,
                count,
                reached,
            } in &walk.scopes
            {
                let count = if *reached { *count } else { 0.0 };
                if let Some(error) =
                    scope_count_error(overlay.name, &read.written, Some(count), read.subjects)
                {
                    return Err(error);
                }
            }
            Ok(walk.found)
        })
        .collect())
}

/// The host's choices in validating.
#[derive(Clone, Copy, Debug)]
pub struct ValidateOptions {
    /// Checks W13, whose cost is the size of every group's tree, which an
    /// untrusted document can make far larger than itself.
    pub lockfile_form: bool,
    pub item_budget: Option<f64>,
    /// Bounds the subject trees listed and the subjects the overlay walk
    /// visits, each charged once.
    pub tree_budget: f64,
}

/// The core rules, then, where they find no break, the overlay rules and
/// the spec's extensions, which read the paths of the registry's overlays
/// they name.
pub fn validate(
    spec: &Arc<Spec>,
    json: &[u8],
    registry: &Registry,
    built_ins: impl Into<Arc<Registry>>,
    options: ValidateOptions,
) -> Read<Validation> {
    let core = core_graph(spec, json)?;
    let mut found = Validation {
        unknown: core.unknown,
        ..Validation::default()
    };
    let Some((layout, records)) = core.graph else {
        found.problems = core.problems;
        return Ok(found);
    };
    let extensions = if options.lockfile_form {
        bind_extensions(spec)?
    } else {
        Vec::new()
    };
    // The core rules read the text as I-JSON already.
    let text = std::str::from_utf8(json).map_err(text_refused)?;
    let records = Arc::new(records);
    let declared: Vec<(&str, &str)> = extensions
        .iter()
        .filter_map(|extension| {
            let name = extension.declarations();
            match registry.get(name) {
                Some(Declaration::Overlay { subject, .. }) => Some((name, subject.as_str())),
                _ => None,
            }
        })
        .collect();
    let kept: Vec<&str> = declared.iter().map(|(name, _)| *name).collect();
    let OverlayProblems {
        problems,
        paths,
        unknown,
    } = overlay_problems(
        spec.clone(),
        text,
        &layout,
        records.clone(),
        registry,
        built_ins,
        options.item_budget,
        options.tree_budget,
        &kept,
    )?;
    found.problems = problems;
    found.unknown.extend(&unknown);
    let Some(paths) = paths else {
        return Ok(found);
    };
    let of = |name: &str| {
        let (_, subject) = declared.iter().find(|(known, _)| *known == name)?;
        Declared::of(spec, subject, paths.get(name)?)
    };
    let breaks = extension_breaks(spec, &extensions, &layout, &records, of)?;
    found.problems.extend(breaks.problems);
    found.unchecked = breaks.unchecked;
    Ok(found)
}
