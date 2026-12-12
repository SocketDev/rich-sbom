use std::sync::{Mutex, PoisonError};

use crate::cache::{Cache, Lookup};
use crate::graph::records::Records;
use crate::query::hits::{Components, Lists, Replace};
use crate::spec::{Spec, Walk, WalkFlag};
use crate::util::bytes::{HeapBytes, arc_bytes, table_bytes_for};
use crate::util::hybrid::{Chunk, Chunks, HybridSet};
use crate::util::interner::Symbol;
use crate::util::lists::try_for_each_strongly_connected;
use crate::work::{Done, Groups, Paced, Ticket, Work, error};
use rustc_hash::{FxHashMap as FxMap, FxHashSet as FxSet};

pub const MANY: i32 = -1;
pub const NONE: i32 = -2;

/// Bytes of `count` lists of `total` targets in all.
fn lists_bytes(count: usize, total: usize) -> usize {
    (count + 1 + total) * size_of::<i32>()
}

// Counted before it is made, and paced a node at a time.
fn lists_of<'a>(
    size: usize,
    of: impl Fn(usize) -> Option<&'a [i32]>,
    held: &mut Ticket,
    work: &mut Work,
) -> Done<Lists> {
    let mut total = 0;
    for at in 0..size {
        work.tick()?;
        total += of(at).map_or(0, <[i32]>::len);
    }
    held.add(lists_bytes(size, total))?;
    let mut start = Vec::with_capacity(size + 1);
    let mut targets = Vec::with_capacity(total);
    start.push(0);
    for at in 0..size {
        work.tick()?;
        if let Some(list) = of(at) {
            targets.extend_from_slice(list);
        }
        start.push(targets.len() as i32);
    }
    Ok(Lists { start, targets })
}

fn no_lists() -> Lists {
    Lists {
        start: vec![0],
        targets: Vec::new(),
    }
}

/// The lists into each node, counted by `held` from before they are made.
pub fn reverse_of(size: usize, forward: &Lists, held: &mut Ticket, work: &mut Work) -> Done<Lists> {
    let fill_bytes = size * size_of::<i32>();
    let kept = held.bytes() + lists_bytes(size, forward.targets.len());
    held.resize(kept + fill_bytes)?;
    let mut start = vec![0i32; size + 1];
    for &target in &forward.targets {
        work.tick()?;
        if let Some(slot) = usize::try_from(target)
            .ok()
            .and_then(|at| start.get_mut(at + 1))
        {
            *slot += 1;
        }
    }
    for at in 0..size {
        work.tick()?;
        start[at + 1] += start[at];
    }
    let mut fill: Vec<i32> = start[..size].to_vec();
    let mut sources = vec![0i32; forward.targets.len()];
    for from in 0..size.min(forward.count()) {
        work.tick()?;
        for &target in forward.of(from as i32) {
            work.tick()?;
            if let Some(next) = usize::try_from(target).ok().and_then(|at| fill.get_mut(at)) {
                if let Some(slot) = sources.get_mut(*next as usize) {
                    *slot = from as i32;
                }
                *next += 1;
            }
        }
    }
    drop(fill);
    held.shrink(kept);
    Ok(Lists {
        start,
        targets: sources,
    })
}

fn keyed(size: usize, keys: &[i32], held: &mut Ticket, work: &mut Work) -> Done<Lists> {
    let keys_in = |key: i32| usize::try_from(key).ok().filter(|&key| key < size);
    let fill_bytes = size * size_of::<i32>();
    let before = held.bytes();
    held.resize(before + (size + 1) * size_of::<i32>() + fill_bytes)?;
    let mut start = vec![0i32; size + 1];
    for &key in keys {
        work.tick()?;
        if let Some(key) = keys_in(key) {
            start[key + 1] += 1;
        }
    }
    for at in 0..size {
        work.tick()?;
        start[at + 1] += start[at];
    }
    let values_bytes = start[size] as usize * size_of::<i32>();
    held.add(values_bytes)?;
    let mut fill: Vec<i32> = start[..size].to_vec();
    let mut values = vec![0i32; start[size] as usize];
    for (at, &key) in keys.iter().enumerate() {
        work.tick()?;
        if let Some(key) = keys_in(key) {
            values[fill[key] as usize] = at as i32;
            fill[key] += 1;
        }
    }
    drop(fill);
    held.release(fill_bytes);
    Ok(Lists {
        start,
        targets: values,
    })
}

