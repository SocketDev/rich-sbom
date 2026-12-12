use num_bigint::BigUint;
use rustc_hash::FxHashMap as FxMap;

use super::Relation;
use crate::query::counts::{BIG, Count, MAX_SAFE_INTEGER, limb_bytes};
use crate::query::hits::Lists;
use crate::query::model::reverse_of;
use crate::query::subjects::charge_sort;
use crate::work::{Done, Ticket, Work};

/// The paths from one partition's root states to one group's target nodes: their exact count
/// and the most states one has.
pub struct PairCount {
    pub partition: u32,
    pub group: u32,
    pub count: Count,
    pub longest: usize,
}

const INT: usize = size_of::<i32>();
const WORD: usize = size_of::<u64>();
const PER_COMPONENT: usize = WORD + 4 * INT + size_of::<bool>();
const PER_OTHER: usize = WORD + 2 * INT;

fn big_at(word: u64) -> usize {
    (word & !BIG) as usize
}

// Sums made in place grow their limbs by doubling, so a kept sum holds up to twice its limbs.
fn kept_bytes(big: &BigUint) -> usize {
    (2 * limb_bytes(big)).max(4 * WORD)
}

// Counts in a word each while doubles hold them exactly, a larger one as `BIG` and its index in
// `big`, its limbs counted before each sum is made.
struct Tallies {
    words: Vec<u64>,
    big: Vec<BigUint>,
    listed: Ticket,
    limbs: Ticket,
}

impl Tallies {
    fn new(size: usize, work: &Work) -> Tallies {
        Tallies {
            words: vec![0; size],
            big: Vec::new(),
            listed: work.ticket(),
            limbs: work.ticket(),
        }
    }

    fn is_zero(&self, at: usize) -> bool {
        self.words[at] == 0
    }

    fn words_of(&self, word: u64) -> usize {
        if word & BIG == 0 {
            1
        } else {
            (limb_bytes(&self.big[big_at(word)]) / WORD).max(1)
        }
    }

    fn add_small(&mut self, at: usize, small: u64, work: &mut Work) -> Done<()> {
        work.one()?;
        let word = self.words[at];
        if word & BIG == 0 && word + small <= MAX_SAFE_INTEGER {
            self.words[at] = word + small;
            return Ok(());
        }
        self.add_big(at, &BigUint::from(small), 1)
    }

    fn add_big(&mut self, at: usize, addend: &BigUint, addend_words: usize) -> Done<()> {
        let word = self.words[at];
        let before = self.limbs.bytes();
        // A sum has at most a word more than its addends together; growing it, the old limbs
        // and twice the new live at once.
        let most = 3 * (self.words_of(word) + addend_words + 2) * WORD;
        self.limbs.resize(before + most)?;
        let after = if word & BIG == 0 {
            self.listed.room(&mut self.big, 1)?;
            let mut sum = BigUint::from(word);
            sum += addend;
            let after = before + kept_bytes(&sum);
            self.words[at] = BIG | self.big.len() as u64;
            self.big.push(sum);
            after
        } else {
            let sum = &mut self.big[big_at(word)];
            let old = kept_bytes(sum);
            *sum += addend;
            before + kept_bytes(sum) - old
        };
        self.limbs.shrink(after);
        Ok(())
    }

    fn add_from(&mut self, at: usize, other: &Tallies, from: usize, work: &mut Work) -> Done<()> {
        let word = other.words[from];
        if word & BIG == 0 {
            return self.add_small(at, word, work);
        }
        let words = other.words_of(word);
        work.steps(words)?;
        self.add_big(at, &other.big[big_at(word)], words)
    }

    fn add_within(&mut self, at: usize, from: usize, work: &mut Work) -> Done<()> {
        debug_assert_ne!(at, from);
        let word = self.words[from];
        if word & BIG == 0 {
            return self.add_small(at, word, work);
        }
        let words = self.words_of(word);
        work.steps(words)?;
        let held = big_at(word);
        let addend = std::mem::take(&mut self.big[held]);
        let added = self.add_big(at, &addend, words);
        self.big[held] = addend;
        added
    }

    fn bytes(&self, at: usize) -> usize {
        let word = self.words[at];
        if word & BIG == 0 {
            0
        } else {
            limb_bytes(&self.big[big_at(word)])
        }
    }

