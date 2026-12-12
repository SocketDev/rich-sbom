use std::cmp::Ordering;

use crate::overlay::json::{Id, Pool};
use crate::util::js::compare_code_units;
use crate::util::seeded::HashMap;

/// Values' canonical JSON (§6), each written once while writing.
#[derive(Default)]
pub struct Texts {
    texts: HashMap<Id, String>,
}

impl Texts {
    pub fn order(&self, x: &Id, y: &Id) -> Ordering {
        compare_code_units(&self.texts[x], &self.texts[y])
    }

    pub fn sort(&mut self, pool: &Pool, ids: &mut [Id]) {
        self.know(pool, ids.iter().copied());
        let mut keyed: Vec<(&str, Id)> = ids
            .iter()
            .map(|id| (self.texts[id].as_str(), *id))
            .collect();
        keyed.sort_by(|(x, _), (y, _)| compare_code_units(x, y));
        for (slot, (_, id)) in ids.iter_mut().zip(keyed) {
            *slot = id;
        }
    }

    pub fn know(&mut self, pool: &Pool, ids: impl Iterator<Item = Id>) {
        for id in ids {
            self.texts.entry(id).or_insert_with(|| pool.canonical(id));
        }
    }
}