/// Strongly connected components, numbered so each comes after those it reaches.
/// `per` steps paid per node and per edge before the walk reads them; the
/// scratch counted by `held` while it lives, and the components after.
pub(crate) fn components_of(
    size: usize,
    edges: &Lists,
    per: usize,
    held: &mut Ticket,
    work: &mut Work,
) -> Done<Components> {
    let before = held.bytes();
    held.add(2 * size * size_of::<i32>())?;
    let mut of = vec![-1i32; size];
    let mut order = Vec::with_capacity(size);
    let mut start = Vec::new();
    held.room(&mut start, 1)?;
    start.push(0i32);
    let mut paced = Paced { work, held, per };
    try_for_each_strongly_connected(edges, &mut paced, &mut |paced, component| {
        let index = start.len() as i32 - 1;
        for &member in component.iter() {
            of[member as usize] = index;
            order.push(member);
        }
        paced.held.room(&mut start, 1)?;
        start.push(order.len() as i32);
        Ok(())
    })?;
    let components = Components {
        of,
        members: Lists {
            start,
            targets: order,
        },
    };
    held.shrink(before + components.heap_bytes());
    Ok(components)
}

/// The rewrite of a walk source: each `from` read as its `to`, keys in the
/// order a Map built from the pairs would iterate them.
pub struct Context {
    pub pairs: Vec<i32>,
    pub to_keys: Vec<i32>,
    pub from_keys: Vec<i32>,
    pub shadow: usize,
}

fn first_seen(values: impl ExactSizeIterator<Item = i32>) -> Vec<i32> {
    let mut seen = FxSet::with_capacity_and_hasher(values.len(), Default::default());
    let mut kept = Vec::with_capacity(values.len());
    kept.extend(values.filter(|&value| seen.insert(value)));
    kept
}

#[derive(Default)]
struct Shadows {
    sets: Cache<usize, HybridSet>,
    chunks: Chunks,
}

/// One declared walk of a document, laid out for queries.
pub struct Model {
    pub size: usize,
    pub walk: usize,
    pub kinds: Vec<i32>,
    pub step: Lists,
    pub reverse_step: Lists,
    pub roots: Lists,
    pub root_listers: Lists,
    pub rewrites: Lists,
    pub pair_from: Vec<i32>,
    pub pair_to: Vec<i32>,
    pub subject_of: Vec<i32>,
    pub crossing: Vec<u8>,
    pub unresolved: Vec<u8>,
    // The flagged nodes of `N` and sources, ascending.
    pub unresolved_nodes: Vec<i32>,
    pub unresolved_sources: Vec<i32>,
    pub enter: Option<Lists>,
    pub owners: Option<Lists>,
    names: Vec<Option<Symbol>>,
    pub by_into: Lists,
    pub contexts: Vec<Context>,
    pub identity_of: Vec<i32>,
    pub identity_roots: Lists,
    pub identity_context: Vec<i32>,
    pub identity_sources: Lists,
    pub is_from: Vec<u8>,
    pub replace: Vec<Replace>,
    pub replacing_to: Lists,
    pub full: Components,
    // Empty when the walk rewrites nothing, and the cut graph is the full one.
    pub cut: Components,
    pub frontiers: Lists,
    pub frontier_of: Vec<i32>,
    shadows: Mutex<Shadows>,
}

