use rustc_hash::{FxHashMap as HashMap, FxHashSet};
use std::sync::Arc;

use crate::cache::{Cache, Lookup};
use crate::graph::records::Records;
use crate::spec::{Spec, Walk};
use crate::util::bytes::table_bytes_for;
use crate::work::{Done, Work, error};

/// A document's nodes by position, as `graphSubjectGraph` reads them.
pub struct Graph {
    pub records: Arc<Records>,
    blocks: Vec<Vec<i32>>,
    rewrites: Cache<String, Cache<i32, Arc<HashMap<i32, i32>>>>,
}

impl Graph {
    pub fn new(spec: &Spec, records: Arc<Records>) -> Graph {
        let mut counts = vec![0; spec.kinds.len()];
        for at in 0..records.size as i32 {
            if let Some(count) = usize::try_from(records.kind_of(at))
                .ok()
                .and_then(|kind| counts.get_mut(kind))
            {
                *count += 1;
            }
        }
        let mut blocks: Vec<Vec<i32>> = counts.into_iter().map(Vec::with_capacity).collect();
        for at in 0..records.size as i32 {
            if let Some(block) = usize::try_from(records.kind_of(at))
                .ok()
                .and_then(|kind| blocks.get_mut(kind))
            {
                block.push(at);
            }
        }
        Graph {
            records,
            blocks,
            rewrites: Cache::default(),
        }
    }

    pub fn evict(&mut self, victims: &FxHashSet<u64>) {
        self.rewrites
            .evict_nested(victims, |memo| memo.evict(victims));
    }

    pub fn forget_rewrites(&mut self) {
        self.rewrites.clear();
    }

    pub fn size(&self) -> usize {
        self.records.size
    }

    pub fn block(&self, kind: i32) -> &[i32] {
        usize::try_from(kind)
            .ok()
            .and_then(|kind| self.blocks.get(kind))
            .map_or(&[], Vec::as_slice)
    }

    pub fn kind_of(&self, position: i32) -> i32 {
        self.records.kind_of(position)
    }

    pub fn targets(&self, position: i32, slot: usize) -> Done<&[i32]> {
        targets(&self.records, position, slot)
    }

    /// What a walk source rewrites, each pair's `from` to its `to`, the last
    /// pair for a `from` winning.
    pub fn rewrites(
        &mut self,
        position: i32,
        walk: &Walk,
        work: &mut Work,
    ) -> Done<Arc<HashMap<i32, i32>>> {
        let memo = self.rewrites.within(work, walk.name.as_str())?;
        let frame = match memo.find(work, &position)? {
            Lookup::Hit(found) => return Ok(found.clone()),
            Lookup::Build(frame) => frame,
        };
        let mut found = HashMap::default();
        if let Some(rewrite) = walk.rewrite {
            let pairs = targets(&self.records, position, rewrite.slot)?;
            work.steps(pairs.len())?;
            let building = work.take(table_bytes_for::<(i32, i32)>(pairs.len()))?;
            found.reserve(pairs.len());
            for &pair in pairs {
                let first = |slot| -> Done<i32> {
                    let listed = targets(&self.records, pair, slot)?;
                    Ok(listed.first().copied().unwrap_or(-1))
                };
                found.insert(first(rewrite.from)?, first(rewrite.to)?);
            }
            drop(building);
        }
        let found = Arc::new(found);
        memo.keep_arc(work, frame, position, found.clone())?;
        Ok(found)
    }
}

fn targets(records: &Records, position: i32, slot: usize) -> Done<&[i32]> {
    if !records.has(position) {
        return error(format!("The document has no node at {position}"));
    }
    Ok(records.list(position, slot))
}
