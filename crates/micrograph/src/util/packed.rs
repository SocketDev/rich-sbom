use std::sync::Arc;

use crate::util::bytes::{HeapBytes, arc_bytes, arc_slice_bytes, flat, shared_bytes};

const BLOCK: usize = 128;

/// Numbers kept as whichever takes fewer bytes: the numbers themselves, or
/// the zigzag varint steps from each to the next.
#[derive(Clone)]
pub enum Packed {
    Plain(Arc<[i32]>),
    Steps(Arc<Steps>),
}

impl crate::cache::Shared for Packed {
    fn shared(&self) -> bool {
        match self {
            Packed::Plain(list) => list.shared(),
            Packed::Steps(steps) => steps.shared(),
        }
    }
}

pub struct Steps {
    len: usize,
    steps: Box<[u8]>,
    // Where each block after the first starts, so a reader can skip ahead.
    blocks: Box<[Start]>,
}

#[derive(Clone, Copy)]
struct Start {
    at: usize,
    before: i32,
}

flat!(Start);

impl Packed {
    pub fn new(values: &[i32]) -> Packed {
        let size = steps_len(values);
        if arc_bytes::<Steps>() + Steps::heap_bytes_for(values.len(), size)
            < arc_slice_bytes(values)
        {
            Packed::Steps(Arc::new(Steps::new(values, size)))
        } else {
            Packed::plain(values)
        }
    }

    pub fn plain(values: &[i32]) -> Packed {
        Packed::Plain(values.into())
    }

    pub fn len(&self) -> usize {
        match self {
            Packed::Plain(values) => values.len(),
            Packed::Steps(steps) => steps.len,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Reads the values in order, or by position; rising positions read each
    /// block at most once.
    pub fn iter(&self) -> Reader<'_> {
        match self {
            Packed::Plain(values) => Reader::Plain { values, next_at: 0 },
            Packed::Steps(steps) => Reader::Steps(steps.reader_at(0)),
        }
    }

    pub fn at_each(
        &self,
        positions: impl Iterator<Item = u32>,
    ) -> impl Iterator<Item = (u32, i32)> {
        let mut reader = self.iter();
        positions.map(move |at| (at, reader.at(at as usize)))
    }

    /// Whether both are one sequence, not just equal ones.
    pub fn same(&self, other: &Packed) -> bool {
        self.address() == other.address()
    }

    /// An address no other sequence has while this one lives.
    pub fn address(&self) -> usize {
        match self {
            Packed::Plain(values) => Arc::as_ptr(values).cast::<i32>().addr(),
            Packed::Steps(steps) => Arc::as_ptr(steps).addr(),
        }
    }

    pub fn bytes(&self) -> usize {
        match self {
            Packed::Plain(values) => arc_slice_bytes(values),
            Packed::Steps(steps) => shared_bytes(steps),
        }
    }
}

impl From<&[i32]> for Packed {
    fn from(values: &[i32]) -> Packed {
        Packed::new(values)
    }
}

impl From<Vec<i32>> for Packed {
    fn from(values: Vec<i32>) -> Packed {
        Packed::new(&values)
    }
}

fn zigzag(step: i32) -> u64 {
    u64::from(((step << 1) ^ (step >> 31)) as u32)
}

fn varint_len(zigzag: u64) -> usize {
    (64 - (zigzag | 1).leading_zeros() as usize).div_ceil(7)
}

fn steps_len(values: &[i32]) -> usize {
    let mut before = 0;
    values
        .iter()
        .map(|&value| {
            let len = varint_len(zigzag(value.wrapping_sub(before)));
            before = value;
            len
        })
        .sum()
}

impl Steps {
    fn new(values: &[i32], size: usize) -> Steps {
        let mut steps = vec![0u8; size + 7];
        let mut end = 0;
        let mut blocks = Vec::with_capacity(values.len().div_ceil(BLOCK).saturating_sub(1));
        let mut before = 0;
        for (block, chunk) in values.chunks(BLOCK).enumerate() {
            if block > 0 {
                blocks.push(Start { at: end, before });
            }
            for &value in chunk {
                let zigzag = zigzag(value.wrapping_sub(before));
                let len = varint_len(zigzag);
                let spread = (zigzag & 0x7f)
                    | (zigzag & 0x3f80) << 1
                    | (zigzag & 0x1f_c000) << 2
                    | (zigzag & 0xfe0_0000) << 3
                    | (zigzag & 0xf000_0000) << 4;
                let more = 0x80_8080_8080 & ((1u64 << (8 * (len - 1))) - 1);
                steps[end..end + 8].copy_from_slice(&(spread | more).to_le_bytes());
                end += len;
                before = value;
            }
        }
        Steps {
            len: values.len(),
            steps: steps.into(),
            blocks: blocks.into(),
        }
    }

    fn heap_bytes_for(len: usize, size: usize) -> usize {
        size + 7 + len.div_ceil(BLOCK).saturating_sub(1) * size_of::<Start>()
    }

