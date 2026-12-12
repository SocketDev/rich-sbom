use std::sync::Arc;

use rustc_hash::{FxHashMap as FxMap, FxHashSet as FxSet};
use serde_json::Value as Json;

use crate::query::model::Model;
use crate::query::overlays::{OverlayValues, Overlays};
use crate::query::relation::{Explained, Route};
use crate::query::subjects::{Space, charge_sort};
use crate::spec::{Level, Spec, Walk};
use crate::util::bytes::HeapBytes;
use crate::work::{Counted, Done, Fail, Groups, Held, Rule, Work, error, query_error};

/// A package's states on a path to it, and the overlay values their subjects hold.
pub struct Explanation {
    pub package: i32,
    pub states: Vec<(i32, i32)>,
    pub edges: Vec<(usize, usize)>,
    pub attributions: Vec<Attribution>,
}

pub struct Attribution {
    pub state: usize,
    pub overlay: String,
    pub subject: Vec<i32>,
    pub value: Json,
}

impl HeapBytes for Explanation {
    fn heap_bytes(&self) -> usize {
        let Explanation {
            package: _,
            states,
            edges,
            attributions,
        } = self;
        states.heap_bytes() + edges.heap_bytes() + attributions.heap_bytes()
    }
}

impl HeapBytes for Attribution {
    fn heap_bytes(&self) -> usize {
        self.overlay.heap_bytes() + self.subject.heap_bytes() + self.value.heap_bytes()
    }
}

struct Attributed {
    name: String,
    kind: String,
    levels: Vec<i32>,
    grouped: bool,
    // Values by their path's last position, and by the position at the first level of the
    // walk's `from` kind, or -1 without one.
    anchors: Groups<(i32, i32), usize>,
    values: Arc<OverlayValues>,
}

pub struct Attributing {
    overlays: Vec<Attributed>,
}

/// An explanation whose attributions wait for their subjects' order.
pub struct Unranked {
    explanation: Explanation,
    found: Vec<Candidate>,
}

struct Candidate {
    state: usize,
    overlay: usize,
    at: usize,
    value: Json,
}

impl HeapBytes for Unranked {
    fn heap_bytes(&self) -> usize {
        self.explanation.heap_bytes() + self.found.heap_bytes()
    }
}

impl HeapBytes for Candidate {
    fn heap_bytes(&self) -> usize {
        self.value.heap_bytes()
    }
}

impl Attributing {
    pub fn new(
        spec: &Spec,
        walk: &Walk,
        overlays: &Overlays,
        names: &[String],
        work: &mut Work,
    ) -> Done<Attributing> {
        if !names.is_empty() && !overlays.present {
            return query_error(Rule::Overlay, "The engine has no overlays".to_string());
        }
        let mut attributed = Vec::with_capacity(names.len());
        for name in names {
            let Some(kind) = overlays.kind_of(name) else {
                return query_error(Rule::Overlay, format!("No overlay {name} names subjects"));
            };
            let Some(subject) = spec.subject(kind) else {
                return error(format!("The spec has no subject kind {kind}"));
            };
            let Some(values) = overlays.values.get(name).cloned() else {
                continue;
            };
            let levels: Vec<i32> = subject.levels.iter().map(Level::kind).collect();
            let group = levels.iter().position(|&level| level == walk.from);
            work.steps(values.texts.len())?;
            let mut anchors = Groups::new(work);
            for at in 0..values.texts.len() {
                let path = values.path(at);
                if path.len() == levels.len() {
                    work.steps(path.len())?;
                    let last = path[path.len() - 1];
                    let side = group.map_or(-1, |level| path[level]);
                    anchors.push((last, side), at)?;
                }
            }
            attributed.push(Attributed {
                name: name.clone(),
                kind: kind.to_string(),
                levels,
                grouped: group.is_some(),
                anchors,
                values,
            });
        }
        Ok(Attributing {
            overlays: attributed,
        })
    }