impl Model {
    fn new(
        spec: &Spec,
        walk_at: usize,
        records: &Records,
        held: &mut Ticket,
        work: &mut Work,
    ) -> Done<Model> {
        let walk = &spec.walks[walk_at];
        let size = records.size;
        work.steps(size)?;
        held.add(size * size_of::<i32>())?;
        let mut kinds = Vec::with_capacity(size);
        for at in 0..size as i32 {
            work.tick()?;
            kinds.push(records.kind_of(at));
        }
        let slot = |kind: i32, at: usize, of: Option<usize>| -> Option<&[i32]> {
            let of = of?;
            (kinds[at] == kind && kind >= 0).then(|| records.list(at as i32, of))
        };
        let charged = |lists: Done<Lists>, work: &mut Work| {
            lists.and_then(|lists| work.steps(lists.targets.len()).map(|()| lists))
        };
        let step = lists_of(size, |at| slot(walk.node, at, Some(walk.step)), held, work);
        let step = charged(step, work)?;
        let reverse_step = reverse_of(size, &step, held, work)?;
        let roots = lists_of(size, |at| slot(walk.from, at, Some(walk.roots)), held, work);
        let roots = charged(roots, work)?;
        let root_listers = reverse_of(size, &roots, held, work)?;
        let rewrite = walk.rewrite;
        let rewrites = lists_of(
            size,
            |at| slot(walk.from, at, rewrite.map(|rewrite| rewrite.slot)),
            held,
            work,
        );
        let rewrites = charged(rewrites, work)?;
        let pair_kind = rewrite.map_or(-1, |rewrite| {
            spec.kind(walk.from)
                .and_then(|kind| kind.forms.get(kind.default_form))
                .and_then(|form| form.slots.get(rewrite.slot))
                .map_or(-1, |slot| slot.target_kind)
        });
        let pair = |of: Option<usize>, work: &mut Work| -> Done<Vec<i32>> {
            let mut pairs = Vec::with_capacity(size);
            for at in 0..size {
                work.tick()?;
                pairs.push(
                    slot(pair_kind, at, of)
                        .and_then(|list| list.first().copied())
                        .unwrap_or(-1),
                );
            }
            Ok(pairs)
        };
        held.add(2 * size * size_of::<i32>())?;
        let pair_from = pair(rewrite.map(|rewrite| rewrite.from), work)?;
        let pair_to = pair(rewrite.map(|rewrite| rewrite.to), work)?;
        let into_bytes = size * size_of::<i32>();
        held.add(size * size_of::<i32>() + 2 * size + into_bytes)?;
        let mut subject_of = vec![-1; size];
        let mut crossing = vec![0u8; size];
        let mut unresolved = vec![0u8; size];
        let mut unresolved_nodes = Vec::new();
        let mut unresolved_sources = Vec::new();
        let mut into_keys = vec![-1; size];
        for at in 0..size {
            work.tick()?;
            let kind = kinds[at];
            if kind >= 0 && (kind == walk.node || kind == walk.from) {
                let form = records.form_of(at as i32).unwrap_or(0);
                let set = |flag: Option<WalkFlag>| {
                    flag.and_then(|flag| flag.of(walk, kind))
                        .is_some_and(|flag| spec.form_has(kind, form, flag))
                };
                if set(walk.unresolved) || set(walk.incomplete) {
                    unresolved[at] = 1;
                    let flagged = match kind == walk.node {
                        true => &mut unresolved_nodes,
                        false => &mut unresolved_sources,
                    };
                    held.room(flagged, 1)?;
                    flagged.push(at as i32);
                }
            }
            if kinds[at] != walk.node || kinds[at] < 0 {
                continue;
            }
            if let Some(cross) = walk.cross
                && let Some(&subject) = records.list(at as i32, cross.via).first()
            {
                subject_of[at] = subject;
                if records.kind_of(subject) == cross.into {
                    crossing[at] = 1;
                    into_keys[at] = subject;
                }
            }
        }
        let by_into = keyed(size, &into_keys, held, work)?;
        drop(into_keys);
        held.release(into_bytes);
        let enter = match walk.cross {
            Some(cross) => Some(lists_of(
                size,
                |at| slot(cross.into, at, Some(cross.enter)),
                held,
                work,
            )?),
            None => None,
        };
        let owners = match &enter {
            Some(enter) => Some(reverse_of(size, enter, held, work)?),
            None => None,
        };
        held.add(size * (size_of::<Option<Symbol>>() + size_of::<i32>() + size_of::<u8>()))?;
        let mut names = Vec::with_capacity(size);
        for (at, &kind) in kinds.iter().enumerate() {
            work.tick()?;
            names.push(match walk.cross {
                Some(cross) if kind == walk.from && kind >= 0 => {
                    records.symbol(at as i32, cross.match_)
                }
                _ => None,
            });
        }
        Ok(Model {
            size,
            walk: walk_at,
            kinds,
            step,
            reverse_step,
            roots,
            root_listers,
            rewrites,
            pair_from,
            pair_to,
            subject_of,
            crossing,
            unresolved,
            unresolved_nodes,
            unresolved_sources,
            enter,
            owners,
            names,
            by_into,
            contexts: Vec::new(),
            identity_of: vec![-1; size],
            identity_roots: no_lists(),
            identity_context: Vec::new(),
            identity_sources: no_lists(),
            is_from: vec![0; size],
            replace: Vec::new(),
            replacing_to: no_lists(),
            full: Components {
                of: Vec::new(),
                members: no_lists(),
            },
            cut: Components {
                of: Vec::new(),
                members: no_lists(),
            },
            frontiers: no_lists(),
            frontier_of: Vec::new(),
            shadows: Mutex::default(),
        })
    }

