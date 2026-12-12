use crate::overlay::error::{Read, Refusal};
use crate::overlay::json::Id;
use crate::overlay::load::{Loaded, LoadedOverlay};
use crate::overlay::registry::Declaration;
use crate::overlay::trees::Trees;
use crate::overlay::write::texts::Texts;
use crate::overlay::write::{Lay, Layout, WrittenOverlays, write_overlays};

/// An overlay's values by subject, asked in walk order.
pub trait Subjects {
    fn value(&mut self, path: &[i32]) -> Option<Id>;
}

// Where a walk is among one overlay's records, which are in walk order.
struct Cursor<'a> {
    overlay: &'a LoadedOverlay,
    record: Option<usize>,
    offset: f64,
}

impl Subjects for Cursor<'_> {
    fn value(&mut self, path: &[i32]) -> Option<Id> {
        let records = &self.overlay.records;
        let within = |at: usize| {
            records
                .get(at)
                .is_some_and(|record| path.starts_with(&record.scope))
        };
        match self.record {
            Some(at) if within(at) => {}
            _ => {
                let next = self.record.map_or(0, |at| at + 1);
                if !within(next) {
                    return None;
                }
                self.record = Some(next);
                self.offset = 0.0;
            }
        }
        let reading = &records[self.record?].reading;
        let position = self.offset;
        self.offset += 1.0;
        reading.index_at(position).map(|k| reading.listed[k])
    }
}

/// Overlays by their subject kind, each by its key.
pub type ByKind<S> = Vec<(String, Vec<(String, S)>)>;

pub fn add_by_kind<S>(kinds: &mut ByKind<S>, kind: &str, key: &str, subjects: S) {
    let overlay = (key.to_string(), subjects);
    match kinds.iter_mut().find(|(known, _)| known == kind) {
        Some((_, overlays)) => overlays.push(overlay),
        None => kinds.push((kind.to_string(), vec![overlay])),
    }
}

/// Each overlay laid out for writing, a scoped record for each parent scope
/// of its kind with a value, its subjects in walk order, each given to `lay`
/// as the walk leaves its scope.
pub fn layouts_of<S: Subjects>(trees: &mut Trees, kinds: ByKind<S>, lay: &mut Lay) -> Read<()> {
    let records = trees.graph.records.clone();
    let starts: Vec<i32> = (0..trees.spec().kinds.len() as i32)
        .map(|kind| trees.graph.block(kind).first().copied().unwrap_or(0))
        .collect();
    let scope_of = |parent: &[i32]| -> Vec<u64> {
        parent
            .iter()
            .map(|&position| (position - starts[records.kind_of(position) as usize]) as u64)
            .collect()
    };
    let mut flush = |layout: &mut Layout, scope: Vec<u64>| -> Read<()> {
        let full = std::mem::take(&mut layout.subjects);
        let scope = std::mem::replace(&mut layout.scope, scope);
        if full.iter().any(Option::is_some) {
            lay(Layout {
                key: layout.key.clone(),
                scope,
                subjects: full,
            })?;
        }
        Ok(())
    };
    for (kind, overlays) in kinds {
        let mut overlays: Vec<(S, Layout)> = overlays
            .into_iter()
            .map(|(key, subjects)| {
                let layout = Layout {
                    key,
                    scope: Vec::new(),
                    subjects: Vec::new(),
                };
                (subjects, layout)
            })
            .collect();
        let mut last: Option<Vec<i32>> = None;
        trees.for_each(&kind, &mut |path| {
            let parent = &path[..path.len() - 1];
            if last.as_deref() != Some(parent) {
                last = Some(parent.to_vec());
                let scope = scope_of(parent);
                for (_, layout) in overlays.iter_mut() {
                    flush(layout, scope.clone())?;
                }
            }
            for (subjects, layout) in overlays.iter_mut() {
                layout.subjects.push(subjects.value(path));
            }
            Ok(())
        })?;
        for (_, layout) in overlays.iter_mut() {
            flush(layout, Vec::new())?;
        }
    }
    Ok(())
}

/// A loaded document's overlays written again, their values collected
/// before the walk lays out their records.
pub fn write_loaded(loaded: &mut Loaded) -> Read<WrittenOverlays> {
    let Loaded {
        owners,
        overlays,
        trees,
        values: pool,
        unknown,
        ..
    } = loaded;
    if let Some(refused) = unknown.refusal(&trees.spec().rules.unknown) {
        return Err(Refusal::Fail(refused));
    }
    let mut kinds = ByKind::new();
    let mut held = Vec::new();
    for owner in owners.all() {
        if !matches!(owner.spec, Declaration::Overlay { written: true, .. }) {
            continue;
        }
        let Some(overlay) = overlays
            .iter()
            .find(|overlay| overlay.key == owner.key && overlay.valued > 0)
        else {
            continue;
        };
        let values = overlay
            .records
            .iter()
            .flat_map(|record| {
                record
                    .reading
                    .used
                    .iter()
                    .map(|&k| record.reading.listed[k])
            })
            .collect();
        held.push((owner.key.clone(), values));
        let cursor = Cursor {
            overlay,
            record: None,
            offset: 0.0,
        };
        add_by_kind(&mut kinds, &overlay.kind, &owner.key, cursor);
    }
    let spec = trees.spec().clone();
    write_overlays(&spec, owners, pool, &held, Texts::default(), |lay| {
        layouts_of(trees, kinds, lay)
    })
}