    pub fn explain(
        &self,
        model: &Model,
        walk: &Walk,
        package: i32,
        explained: Explained,
        space: &mut Space,
        work: &mut Work,
    ) -> Done<Unranked> {
        let Explained {
            states,
            edges,
            routes,
        } = explained;
        work.steps(states.len() + edges.len())?;
        let mut found = Held::new(work);
        let (mut malformed, mut failing) = (Vec::new(), work.ticket());
        if !self.overlays.is_empty() {
            let admitted = admitted(model, &routes, work)?;
            let mut roots = Counted::new(FxSet::default(), work)?;
            for group in states.chunk_by(|a, b| a.0 == b.0) {
                let group = group[0].0;
                let of = model.roots.of(group);
                work.steps(of.len())?;
                roots.room(of.len())?;
                roots.update(work, |roots, _| {
                    roots.extend(of.iter().map(|&root| (group, root)));
                    Ok(())
                })?;
            }
            for (state, &(group, node)) in states.iter().enumerate() {
                let members = admitted.get(&group).map_or(&[][..], Vec::as_slice);
                let root = roots.contains(&(group, node));
                for (index, overlay) in self.overlays.iter().enumerate() {
                    work.one()?;
                    let last = overlay.levels.last().copied();
                    let anchors: &[i32] = if last == Some(walk.node) {
                        std::slice::from_ref(&node)
                    } else if !root {
                        &[]
                    } else if last == Some(walk.from) {
                        std::slice::from_ref(&group)
                    } else {
                        members
                    };
                    work.steps(anchors.len())?;
                    let side = if overlay.grouped { group } else { -1 };
                    for &anchor in anchors {
                        for &at in overlay.anchors.get(&(anchor, side)).into_iter().flatten() {
                            let path = overlay.values.path(at);
                            work.steps(path.len())?;
                            if !agrees(path, &overlay.levels, walk, group, members) {
                                continue;
                            }
                            let text = &overlay.values.texts[at];
                            work.steps(1 + text.len() / 8)?;
                            match serde_json::from_str(text) {
                                Ok(value) => {
                                    let candidate = Candidate {
                                        state,
                                        overlay: index,
                                        at,
                                        value,
                                    };
                                    found.push(candidate)?;
                                }
                                Err(problem) => {
                                    failing.room(&mut malformed, 1)?;
                                    malformed.push((state, index, at, problem));
                                }
                            }
                        }
                    }
                }
            }
        }
        if !malformed.is_empty()
            && let Some(fail) = self.first_malformed(space, malformed, work)?
        {
            return Err(fail);
        }
        Ok(Unranked {
            explanation: Explanation {
                package,
                states,
                edges,
                attributions: Vec::new(),
            },
            found: found.into_vec(),
        })
    }

    // The malformed value on a subject that comes first in attribution order.
    fn first_malformed(
        &self,
        space: &mut Space,
        malformed: Vec<(usize, usize, usize, serde_json::Error)>,
        work: &mut Work,
    ) -> Done<Option<Fail>> {
        let mut places = Vec::with_capacity(self.overlays.len());
        for (index, overlay) in self.overlays.iter().enumerate() {
            let mut asked: Vec<usize> = malformed
                .iter()
                .filter(|&&(_, of, _, _)| of == index)
                .map(|&(_, _, at, _)| at)
                .collect();
            asked.sort_unstable();
            asked.dedup();
            let paths: Vec<&[i32]> = asked.iter().map(|&at| overlay.values.path(at)).collect();
            let ordered = space.subject_order(&overlay.kind, &paths, work)?;
            let place: FxMap<usize, u32> = ordered
                .iter()
                .enumerate()
                .map(|(rank, &at)| (asked[at as usize], rank as u32))
                .collect();
            places.push(place);
        }
        let first = malformed
            .into_iter()
            .filter_map(|(state, index, at, problem)| {
                let rank = *places[index].get(&at)?;
                Some(((state, index, rank, at), problem))
            })
            .min_by_key(|&(key, _)| key);
        Ok(first.map(|((_, index, _, _), problem)| {
            Fail::Error(format!(
                "Overlay {} holds no JSON: {problem}",
                self.overlays[index].name
            ))
        }))
    }