    #[cfg(feature = "measure")]
    pub fn parts(self) -> Vec<(&'static str, Box<dyn std::any::Any>)> {
        let Model {
            size: _,
            walk: _,
            kinds,
            step,
            reverse_step,
            roots,
            root_listers,
            rewrites,
            pair_from,
            pair_to,
            subject_of,
            crossing,
            unresolved,
            unresolved_nodes,
            unresolved_sources,
            enter,
            owners,
            names,
            by_into,
            contexts,
            identity_of,
            identity_roots,
            identity_context,
            identity_sources,
            is_from,
            replace,
            replacing_to,
            full,
            cut,
            frontiers,
            frontier_of,
            shadows,
        } = self;
        vec![
            ("model.kinds", Box::new(kinds)),
            ("model.step", Box::new(step)),
            ("model.reverse_step", Box::new(reverse_step)),
            ("model.roots", Box::new((roots, root_listers))),
            ("model.rewrites", Box::new((rewrites, pair_from, pair_to))),
            ("model.subject_of", Box::new(subject_of)),
            ("model.flags", Box::new((crossing, unresolved, is_from))),
            (
                "model.unresolved",
                Box::new((unresolved_nodes, unresolved_sources)),
            ),
            ("model.enter", Box::new((enter, owners))),
            ("model.names", Box::new(names)),
            ("model.by_into", Box::new(by_into)),
            (
                "model.contexts",
                Box::new((contexts, replace, replacing_to)),
            ),
            (
                "model.identities",
                Box::new((
                    identity_of,
                    identity_roots,
                    identity_context,
                    identity_sources,
                )),
            ),
            ("model.full", Box::new(full)),
            ("model.cut", Box::new(cut)),
            ("model.frontiers", Box::new((frontiers, frontier_of))),
            ("model.shadows", Box::new(shadows)),
        ]
    }

    pub fn has_rewrites(&self) -> bool {
        self.contexts.len() > 1
    }