    // A big count leaves with its limbs alone, as `bytes` counts it.
    fn take(&mut self, at: usize, work: &mut Work) -> Done<Count> {
        let word = std::mem::take(&mut self.words[at]);
        if word & BIG == 0 {
            return Ok(Count::Small(word));
        }
        let big = std::mem::take(&mut self.big[big_at(word)]);
        work.steps(limb_bytes(&big) / WORD)?;
        let exact = big.clone();
        drop(big);
        self.limbs.shrink(self.limbs.bytes() - kept_bytes(&exact));
        Ok(Count::Big(exact))
    }

    fn zero(&mut self, at: usize) {
        self.words[at] = 0;
    }

    fn cleared(&mut self) {
        self.big.clear();
        self.limbs.shrink(0);
    }
}

struct Pass {
    mark: Vec<bool>,
    stack: Vec<(i32, i32)>,
    order: Vec<i32>,
    count: Tallies,
    longest: Vec<u32>,
    found: Tallies,
    most: Vec<u32>,
    touched: Vec<u32>,
    _held: Ticket,
}

impl Pass {
    fn new(components: usize, others: usize, work: &mut Work) -> Done<Pass> {
        let held = work.take(components * PER_COMPONENT + others * PER_OTHER)?;
        Ok(Pass {
            mark: vec![false; components],
            stack: Vec::with_capacity(components),
            order: Vec::with_capacity(components),
            count: Tallies::new(components, work),
            longest: vec![0; components],
            found: Tallies::new(others, work),
            most: vec![0; others],
            touched: Vec::with_capacity(others),
            _held: held,
        })
    }

    // The components `next` reaches from `seeds`, in reverse postorder: a topological order of
    // them under `next`.
    fn order(
        &mut self,
        seeds: impl Iterator<Item = usize>,
        next: &Lists,
        work: &mut Work,
    ) -> Done<()> {
        self.order.clear();
        for seed in seeds {
            work.one()?;
            if self.mark[seed] {
                continue;
            }
            self.mark[seed] = true;
            self.stack.push((seed as i32, next.start[seed]));
            while let Some((at, edge)) = self.stack.last_mut() {
                work.one()?;
                if *edge == next.start[*at as usize + 1] {
                    self.order.push(*at);
                    self.stack.pop();
                    continue;
                }
                let to = next.targets[*edge as usize];
                *edge += 1;
                if !self.mark[to as usize] {
                    self.mark[to as usize] = true;
                    self.stack.push((to, next.start[to as usize]));
                }
            }
        }
        self.order.reverse();
        Ok(())
    }

    fn credit(&mut self, other: u32, component: usize, work: &mut Work) -> Done<()> {
        let at = other as usize;
        if self.found.is_zero(at) {
            self.touched.push(other);
        }
        debug_assert!(!self.count.is_zero(component));
        self.found.add_from(at, &self.count, component, work)?;
        self.most[at] = self.most[at].max(self.longest[component]);
        Ok(())
    }

    fn close(
        &mut self,
        pair: impl Fn(u32) -> (u32, u32),
        out: &mut Vec<PairCount>,
        held: &mut Ticket,
        work: &mut Work,
    ) -> Done<()> {
        held.room(out, self.touched.len())?;
        for &other in &self.touched {
            let at = other as usize;
            held.add(self.found.bytes(at))?;
            let (partition, group) = pair(other);
            out.push(PairCount {
                partition,
                group,
                count: self.found.take(at, work)?,
                longest: std::mem::take(&mut self.most[at]) as usize,
            });
        }
        self.touched.clear();
        self.found.cleared();
        work.steps(self.order.len())?;
        for &component in &self.order {
            let component = component as usize;
            self.count.zero(component);
            self.longest[component] = 0;
            self.mark[component] = false;
        }
        self.count.cleared();
        Ok(())
    }
}

