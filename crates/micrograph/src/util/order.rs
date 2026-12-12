use crate::work::{Done, Ticket, Work};

pub fn sort_cost(len: usize) -> f64 {
    let len = len as f64;
    (len * len.max(2.0).log2()).ceil()
}

fn node_of(value: i32, size: usize) -> Option<usize> {
    usize::try_from(value).ok().filter(|&node| node < size)
}

fn mark(bits: &mut [u64], size: usize, list: &mut Vec<i32>) {
    list.retain(|&value| match node_of(value, size) {
        Some(node) => {
            bits[node / 64] |= 1 << (node % 64);
            false
        }
        None => true,
    });
}

// `list` holds the other values sorted and room for the bits' nodes, which
// are listed between its negatives and the rest and cleared.
fn sweep(bits: &mut [u64], list: &mut Vec<i32>) {
    let (others, negative) = (list.len(), list.partition_point(|&value| value < 0));
    for (at, word) in bits.iter_mut().enumerate() {
        let mut left = std::mem::take(word);
        while left != 0 {
            debug_assert!(list.len() < list.capacity(), "room counted before");
            list.push((at * 64 + left.trailing_zeros() as usize) as i32);
            left &= left - 1;
        }
    }
    list[negative..].rotate_left(others - negative);
}

/// Merges a node's repeats; values outside the graph keep theirs.
pub struct NodeOrder {
    size: usize,
    bits: Vec<u64>,
}

impl NodeOrder {
    pub fn new(size: usize) -> Self {
        NodeOrder {
            size,
            bits: Vec::new(),
        }
    }

    /// The bytes sorting `len` values adds, before it does.
    pub fn scratch(&self, len: usize) -> usize {
        match len < self.size.div_ceil(64) || !self.bits.is_empty() {
            true => 0,
            false => self.size.div_ceil(64) * size_of::<u64>(),
        }
    }

    // The values kept and the distinct nodes marked fit the room the list had.
    pub fn sort(&mut self, list: &mut Vec<i32>) {
        let words = self.size.div_ceil(64);
        if list.len() < words {
            list.sort_unstable();
            let size = self.size;
            list.dedup_by(|value, last| value == last && node_of(*value, size).is_some());
            return;
        }
        if self.bits.is_empty() {
            self.bits = vec![0; words];
        }
        mark(&mut self.bits, self.size, list);
        list.sort_unstable();
        sweep(&mut self.bits, list);
    }
}

/// Distinct values listed ascending, their room counted before it grows; the
/// caller charges each add.
pub struct NodeSet {
    size: usize,
    list: Vec<i32>,
    bits: Vec<u64>,
    held: Ticket,
}

impl NodeSet {
    pub fn new(size: usize, work: &Work) -> Self {
        NodeSet {
            size,
            list: Vec::new(),
            bits: Vec::new(),
            held: work.ticket(),
        }
    }

    pub fn add(&mut self, value: i32) -> Done<()> {
        match node_of(value, self.size) {
            Some(node) if !self.bits.is_empty() => self.bits[node / 64] |= 1 << (node % 64),
            _ => {
                self.held.room(&mut self.list, 1)?;
                self.list.push(value);
            }
        }
        let words = self.size.div_ceil(64);
        if self.bits.is_empty() && words > 0 && self.list.len() >= words {
            self.held.add(words * size_of::<u64>())?;
            self.bits = vec![0; words];
            mark(&mut self.bits, self.size, &mut self.list);
        }
        Ok(())
    }

    pub fn cost(&self) -> f64 {
        sort_cost(self.list.len()) + self.bits.len() as f64
    }

    /// The values and the ticket that counts them.
    pub fn sorted(self) -> Done<(Vec<i32>, Ticket)> {
        let NodeSet {
            mut list,
            mut bits,
            mut held,
            ..
        } = self;
        list.sort_unstable();
        list.dedup();
        if bits.is_empty() {
            return Ok((list, held));
        }
        let count = bits.iter().map(|word| word.count_ones() as usize).sum();
        held.room(&mut list, count)?;
        sweep(&mut bits, &mut list);
        held.release(bits.capacity() * size_of::<u64>());
        Ok((list, held))
    }
}

#[cfg(test)]
mod tests {
    use super::{NodeOrder, NodeSet, sort_cost};
    use crate::work::unmetered;

    #[test]
    fn charges_whole_steps_to_sort() {
        assert!((0..1000).all(|len| sort_cost(len).fract() == 0.0));
        assert_eq!(sort_cost(3), 5.0);
    }

    #[test]
    fn lists_what_it_holds_once_ascending() {
        let values = [70, 3, 0, 69, 64, 63, 5, 3, -2, 100, 71, -2, 1000, -7, 70];
        let work = unmetered();
        for size in [0, 1, 64, 71, 200, 5000] {
            for take in 0..=values.len() {
                let mut set = NodeSet::new(size, &work);
                for &value in &values[..take] {
                    set.add(value).expect("add");
                }
                let mut expected = values[..take].to_vec();
                expected.sort_unstable();
                expected.dedup();
                assert_eq!(
                    set.sorted().expect("sorted").0,
                    expected,
                    "size {size}, {take} values"
                );
            }
        }
    }

    fn expected(list: &[i32], size: usize) -> Vec<i32> {
        let mut sorted = list.to_vec();
        sorted.sort_unstable();
        sorted.dedup_by(|value, last| value == last && (0..size as i32).contains(value));
        sorted
    }

    #[test]
    fn orders_nodes_once_and_others_as_they_repeat() {
        let nodes = [70, 3, 0, 69, 64, 63, 5, 3];
        let outside = [-2, 100, 71, -2, 100, 1000, -7];
        let mut order = NodeOrder::new(71);
        for take in [1, 8] {
            let list: Vec<i32> = nodes[..take].iter().chain(&outside).copied().collect();
            let mut sorted = list.clone();
            order.sort(&mut sorted);
            assert_eq!(sorted, expected(&list, 71));
            let mut again = vec![64, 5];
            order.sort(&mut again);
            assert_eq!(again, [5, 64]);
        }
        let short = [900, 5, -1, 5, -1];
        let mut sorted = short.to_vec();
        NodeOrder::new(1000).sort(&mut sorted);
        assert_eq!(sorted, expected(&short, 1000));
    }
}