    /// The model, and the ticket that counts its bytes toward the run until the engine keeps it.
    pub fn load(
        spec: &Spec,
        walk_name: &str,
        records: &Records,
        work: &mut Work,
    ) -> Done<(Model, Ticket)> {
        let Some(walk_at) = spec.walks.iter().position(|walk| walk.name == walk_name) else {
            return error(format!("The spec has no walk {walk_name}"));
        };
        let mut held = work.ticket();
        let mut model = Model::new(spec, walk_at, records, &mut held, work)?;
        work.steps(model.size)?;
        model.index_identities(&spec.walks[walk_at], &mut held, work)?;
        model.full = components_of(model.size, &model.step, 1, &mut held, work)?;
        if model.has_rewrites() {
            let cut = model.cut_edges(&mut held, work)?;
            work.steps(model.step.targets.len() - cut.targets.len())?;
            model.cut = components_of(model.size, &cut, 1, &mut held, work)?;
            drop(cut);
            work.steps(model.size + model.step.targets.len())?;
            model.index_frontiers(&mut held, work)?;
        }
        held.shrink(model.heap_bytes());
        Ok((model, held))
    }

    fn index_identities(&mut self, walk: &Walk, held: &mut Ticket, work: &mut Work) -> Done<()> {
        let mut scratch = work.ticket();
        let mut context_of: FxMap<Vec<i32>, usize> = FxMap::default();
        scratch.room(&mut context_of, 1)?;
        context_of.insert(Vec::new(), 0);
        held.room(&mut self.contexts, 1)?;
        self.contexts.push(Context {
            pairs: Vec::new(),
            to_keys: Vec::new(),
            from_keys: Vec::new(),
            shadow: 0,
        });
        let mut identity_of_key: FxMap<(usize, Vec<i32>), usize> = FxMap::default();
        let mut roots: Vec<Vec<i32>> = Vec::new();
        let mut contexts: Vec<i32> = Vec::new();
        let mut sources: Vec<Vec<i32>> = Vec::new();
        for source in 0..self.size {
            work.tick()?;
            if self.kinds[source] != walk.from {
                continue;
            }
            let rewrites = self.rewrites.of(source as i32);
            let pairs_bytes = 2 * rewrites.len() * size_of::<i32>();
            scratch.add(pairs_bytes)?;
            let mut pairs = Vec::with_capacity(2 * rewrites.len());
            for &rewrite in rewrites {
                work.tick()?;
                pairs.push(self.pair_from.get(rewrite as usize).copied().unwrap_or(-1));
                pairs.push(self.pair_to.get(rewrite as usize).copied().unwrap_or(-1));
            }
            let context = match context_of.get(&pairs) {
                Some(&context) => {
                    drop(pairs);
                    scratch.release(pairs_bytes);
                    context
                }
                None => {
                    let context = self.contexts.len();
                    for [to, _] in pairs.as_chunks::<2>().0 {
                        if let Some(mark) = usize::try_from(*to)
                            .ok()
                            .and_then(|at| self.is_from.get_mut(at))
                        {
                            *mark = 1;
                        }
                    }
                    held.room(&mut self.contexts, 1)?;
                    scratch.room(&mut context_of, 1)?;
                    // The pairs' copy and the keys each side lists, and one side's set of seen keys at a time.
                    let seen = table_bytes_for::<i32>(pairs.len() / 2);
                    held.add(2 * pairs_bytes)?;
                    scratch.add(seen)?;
                    self.contexts.push(Context {
                        to_keys: first_seen(pairs.as_chunks::<2>().0.iter().map(|[to, _]| *to)),
                        from_keys: first_seen(
                            pairs.as_chunks::<2>().0.iter().map(|[_, from]| *from),
                        ),
                        pairs: pairs.clone(),
                        shadow: 0,
                    });
                    scratch.release(seen);
                    context_of.insert(pairs, context);
                    context
                }
            };
            let listed = self.roots.of(source as i32);
            let listed_bytes = size_of_val(listed);
            let next = roots.len();
            scratch.add(listed_bytes)?;
            let key = (context, listed.to_vec());
            let identity = match identity_of_key.get(&key) {
                Some(&identity) => {
                    drop(key);
                    scratch.release(listed_bytes);
                    identity
                }
                None => {
                    scratch.add(listed_bytes)?;
                    scratch.room(&mut identity_of_key, 1)?;
                    scratch.room(&mut roots, 1)?;
                    held.room(&mut contexts, 1)?;
                    scratch.room(&mut sources, 1)?;
                    identity_of_key.insert(key, next);
                    roots.push(listed.to_vec());
                    contexts.push(context as i32);
                    sources.push(Vec::new());
                    next
                }
            };
            scratch.room(&mut sources[identity], 1)?;
            sources[identity].push(source as i32);
            self.identity_of[source] = identity as i32;
        }
        drop(identity_of_key);
        drop(context_of);
        let mut replacing = Groups::new(work);
        for (identity, &context) in contexts.iter().enumerate() {
            work.tick()?;
            for &to in &self.contexts[context as usize].from_keys {
                work.tick()?;
                replacing.push(to, identity as i32)?;
            }
        }
        self.replacing_to = lists_of(
            self.size,
            |at| replacing.get(&(at as i32)).map(Vec::as_slice),
            held,
            work,
        )?;
        drop(replacing);
        self.identity_roots = lists_of(roots.len(), |at| Some(&roots[at]), held, work)?;
        self.identity_sources = lists_of(sources.len(), |at| Some(&sources[at]), held, work)?;
        drop((roots, sources));
        self.identity_context = contexts;
        let pairs = self.contexts.iter().map(|context| context.pairs.len() / 2);
        let replace_bytes = pairs.sum::<usize>() * size_of::<(i32, i32)>();
        held.add(self.contexts.len() * size_of::<Replace>() + replace_bytes)?;
        let mut replace = Vec::with_capacity(self.contexts.len());
        for context in &self.contexts {
            work.tick()?;
            replace.push(Replace::new(&context.pairs));
        }
        self.replace = replace;
        let mut shadows: FxMap<Vec<i32>, usize> = FxMap::default();
        for (context, replace) in self.contexts.iter_mut().zip(&self.replace) {
            let listed = replace.nodes();
            let bytes = listed.len() * size_of::<i32>();
            scratch.add(bytes)?;
            let mut nodes = Vec::with_capacity(listed.len());
            for node in listed {
                work.tick()?;
                nodes.push(node);
            }
            let next = shadows.len();
            context.shadow = match shadows.get(&nodes) {
                Some(&shadow) => {
                    drop(nodes);
                    scratch.release(bytes);
                    shadow
                }
                None => {
                    scratch.room(&mut shadows, 1)?;
                    shadows.insert(nodes, next);
                    next
                }
            };
        }
        Ok(())
    }