impl Relation {
    /// Per partition of root states and group of target nodes with a path, the paths from the
    /// first to a state of the second (§4.4): their count, as a sum over the acyclic
    /// condensation (§4.5), and the most states one has. The sum runs forward from each
    /// partition, or backward from each group, whichever with a path are fewer. Groups' nodes are
    /// targets: forward walks only states with a path. Unordered.
    pub(super) fn tallied(
        &self,
        partitions: &[&[(i32, i32)]],
        groups: &[&[i32]],
        work: &mut Work,
    ) -> Done<(Vec<PairCount>, Ticket)> {
        let mut scratch = work.ticket();
        let ends = self.ends(groups, &mut scratch, work)?;
        let mut counted = work.ticket();
        let start = self.ending(&ends, groups.len(), &mut counted, work)?;
        work.steps(groups.len())?;
        let live = |group: &usize| start[*group] != start[*group + 1];
        let first = (0..groups.len()).find(live);
        let live_groups = (0..groups.len()).filter(live).count();
        let total = partitions.iter().map(|roots| roots.len()).sum::<usize>();
        work.steps(total)?;
        let live_partitions = partitions
            .iter()
            .filter(|roots| roots.iter().any(|&(_, root)| self.on_path(root)))
            .count();
        let mut held = work.ticket();
        let mut out = Vec::new();
        let Some(group) = first.filter(|_| live_partitions > 0) else {
            return Ok((out, held));
        };
        if live_groups == 1 && live_partitions > 1 {
            drop((start, counted));
            self.single(partitions, &ends, group as u32, &mut out, &mut held, work)?;
        } else if live_partitions > live_groups {
            let seeds = self.seeds(&ends, start, &mut counted, work)?;
            drop((ends, scratch));
            self.backward(partitions, &seeds, &mut out, &mut held, work)?;
        } else {
            drop((start, counted));
            self.forward(partitions, &ends, groups.len(), &mut out, &mut held, work)?;
        }
        Ok((out, held))
    }

    fn ends(&self, groups: &[&[i32]], held: &mut Ticket, work: &mut Work) -> Done<Ends> {
        let total = groups.iter().map(|nodes| nodes.len()).sum::<usize>();
        work.steps(total)?;
        let mut pairs = Vec::new();
        held.room(&mut pairs, total)?;
        for (group, nodes) in groups.iter().enumerate() {
            debug_assert!(
                nodes
                    .iter()
                    .all(|node| self.targets.binary_search(node).is_ok())
            );
            pairs.extend(nodes.iter().map(|&node| (node, group as u32)));
        }
        charge_sort(pairs.len(), work)?;
        pairs.sort_unstable();
        pairs.dedup();
        let mut of = FxMap::default();
        held.room(&mut of, pairs.len())?;
        work.steps(pairs.len())?;
        let mut at = 0;
        for run in pairs.chunk_by(|a, b| a.0 == b.0) {
            of.insert(run[0].0, (at as u32, (at + run.len()) as u32));
            at += run.len();
        }
        Ok(Ends { pairs, of })
    }

    fn ending(
        &self,
        ends: &Ends,
        groups: usize,
        held: &mut Ticket,
        work: &mut Work,
    ) -> Done<Vec<i32>> {
        held.add((groups + 1) * INT)?;
        let mut start = vec![0i32; groups + 1];
        work.steps(self.nodes.len())?;
        let mut total = 0;
        for node in &self.nodes {
            let of = ends.groups_of(node);
            work.steps(of.len())?;
            total += of.len();
            if total > i32::MAX as usize {
                return crate::work::error("More target states than an index can name");
            }
            for group in of {
                start[group as usize + 1] += 1;
            }
        }
        work.steps(groups)?;
        for at in 0..groups {
            start[at + 1] += start[at];
        }
        Ok(start)
    }

    // W(C), the paths from the partition's root states into C, is its root states in C plus
    // W of each component with an edge into C, once per edge; a target state in C ends W(C)
    // of them.
    fn forward(
        &self,
        partitions: &[&[(i32, i32)]],
        ends: &Ends,
        groups: usize,
        out: &mut Vec<PairCount>,
        held: &mut Ticket,
        work: &mut Work,
    ) -> Done<()> {
        let mut scratch = work.ticket();
        let onward = self.leaving_on_path(&mut scratch, work)?;
        let mut pass = Pass::new(self.leaving.count(), groups, work)?;
        for (partition, roots) in partitions.iter().enumerate() {
            work.steps(roots.len())?;
            let seeds = roots
                .iter()
                .filter(|&&(_, root)| self.on_path(root))
                .map(|&(_, root)| self.component(root));
            pass.order(seeds.clone(), &onward, work)?;
            for component in seeds {
                pass.count.add_small(component, 1, work)?;
            }
            for at in 0..pass.order.len() {
                let component = pass.order[at] as usize;
                let members = self.components.members.of(component as i32);
                pass.longest[component] += members.len() as u32;
                let next = onward.of(component as i32);
                work.steps(next.len() + members.len())?;
                for &to in next {
                    let to = to as usize;
                    pass.count.add_within(to, component, work)?;
                    pass.longest[to] = pass.longest[to].max(pass.longest[component]);
                }
                for &member in members {
                    let of = ends.groups_of(&self.nodes[member as usize]);
                    work.steps(of.len())?;
                    for group in of {
                        pass.credit(group, component, work)?;
                    }
                }
            }
            pass.close(|group| (partition as u32, group), out, held, work)?;
        }
        Ok(())
    }

