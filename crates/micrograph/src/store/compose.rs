use std::sync::Arc;

use super::number::{reachable, roots};
use super::{Prefix, Store};
use crate::graph::nodes::copy_rows;
use crate::graph::records::Records;
use crate::graph::unknown::UnknownParts;
use crate::spec::Spec;
use crate::work::{Done, error};

/// The nodes a store's roots reach, as rows another store of its spec adds:
/// each target `!at` for the row at `at`.
pub struct Reached {
    spec: Arc<Spec>,
    rows: Records,
    /// Each row's node in the store it was read from.
    pub nodes: Vec<i32>,
    /// What of the document the store loaded it leaves out (E8).
    pub dropped: UnknownParts,
}

impl Prefix {
    /// What its roots reach. Refuses where the store holds node blocks or
    /// members its spec does not know (E8), unless `drop_unknown`: then
    /// without them, giving what it dropped.
    pub fn reached(&self, drop_unknown: bool) -> Done<Reached> {
        let spec = self.shared_spec().clone();
        if !drop_unknown && let Some(fail) = self.unknown.refusal(&spec.rules.unknown) {
            return Err(fail);
        }
        let from = self.records();
        let (nodes, local) = reachable(&spec, from, &roots(&spec, from, self.size));
        let rows = copy_rows(
            &spec,
            from,
            &nodes,
            |rows, text| rows.intern(text),
            |target| !local[target as usize],
        )?;
        Ok(Reached {
            spec,
            rows,
            nodes,
            dropped: self.unknown.clone(),
        })
    }
}

impl Store {
    /// What the roots among the first `size` nodes reach.
    pub fn reached(&self, size: usize, drop_unknown: bool) -> Done<Reached> {
        self.prefix(size)?.reached(drop_unknown)
    }

    /// Adds what another store reached, giving each of its rows' nodes here.
    pub fn add_store(&mut self, reached: &Reached) -> Done<Vec<i32>> {
        if !Arc::ptr_eq(&reached.spec, self.shared_spec()) {
            return error(format!(
                "A store of {} adds to no store of {}",
                reached.spec.name,
                self.spec().name
            ));
        }
        self.add_rows(&reached.rows, |target| target)
    }
}