    fn cut_edges(&self, held: &mut Ticket, work: &mut Work) -> Done<Lists> {
        let kept = |target: &i32| self.is_from[*target as usize] == 0;
        let mut total = 0;
        for at in 0..self.size {
            work.tick()?;
            total += self
                .step
                .of(at as i32)
                .iter()
                .filter(|target| kept(target))
                .count();
        }
        held.add(lists_bytes(self.size, total))?;
        let mut start = Vec::with_capacity(self.size + 1);
        let mut targets = Vec::with_capacity(total);
        start.push(0);
        for at in 0..self.size {
            work.tick()?;
            targets.extend(self.step.of(at as i32).iter().copied().filter(kept));
            start.push(targets.len() as i32);
        }
        Ok(Lists { start, targets })
    }

    // Per component of the graph without edges into rewritten nodes: the
    // rewritten nodes first met below it. Sets are shared where one stands for
    // another; past a budget linear in the graph a set is left to the walk.
    fn index_frontiers(&mut self, held: &mut Ticket, work: &mut Work) -> Done<()> {
        let count = self.cut.members.count();
        held.add(count * size_of::<i32>())?;
        let mut frontier_of = vec![NONE; count];
        let mut sets = Lists::default();
        held.add(sets.heap_bytes())?;
        let mut budget = 8 * (self.size + self.step.targets.len()) as i64;
        let before = held.bytes();
        for component in 0..count {
            let (mut own, mut below) = (Vec::new(), Vec::new());
            for &at in self.cut.members.of(component as i32) {
                work.tick()?;
                for &target in self.step.of(at) {
                    work.tick()?;
                    if self.is_from[target as usize] != 0 {
                        held.room(&mut own, 1)?;
                        own.push(target);
                        continue;
                    }
                    let child = self.cut.of[target as usize];
                    if child != component as i32 {
                        let known = frontier_of[child as usize];
                        let has = known == MANY || (known >= 0 && !sets.of(known).is_empty());
                        if has && !below.contains(&known) {
                            held.room(&mut below, 1)?;
                            below.push(known);
                        }
                    }
                }
            }
            frontier_of[component] = if below.contains(&MANY) {
                MANY
            } else if below.len() == 1
                && own
                    .iter()
                    .all(|node| sets.of(below[0]).binary_search(node).is_ok())
            {
                below[0]
            } else if own.is_empty() && below.is_empty() {
                NONE
            } else {
                let cost = own.len() as i64
                    + below
                        .iter()
                        .map(|&set| sets.of(set).len() as i64)
                        .sum::<i64>();
                if cost > budget {
                    MANY
                } else {
                    budget -= cost;
                    let mut all = own;
                    let more = cost as usize - all.len();
                    held.room(&mut all, more)?;
                    for &set in &below {
                        all.extend_from_slice(sets.of(set));
                    }
                    all.sort_unstable();
                    all.dedup();
                    held.room(&mut sets.targets, all.len())?;
                    held.room(&mut sets.start, 1)?;
                    sets.targets.extend_from_slice(&all);
                    sets.start.push(sets.targets.len() as i32);
                    sets.start.len() as i32 - 2
                }
            };
            held.shrink(before + sets.heap_bytes());
        }
        self.frontiers = sets;
        self.frontier_of = frontier_of;
        Ok(())
    }