    fn leaving_on_path(&self, held: &mut Ticket, work: &mut Work) -> Done<Lists> {
        let components = self.leaving.count();
        let entries = self.leaving.targets.len();
        held.add((components + 1 + entries) * INT)?;
        work.steps(components + entries)?;
        let mut start = Vec::with_capacity(components + 1);
        let mut targets = Vec::with_capacity(entries);
        start.push(0);
        for component in 0..components {
            let next = self.leaving.of(component as i32);
            targets.extend(next.iter().filter(|&&to| self.hit[to as usize]));
            start.push(targets.len() as i32);
        }
        Ok(Lists { start, targets })
    }

    // N(C), the paths from C to the group's states, is its states in the group plus N of the
    // component each edge leaving C enters, once per edge; a root state in C starts N(C). Each
    // component adds its N to the components with an edge into it, once per edge.
    fn backward(
        &self,
        partitions: &[&[(i32, i32)]],
        seeds: &Lists,
        out: &mut Vec<PairCount>,
        held: &mut Ticket,
        work: &mut Work,
    ) -> Done<()> {
        let components = self.leaving.count();
        let mut scratch = work.ticket();
        work.steps(components + self.leaving.targets.len())?;
        let entering = reverse_of(components, &self.leaving, &mut scratch, work)?;
        let rooted = self.rooted(partitions, &mut scratch, work)?;
        let mut pass = Pass::new(components, partitions.len(), work)?;
        for group in 0..seeds.count() {
            let own = seeds.of(group as i32);
            if own.is_empty() {
                continue;
            }
            let own = own.iter().map(|&component| component as usize);
            pass.order(own.clone(), &entering, work)?;
            for component in own {
                pass.count.add_small(component, 1, work)?;
            }
            for at in 0..pass.order.len() {
                let component = pass.order[at] as usize;
                pass.longest[component] +=
                    self.components.members.of(component as i32).len() as u32;
                let starting = rooted.of(component as i32);
                let before = entering.of(component as i32);
                work.steps(starting.len() + before.len())?;
                for &partition in starting {
                    pass.credit(partition as u32, component, work)?;
                }
                for &from in before {
                    let from = from as usize;
                    pass.count.add_within(from, component, work)?;
                    pass.longest[from] = pass.longest[from].max(pass.longest[component]);
                }
            }
            pass.close(|partition| (partition, group as u32), out, held, work)?;
        }
        Ok(())
    }

    // N as `backward` sums it, for one group, in component order: a component reaches only
    // components numbered below it.
    fn single(
        &self,
        partitions: &[&[(i32, i32)]],
        ends: &Ends,
        group: u32,
        out: &mut Vec<PairCount>,
        held: &mut Ticket,
        work: &mut Work,
    ) -> Done<()> {
        let components = self.leaving.count();
        let _held = work.take(components * (WORD + INT) + WORD)?;
        let mut count = Tallies::new(components, work);
        let mut longest = vec![0u32; components];
        work.steps(self.nodes.len())?;
        for (state, node) in self.nodes.iter().enumerate() {
            let mut of = ends.groups_of(node);
            work.steps(of.len())?;
            if of.any(|of| of == group) {
                count.add_small(self.component(state as i32), 1, work)?;
            }
        }
        for component in 0..components {
            work.one()?;
            if !self.hit[component] {
                continue;
            }
            let next = self.leaving.of(component as i32);
            work.steps(next.len())?;
            let mut below = 0;
            for &to in next {
                let to = to as usize;
                if !count.is_zero(to) {
                    count.add_within(component, to, work)?;
                    below = below.max(longest[to]);
                }
            }
            if !count.is_zero(component) {
                longest[component] =
                    self.components.members.of(component as i32).len() as u32 + below;
            }
        }
        let mut found = Tallies::new(1, work);
        for (partition, roots) in partitions.iter().enumerate() {
            work.steps(roots.len())?;
            let mut most = 0;
            for &(_, root) in *roots {
                let component = self.component(root);
                if !count.is_zero(component) {
                    found.add_from(0, &count, component, work)?;
                    most = most.max(longest[component]);
                }
            }
            if !found.is_zero(0) {
                held.room(out, 1)?;
                held.add(found.bytes(0))?;
                out.push(PairCount {
                    partition: partition as u32,
                    group,
                    count: found.take(0, work)?,
                    longest: most as usize,
                });
                found.cleared();
            }
        }
        Ok(())
    }