    /// The explanations with their attributions: by state, then overlay, then
    /// subject in RS §8 order, ties by value; values on no subject are left out.
    pub fn attribute(
        &self,
        space: &mut Space,
        unranked: Held<Unranked>,
        work: &mut Work,
    ) -> Done<Held<Explanation>> {
        let mut asked = vec![Vec::new(); self.overlays.len()];
        let mut asking = work.ticket();
        for each in unranked.iter() {
            work.steps(each.found.len())?;
            for found in &each.found {
                let asked = &mut asked[found.overlay];
                asking.room(asked, 1)?;
                asked.push(found.at);
            }
        }
        let mut places = Vec::with_capacity(self.overlays.len());
        let (mut placing, mut placed) = (work.ticket(), 0);
        for (overlay, mut asked) in self.overlays.iter().zip(asked) {
            if asked.is_empty() {
                places.push(Vec::new());
                continue;
            }
            charge_sort(asked.len(), work)?;
            asked.sort_unstable();
            asked.dedup();
            let _paths = work.take(asked.len() * size_of::<&[i32]>())?;
            let paths: Vec<&[i32]> = asked.iter().map(|&at| overlay.values.path(at)).collect();
            let ordered = space.subject_order(&overlay.kind, &paths, work)?;
            placed += overlay.values.texts.len() * size_of::<u32>();
            placing.resize(placed)?;
            let mut place = vec![u32::MAX; overlay.values.texts.len()];
            for (rank, &at) in ordered.iter().enumerate() {
                work.tick()?;
                place[asked[at as usize]] = rank as u32;
            }
            places.push(place);
        }
        drop(asking);
        let (unranked, mut pending) = unranked.into_parts();
        let mut explanations = Held::with_capacity(unranked.len(), work)?;
        for each in unranked {
            let unplaced = each.heap_bytes();
            let Unranked {
                mut explanation,
                found,
            } = each;
            work.steps(found.len())?;
            let _ranking = work.take(found.len() * size_of::<(u32, Candidate)>())?;
            let mut ranked = Vec::with_capacity(found.len());
            ranked.extend(
                found
                    .into_iter()
                    .map(|found| (places[found.overlay][found.at], found))
                    .filter(|&(place, _)| place != u32::MAX),
            );
            charge_sort(ranked.len(), work)?;
            ranked.sort_unstable_by_key(|(place, found)| {
                (found.state, found.overlay, *place, found.at)
            });
            let mut attributions = Held::new(work);
            for (_, found) in ranked {
                work.tick()?;
                let overlay = &self.overlays[found.overlay];
                let subject = overlay.values.path(found.at);
                let bytes = overlay.name.len() + size_of_val(subject) + found.value.heap_bytes();
                attributions.push_with(bytes, || Attribution {
                    state: found.state,
                    overlay: overlay.name.clone(),
                    subject: subject.to_vec(),
                    value: found.value,
                })?;
            }
            explanation.attributions = attributions.into_vec();
            pending.shrink(pending.bytes().saturating_sub(unplaced));
            explanations.push(explanation)?;
        }
        Ok(explanations)
    }
}

// Per source, ascending, the members whose routes enter it: a member source, the member
// a crossing names, and for a query source every member whose `enter` lists it.
fn admitted(model: &Model, routes: &[(i32, Route)], work: &mut Work) -> Done<Groups<i32, i32>> {
    let mut admitted = Groups::new(work);
    let Some(owners) = &model.owners else {
        return Ok(admitted);
    };
    for &(group, route) in routes {
        work.one()?;
        match route {
            Route::Source(source) if source == group => {
                let owners = owners.of(group);
                work.steps(owners.len())?;
                admitted.extend(group, owners.iter().copied())?;
            }
            Route::Source(member) => admitted.push(group, member)?,
            Route::Crossing(node) => admitted.push(group, model.subject_of[node as usize])?,
        }
    }
    for members in admitted.values() {
        charge_sort(members.len(), work)?;
    }
    admitted.sort_dedup();
    Ok(admitted)
}

fn agrees(path: &[i32], levels: &[i32], walk: &Walk, group: i32, members: &[i32]) -> bool {
    let into = walk.cross.map(|crossing| crossing.into);
    path.len() == levels.len()
        && path.iter().zip(levels).all(|(&at, &level)| {
            (level != walk.from || at == group)
                && (Some(level) != into || members.binary_search(&at).is_ok())
        })
}