    /// The nodes that reach, unrewritten, a node with a step into one the
    /// context rewrites. Built on first use, once for all contexts rewriting
    /// the same nodes.
    pub fn shadow(&self, context: usize, work: &mut Work) -> Done<HybridSet> {
        let Some(of) = self.contexts.get(context) else {
            return error(format!("The walk has no context {context}"));
        };
        let key = of.shadow;
        let mut shadows = self.shadows.lock().unwrap_or_else(PoisonError::into_inner);
        let frame = match shadows.sets.find(work, &key)? {
            Lookup::Hit(known) => return Ok(known.clone()),
            Lookup::Build(frame) => frame,
        };
        let mut scratch = work.take(self.size * size_of::<bool>())?;
        let mut marked = vec![false; self.size];
        let mut found: Vec<u32> = Vec::new();
        let mut add_parents = |node: i32, found: &mut Vec<u32>| -> Done<()> {
            for &parent in self.reverse_step.of(node) {
                if let Some(mark) = marked.get_mut(parent as usize)
                    && !*mark
                {
                    *mark = true;
                    scratch.room(found, 1)?;
                    found.push(parent as u32);
                }
            }
            Ok(())
        };
        for &from in &of.to_keys {
            work.steps(self.reverse_step.of(from).len())?;
            add_parents(from, &mut found)?;
        }
        let mut at = 0;
        while at < found.len() {
            let node = found[at] as i32;
            work.steps(self.reverse_step.of(node).len() + 1)?;
            add_parents(node, &mut found)?;
            at += 1;
        }
        let found = HybridSet::built(found, self.size as u32, &mut shadows.chunks, work)?;
        drop(marked);
        drop(scratch);
        let bytes = found.heap_bytes() + found.chunks() * arc_bytes::<Chunk>();
        shadows.sets.keep(work, frame, key, found.clone(), bytes)?;
        Ok(found)
    }