    // Per group, the component of each state of its nodes; `start` as `ending` gives it.
    fn seeds(
        &self,
        ends: &Ends,
        start: Vec<i32>,
        held: &mut Ticket,
        work: &mut Work,
    ) -> Done<Lists> {
        let groups = start.len() - 1;
        let total = start[groups] as usize;
        held.add((groups + 1 + total) * INT)?;
        let mut fill = start.clone();
        let mut targets = vec![0i32; total];
        work.steps(self.nodes.len() + total)?;
        for (state, node) in self.nodes.iter().enumerate() {
            for group in ends.groups_of(node) {
                let next = &mut fill[group as usize];
                targets[*next as usize] = self.components.of[state];
                *next += 1;
            }
        }
        drop(fill);
        held.release((groups + 1) * INT);
        Ok(Lists { start, targets })
    }

    // Per component, the partition of each root state in it.
    fn rooted(
        &self,
        partitions: &[&[(i32, i32)]],
        held: &mut Ticket,
        work: &mut Work,
    ) -> Done<Lists> {
        let components = self.leaving.count();
        let total = partitions.iter().map(|roots| roots.len()).sum::<usize>();
        held.add((2 * (components + 1) + total) * INT)?;
        work.steps(2 * total + components)?;
        let mut start = vec![0i32; components + 1];
        for roots in partitions {
            for &(_, root) in *roots {
                start[self.component(root) + 1] += 1;
            }
        }
        for at in 0..components {
            start[at + 1] += start[at];
        }
        let mut fill = start.clone();
        let mut targets = vec![0i32; total];
        for (partition, roots) in partitions.iter().enumerate() {
            for &(_, root) in *roots {
                let next = &mut fill[self.component(root)];
                targets[*next as usize] = partition as i32;
                *next += 1;
            }
        }
        drop(fill);
        held.release((components + 1) * INT);
        Ok(Lists { start, targets })
    }
}

// Group nodes, ascending, with the group of each; per node, its run of them.
struct Ends {
    pairs: Vec<(i32, u32)>,
    of: FxMap<i32, (u32, u32)>,
}

impl Ends {
    fn groups_of(&self, node: &i32) -> impl ExactSizeIterator<Item = u32> + '_ {
        let (from, to) = self.of.get(node).copied().unwrap_or((0, 0));
        self.pairs[from as usize..to as usize]
            .iter()
            .map(|&(_, group)| group)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::sync::Arc;

    use num_bigint::BigUint;

    use super::{PairCount, Relation, Tallies};
    use crate::graph::records::Records;
    use crate::query::counts::{Count, MAX_SAFE_INTEGER};
    use crate::query::model::Model;
    use crate::query::relation::Reading;
    use crate::spec::Spec;
    use crate::testing::{ROUTES, Random};
    use crate::work::unmetered;

    struct Routes {
        next: Vec<Vec<usize>>,
        detours: Vec<(usize, usize)>,
        routes: Vec<(Vec<usize>, Vec<usize>)>,
    }

    impl Routes {
        fn random(random: &mut Random) -> Routes {
            let stops = 3 + random.index(5);
            let next = (0..stops)
                .map(|_| {
                    let mut next: Vec<usize> =
                        (0..random.index(4)).map(|_| random.index(stops)).collect();
                    next.sort_unstable();
                    next.dedup();
                    next
                })
                .collect();
            let mut detours: Vec<(usize, usize)> = Vec::new();
            for _ in 0..random.index(3) {
                let (skip, take) = (random.index(stops), random.index(stops));
                if skip != take
                    && detours
                        .iter()
                        .all(|&(from, to)| from != skip && to != skip && from != take)
                {
                    detours.push((skip, take));
                }
            }
            let routes = (0..1 + random.index(3))
                .map(|_| {
                    let mut starts: Vec<usize> = (0..1 + random.index(2))
                        .map(|_| random.index(stops))
                        .collect();
                    starts.sort_unstable();
                    starts.dedup();
                    let taken = (0..detours.len())
                        .filter(|_| random.index(2) == 0)
                        .collect();
                    (starts, taken)
                })
                .collect();
            Routes {
                next,
                detours,
                routes,
            }
        }