    fn reader_at(&self, block: usize) -> StepReader<'_> {
        let start = match block.checked_sub(1) {
            Some(after) => self.blocks[after],
            None => Start { at: 0, before: 0 },
        };
        StepReader {
            steps: self,
            at: start.at,
            before: start.before,
            next_at: block * BLOCK,
        }
    }
}

impl HeapBytes for Steps {
    fn heap_bytes(&self) -> usize {
        self.steps.heap_bytes() + self.blocks.heap_bytes()
    }
}

pub enum Reader<'a> {
    Plain { values: &'a [i32], next_at: usize },
    Steps(StepReader<'a>),
}

impl Reader<'_> {
    pub fn at(&mut self, at: usize) -> i32 {
        match self {
            Reader::Plain { values, .. } => values[at],
            Reader::Steps(reader) => reader.at(at),
        }
    }
}

impl Iterator for Reader<'_> {
    type Item = i32;

    fn next(&mut self) -> Option<i32> {
        match self {
            Reader::Plain { values, next_at } => {
                let value = values.get(*next_at).copied();
                *next_at += 1;
                value
            }
            Reader::Steps(reader) => (reader.next_at < reader.steps.len).then(|| reader.read()),
        }
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        let left = match self {
            Reader::Plain { values, next_at } => values.len().saturating_sub(*next_at),
            Reader::Steps(reader) => reader.steps.len - reader.next_at,
        };
        (left, Some(left))
    }
}

pub struct StepReader<'a> {
    steps: &'a Steps,
    at: usize,
    before: i32,
    next_at: usize,
}

impl StepReader<'_> {
    fn at(&mut self, at: usize) -> i32 {
        assert!(at < self.steps.len, "position {at} is past the end");
        if at < self.next_at || at / BLOCK > self.next_at / BLOCK {
            *self = self.steps.reader_at(at / BLOCK);
        }
        while self.next_at < at {
            self.read();
        }
        self.read()
    }

    // Every step is followed by at least seven bytes, the last ones padding.
    fn read(&mut self) -> i32 {
        let mut bytes = [0u8; 8];
        bytes.copy_from_slice(&self.steps.steps[self.at..self.at + 8]);
        let word = u64::from_le_bytes(bytes);
        let len = (!word & 0x80_8080_8080).trailing_zeros() as usize / 8 + 1;
        self.at += len;
        let word = word & (u64::MAX >> (64 - 8 * len));
        let zigzag = ((word & 0x7f)
            | (word >> 1 & 0x3f80)
            | (word >> 2 & 0x1f_c000)
            | (word >> 3 & 0xfe0_0000)
            | (word >> 4 & 0xf000_0000)) as u32;
        let step = ((zigzag >> 1) as i32) ^ -((zigzag & 1) as i32);
        self.before = self.before.wrapping_add(step);
        self.next_at += 1;
        self.before
    }
}

#[cfg(test)]
mod tests {
    use super::{BLOCK, Packed, Steps, steps_len};
    use crate::testing::Random;
    use crate::util::bytes::HeapBytes;
    use crate::util::bytes::arc_slice_bytes;

    fn values(random: &mut Random, len: usize, spread: u64) -> Vec<i32> {
        let edges = [i32::MIN, -1, 0, 1, i32::MAX];
        let mut at = 0i32;
        (0..len)
            .map(|index| match random.below(8) {
                0 => edges[index % edges.len()],
                1 => random.below(u64::from(u32::MAX)) as i32,
                _ => {
                    at = at.wrapping_add(random.below(spread) as i32 - (spread / 2) as i32);
                    at
                }
            })
            .collect()
    }

    #[test]
    fn reads_back_what_it_packs() {
        let mut random = Random(0x9e37_79b9_7f4a_7c15);
        for len in [0, 1, 2, BLOCK - 1, BLOCK, BLOCK + 1, 5 * BLOCK + 3] {
            for spread in [2, 64, 1 << 20] {
                let values = values(&mut random, len, spread);
                let packed = Packed::new(&values);
                assert_eq!(packed.len(), len);
                assert_eq!(packed.iter().collect::<Vec<_>>(), values);
                if let Packed::Steps(steps) = &packed {
                    let size = steps_len(&values);
                    assert_eq!(Steps::heap_bytes_for(len, size), steps.heap_bytes());
                }
                let rising: Vec<usize> = (0..len).filter(|_| random.below(3) == 0).collect();
                let any: Vec<usize> = (0..len).map(|_| random.index(len)).collect();
                for positions in [rising, any] {
                    let mut reader = packed.iter();
                    let read: Vec<i32> = positions.iter().map(|&at| reader.at(at)).collect();
                    let expected: Vec<i32> = positions.iter().map(|&at| values[at]).collect();
                    assert_eq!(read, expected);
                }
            }
        }
    }

    #[test]
    fn keeps_the_smaller_form() {
        let near: Vec<i32> = (0..1000).collect();
        let far: Vec<i32> = (0..1000)
            .map(|at: i32| at.wrapping_mul(-1_640_531_527))
            .collect();
        for values in [Vec::new(), vec![7], near.clone(), far] {
            assert!(Packed::new(&values).bytes() <= arc_slice_bytes(&values));
        }
        assert!(Packed::new(&near).bytes() < arc_slice_bytes(&near));
    }
}