    pub fn evict(&self, victims: &FxSet<u64>) {
        let mut shadows = self.shadows.lock().unwrap_or_else(PoisonError::into_inner);
        shadows.sets.evict(victims);
        shadows.chunks.prune();
    }

    pub fn name(&self, at: i32) -> Option<Symbol> {
        usize::try_from(at)
            .ok()
            .and_then(|at| self.names.get(at).copied().flatten())
    }

    pub fn sources_of(&self, identity: i32) -> &[i32] {
        self.identity_sources.of(identity)
    }

    pub fn context_of(&self, source: i32) -> Option<usize> {
        let identity = usize::try_from(source)
            .ok()
            .and_then(|at| self.identity_of.get(at))
            .copied()?;
        let context = usize::try_from(identity)
            .ok()
            .and_then(|at| self.identity_context.get(at))
            .copied()?;
        usize::try_from(context)
            .ok()
            .filter(|&context| context < self.contexts.len())
    }

    pub fn rewritten(&self, context: usize, node: i32) -> i32 {
        self.replace
            .get(context)
            .map_or(node, |replace| replace.get(node))
    }
}

impl HeapBytes for Context {
    fn heap_bytes(&self) -> usize {
        self.pairs.heap_bytes() + self.to_keys.heap_bytes() + self.from_keys.heap_bytes()
    }
}

impl HeapBytes for Model {
    fn heap_bytes(&self) -> usize {
        let lists = [
            &self.step,
            &self.reverse_step,
            &self.roots,
            &self.root_listers,
            &self.rewrites,
            &self.by_into,
            &self.identity_roots,
            &self.identity_sources,
            &self.replacing_to,
            &self.frontiers,
        ];
        let flat = [
            &self.kinds,
            &self.pair_from,
            &self.pair_to,
            &self.subject_of,
            &self.identity_of,
            &self.identity_context,
            &self.frontier_of,
        ];
        lists.iter().map(|lists| lists.heap_bytes()).sum::<usize>()
            + flat.iter().map(|values| values.heap_bytes()).sum::<usize>()
            + self.crossing.heap_bytes()
            + self.unresolved.heap_bytes()
            + self.unresolved_nodes.heap_bytes()
            + self.unresolved_sources.heap_bytes()
            + self.is_from.heap_bytes()
            + self.enter.heap_bytes()
            + self.owners.heap_bytes()
            + self.names.heap_bytes()
            + self.contexts.heap_bytes()
            + self.replace.heap_bytes()
            + self.full.heap_bytes()
            + self.cut.heap_bytes()
    }
}

#[cfg(test)]
mod tests {
    use super::Model;
    use crate::graph::records::Records;
    use crate::spec::Spec;
    use crate::testing::{ROUTE_DOCUMENT, ROUTES};
    use crate::work::unmetered;

    #[test]
    fn shares_a_shadow_between_contexts_and_charges_each_run_for_it() {
        let spec = Spec::compile(ROUTES).expect("spec");
        let records = Records::parse(&spec, ROUTE_DOCUMENT).expect("records");
        let (model, _held) =
            Model::load(&spec, "route", &records, &mut unmetered()).expect("model");
        let (Some(one), Some(other)) = (model.context_of(6), model.context_of(7)) else {
            panic!("both routes rewrite");
        };
        assert_ne!(one, other);
        let mut work = unmetered();
        let first = model.shadow(one, &mut work).expect("shadow");
        let held = work.held();
        assert!(held > 0.0);
        let second = model.shadow(other, &mut work).expect("shadow");
        assert_eq!(first, second);
        assert_eq!(first.iter().collect::<Vec<u32>>(), [0]);
        assert_eq!(work.held(), held);
        let mut later = unmetered();
        let found = model.shadow(other, &mut later).expect("shadow");
        assert_eq!(found, first);
        assert_eq!(
            (later.held(), later.spent, later.built),
            (held, work.spent, 0.0)
        );
    }
}