        fn document(&self) -> String {
            let member = |key: &str, items: &[usize]| {
                if items.is_empty() {
                    return String::new();
                }
                let items: Vec<String> = items.iter().map(usize::to_string).collect();
                format!(r#""{key}":[{}]"#, items.join(","))
            };
            let stops: Vec<String> = self
                .next
                .iter()
                .map(|next| format!("{{{}}}", member("n", next)))
                .collect();
            let detours: Vec<String> = self
                .detours
                .iter()
                .map(|(skip, take)| format!(r#"{{"s":{skip},"t":{take}}}"#))
                .collect();
            let routes: Vec<String> = self
                .routes
                .iter()
                .map(|(starts, taken)| {
                    let members = [member("s", starts), member("d", taken)];
                    let members: Vec<&String> = members.iter().filter(|m| !m.is_empty()).collect();
                    format!(
                        "{{{}}}",
                        members
                            .iter()
                            .map(|m| m.as_str())
                            .collect::<Vec<_>>()
                            .join(",")
                    )
                })
                .collect();
            let detours = if detours.is_empty() {
                String::new()
            } else {
                format!(r#""d":[{}],"#, detours.join(","))
            };
            format!(
                r#"{{"spec":"routes","version":1,"s":[{}],{detours}"r":[{}]}}"#,
                stops.join(","),
                routes.join(",")
            )
        }

        // §1's reading of route `at`: per stop, its edges as (next stop, list entry).
        fn reading(&self, at: usize) -> Vec<Vec<(usize, usize)>> {
            let rewritten = |stop: usize| {
                self.routes[at]
                    .1
                    .iter()
                    .map(|&detour| self.detours[detour])
                    .find(|&(skip, _)| skip == stop)
                    .map_or(stop, |(_, take)| take)
            };
            self.next
                .iter()
                .map(|next| {
                    next.iter()
                        .enumerate()
                        .map(|(entry, &to)| (rewritten(to), entry))
                        .collect()
                })
                .collect()
        }

        // Per target, the condensed paths (§4.5) from route `at`'s root states, by enumerating
        // every simple path and keeping those that take each component's canonical route.
        fn counted(&self, at: usize, targets: &[usize]) -> BTreeMap<usize, u64> {
            let edges = self.reading(at);
            let size = edges.len();
            let mut reach = vec![vec![false; size]; size];
            for (from, out) in edges.iter().enumerate() {
                reach[from][from] = true;
                for &(to, _) in out {
                    reach[from][to] = true;
                }
            }
            for via in 0..size {
                for from in 0..size {
                    for to in 0..size {
                        if reach[from][via] && reach[via][to] {
                            reach[from][to] = true;
                        }
                    }
                }
            }
            let together = |a: usize, b: usize| reach[a][b] && reach[b][a];
            let earliest = |from: usize, to: usize| {
                edges[from]
                    .iter()
                    .find(|&&(next, _)| next == to)
                    .map(|&(_, entry)| entry)
            };
            let canonical = |from: usize, to: usize| -> Vec<usize> {
                let mut best: Option<Vec<usize>> = None;
                let mut stack = vec![vec![from]];
                while let Some(path) = stack.pop() {
                    let last = *path.last().expect("a state");
                    if last == to {
                        let better = best
                            .as_ref()
                            .is_none_or(|best| (path.len(), &path) < (best.len(), best));
                        if better {
                            best = Some(path);
                        }
                        continue;
                    }
                    for &(next, _) in &edges[last] {
                        if together(next, from) && !path.contains(&next) {
                            let mut longer = path.clone();
                            longer.push(next);
                            stack.push(longer);
                        }
                    }
                }
                best.expect("a route within a component")
            };
            let condensed = |path: &[(usize, usize)]| {
                let mut start = 0;
                while start < path.len() {
                    let mut end = start;
                    while end + 1 < path.len() && together(path[end + 1].0, path[start].0) {
                        end += 1;
                    }
                    let run: Vec<usize> = path[start..=end].iter().map(|&(stop, _)| stop).collect();
                    if run != canonical(run[0], run[run.len() - 1]) {
                        return false;
                    }
                    for step in start + 1..=end {
                        if Some(path[step].1) != earliest(path[step - 1].0, path[step].0) {
                            return false;
                        }
                    }
                    start = end + 1;
                }
                true
            };
            let mut counts = BTreeMap::new();
            for &root in &self.routes[at].0 {
                let mut stack = vec![vec![(root, usize::MAX)]];
                while let Some(path) = stack.pop() {
                    let (last, _) = *path.last().expect("a state");
                    if targets.contains(&last) && condensed(&path) {
                        *counts.entry(last).or_insert(0) += 1;
                    }
                    for &(next, entry) in &edges[last] {
                        if path.iter().all(|&(stop, _)| stop != next) {
                            let mut longer = path.clone();
                            longer.push((next, entry));
                            stack.push(longer);
                        }
                    }
                }
            }
            counts
        }
    }

    fn by_pair(found: &[PairCount]) -> BTreeMap<(u32, u32), (BigUint, usize)> {
        found
            .iter()
            .map(|tally| {
                (
                    (tally.partition, tally.group),
                    (tally.count.big(), tally.longest),
                )
            })
            .collect()
    }

    fn both_ways(
        relation: &Relation,
        partitions: &[&[(i32, i32)]],
        groups: &[&[i32]],
    ) -> BTreeMap<(u32, u32), (BigUint, usize)> {
        let mut work = unmetered();
        let mut held = work.ticket();
        let mut scratch = work.ticket();
        let ends = relation
            .ends(groups, &mut scratch, &mut work)
            .expect("ends");
        let mut forward = Vec::new();
        relation
            .forward(
                partitions,
                &ends,
                groups.len(),
                &mut forward,
                &mut held,
                &mut work,
            )
            .expect("forward");
        let start = relation
            .ending(&ends, groups.len(), &mut scratch, &mut work)
            .expect("ending");
        let seeds = relation
            .seeds(&ends, start, &mut scratch, &mut work)
            .expect("seeds");
        let mut backward = Vec::new();
        relation
            .backward(partitions, &seeds, &mut backward, &mut held, &mut work)
            .expect("backward");
        let mut single = Vec::new();
        for group in 0..groups.len() as u32 {
            relation
                .single(partitions, &ends, group, &mut single, &mut held, &mut work)
                .expect("single");
        }
        let forward = by_pair(&forward);
        assert_eq!(forward, by_pair(&backward), "forward and backward agree");
        assert_eq!(forward, by_pair(&single), "forward and single agree");
        forward
    }

    #[test]
    fn counts_as_enumerating_condensed_paths_both_ways() {
        let spec = Spec::compile(ROUTES).expect("spec");
        let mut random = Random(0x9e37_79b9_7f4a_7c15);
        let (mut parallel, mut cyclic, mut several) = (0, 0, 0);
        for _ in 0..400 {
            let routes = Routes::random(&mut random);
            let document = routes.document();
            let records = Records::parse(&spec, document.as_bytes()).expect("records");
            let (model, _held) =
                Model::load(&spec, "route", &records, &mut unmetered()).expect("model");
            let from = spec.walks[model.walk].from;
            let first_route = (routes.next.len() + routes.detours.len()) as i32;
            let sources: Vec<i32> = (0..routes.routes.len() as i32)
                .map(|at| first_route + at)
                .collect();
            let targets: Vec<i32> = (0..routes.next.len() as i32)
                .filter(|_| random.index(3) != 0)
                .collect();
            let mut work = unmetered();
            let (reading, _held) =
                Reading::read(&model, from, &sources, None, &mut work).expect("read");
            let relation =
                Relation::build(Arc::new(reading), &targets, &[], &mut work).expect("build");
            let partitions: Vec<&[(i32, i32)]> = relation
                .roots
                .iter()
                .map(|(_, roots)| roots.as_slice())
                .collect();
            let groups: Vec<&[i32]> = targets.chunks(1).collect();
            let found = both_ways(&relation, &partitions, &groups);
            let mut expected = BTreeMap::new();
            for at in 0..routes.routes.len() {
                let wanted: Vec<usize> = targets.iter().map(|&target| target as usize).collect();
                for (target, count) in routes.counted(at, &wanted) {
                    let group = targets
                        .iter()
                        .position(|&t| t as usize == target)
                        .expect("a target");
                    expected.insert((at as u32, group as u32), BigUint::from(count));
                }
            }
            let counts: BTreeMap<(u32, u32), BigUint> = found
                .into_iter()
                .map(|(pair, (count, _))| (pair, count))
                .collect();
            assert_eq!(counts, expected, "{document}");
            let mut sets: Vec<Vec<i32>> = (0..3)
                .map(|_| {
                    targets
                        .iter()
                        .copied()
                        .filter(|_| random.index(2) == 0)
                        .collect()
                })
                .collect();
            sets.retain(|set| !set.is_empty());
            let grouped: Vec<&[i32]> = sets.iter().map(Vec::as_slice).collect();
            let mut summed: BTreeMap<(u32, u32), BigUint> = BTreeMap::new();
            for ((partition, target), count) in &expected {
                for (group, set) in sets.iter().enumerate() {
                    if set.contains(&targets[*target as usize]) {
                        *summed.entry((*partition, group as u32)).or_default() += count;
                    }
                }
            }
            let found: BTreeMap<(u32, u32), BigUint> = both_ways(&relation, &partitions, &grouped)
                .into_iter()
                .map(|(pair, (count, _))| (pair, count))
                .collect();
            assert_eq!(found, summed, "{document}");
            for at in 0..routes.routes.len() {
                let edges = routes.reading(at);
                parallel += usize::from(edges.iter().any(|out| {
                    out.iter()
                        .enumerate()
                        .any(|(i, a)| out[..i].iter().any(|b| a.0 == b.0))
                }));
            }
            cyclic += usize::from(relation.components.members.count() < relation.nodes.len());
            several += usize::from(expected.values().any(|count| *count > BigUint::from(1u8)));
        }
        assert!(
            parallel > 0 && cyclic > 0 && several > 0,
            "{parallel} {cyclic} {several}"
        );
    }

    #[test]
    fn keeps_counts_as_doubles_while_exact() {
        let mut work = unmetered();
        let mut tallies = Tallies::new(3, &work);
        tallies
            .add_small(0, MAX_SAFE_INTEGER, &mut work)
            .expect("add");
        tallies.add_within(1, 0, &mut work).expect("add");
        tallies.add_within(2, 0, &mut work).expect("add");
        tallies.add_small(2, 1, &mut work).expect("add");
        assert_eq!(
            tallies.take(1, &mut work).expect("take"),
            Count::Small(MAX_SAFE_INTEGER)
        );
        let past = tallies.take(2, &mut work).expect("take");
        assert!(matches!(past, Count::Big(_)));
        assert_eq!(past.to_string(), "9007199254740992");
    }

    #[test]
    fn counts_past_doubles_both_ways() {
        let layers = 70;
        let mut next: Vec<Vec<usize>> = vec![Vec::new()];
        for layer in 0..layers {
            let below = if layer == 0 {
                vec![0]
            } else {
                vec![2 * layer - 1, 2 * layer]
            };
            next.push(below.clone());
            next.push(below);
        }
        let routes = Routes {
            next,
            detours: Vec::new(),
            routes: vec![(vec![2 * layers - 1, 2 * layers], Vec::new())],
        };
        let spec = Spec::compile(ROUTES).expect("spec");
        let document = routes.document();
        let records = Records::parse(&spec, document.as_bytes()).expect("records");
        let (model, _held) =
            Model::load(&spec, "route", &records, &mut unmetered()).expect("model");
        let from = spec.walks[model.walk].from;
        let route = routes.next.len() as i32;
        let targets: Vec<i32> = (0..routes.next.len() as i32).collect();
        let mut work = unmetered();
        let (reading, _held) =
            Reading::read(&model, from, &[route], None, &mut work).expect("read");
        let relation = Relation::build(Arc::new(reading), &targets, &[], &mut work).expect("build");
        let partitions: Vec<&[(i32, i32)]> = relation
            .roots
            .iter()
            .map(|(_, roots)| roots.as_slice())
            .collect();
        let groups: Vec<&[i32]> = targets.chunks(1).collect();
        let found = both_ways(&relation, &partitions, &groups);
        assert_eq!(found[&(0, 0)].0, BigUint::from(2u8).pow(layers as u32));
        for stop in 1..routes.next.len() {
            let layer = (routes.next.len() - 1 - stop) / 2;
            assert_eq!(
                found[&(0, stop as u32)].0,
                BigUint::from(2u8).pow(layer as u32)
            );
        }
    }
}
