use std::collections::{HashMap, HashSet};
use std::mem::{align_of, size_of};
use std::sync::Arc;

// An allocator may keep a shrunk block whole, so a list is copied to fit.
pub fn exact<T: Copy>(list: &mut Vec<T>) {
    if list.capacity() > list.len() {
        *list = list.to_vec();
    }
}

/// Bytes a value holds on the heap, as its allocations size them.
///
/// `Arc` has no impl: a shared allocation is counted once, by whoever shares it.
pub trait HeapBytes {
    /// No heap of its own, so a collection of it is sized by capacity alone.
    const FLAT: bool = false;

    fn heap_bytes(&self) -> usize;
}

macro_rules! flat {
    ($($flat:ty),*) => {
        $(impl $crate::util::bytes::HeapBytes for $flat {
            const FLAT: bool = true;

            fn heap_bytes(&self) -> usize {
                0
            }
        })*
    };
}
pub(crate) use flat;

flat!(
    bool, u8, u16, u32, u64, usize, i8, i16, i32, i64, isize, f32, f64
);

impl<A: HeapBytes, B: HeapBytes> HeapBytes for (A, B) {
    const FLAT: bool = A::FLAT && B::FLAT;

    fn heap_bytes(&self) -> usize {
        self.0.heap_bytes() + self.1.heap_bytes()
    }
}

impl<A: HeapBytes, B: HeapBytes, C: HeapBytes> HeapBytes for (A, B, C) {
    const FLAT: bool = A::FLAT && B::FLAT && C::FLAT;

    fn heap_bytes(&self) -> usize {
        self.0.heap_bytes() + self.1.heap_bytes() + self.2.heap_bytes()
    }
}

impl<T: HeapBytes> HeapBytes for Option<T> {
    const FLAT: bool = T::FLAT;

    fn heap_bytes(&self) -> usize {
        self.as_ref().map_or(0, HeapBytes::heap_bytes)
    }
}

impl HeapBytes for String {
    fn heap_bytes(&self) -> usize {
        self.capacity()
    }
}

fn each<'a, T: HeapBytes + 'a>(items: impl Iterator<Item = &'a T>) -> usize {
    if T::FLAT {
        0
    } else {
        items.map(HeapBytes::heap_bytes).sum()
    }
}

impl<T: HeapBytes> HeapBytes for Vec<T> {
    fn heap_bytes(&self) -> usize {
        self.capacity() * size_of::<T>() + each(self.iter())
    }
}

impl<T: HeapBytes> HeapBytes for Box<[T]> {
    fn heap_bytes(&self) -> usize {
        self.len() * size_of::<T>() + each(self.iter())
    }
}

/// The bytes of an `Arc`'s allocation of a `T`, its counts included.
pub fn arc_bytes<T>() -> usize {
    arc_allocation(size_of::<T>(), align_of::<T>())
}

fn arc_allocation(size: usize, align: usize) -> usize {
    let counts = (2 * size_of::<usize>()).next_multiple_of(align);
    (counts + size).next_multiple_of(align.max(align_of::<usize>()))
}

/// The bytes of a shared value's allocation and what it holds.
pub fn shared_bytes<T: HeapBytes>(value: &Arc<T>) -> usize {
    arc_bytes::<T>() + value.heap_bytes()
}

/// The bytes of an `Arc`'s allocation of a slice, its counts included.
pub fn arc_slice_bytes<T>(slice: &[T]) -> usize {
    arc_allocation(size_of_val(slice), align_of::<T>())
}

// The control bytes hashbrown reads a group at a time past its last bucket.
const GROUP_WIDTH: usize = if cfg!(all(
    target_feature = "sse2",
    any(target_arch = "x86", target_arch = "x86_64")
)) {
    16
} else {
    8
};

/// The bytes of hashbrown's table for `capacity` entries of `T`: its buckets,
/// then a control byte per bucket and a group more.
pub fn table_bytes<T>(capacity: usize) -> usize {
    if capacity == 0 {
        return 0;
    }
    let buckets = if capacity < 8 {
        capacity + 1
    } else {
        capacity / 7 * 8
    };
    let align = align_of::<T>().max(GROUP_WIDTH);
    (buckets * size_of::<T>()).next_multiple_of(align) + buckets + GROUP_WIDTH
}

/// The bytes of a table built for `entries` entries at once.
pub fn table_bytes_for<T>(entries: usize) -> usize {
    grown_table(0, 0, entries).map_or(0, table_bytes::<T>)
}

/// The capacity hashbrown grows a table of `len` entries in `capacity` to
/// for `more` entries more, or none if they fit: buckets for the larger of
/// what is asked and one more than it holds, a power of two holding 7
/// entries per 8 from 8 buckets on. Exact for entries of 4 bytes or more in
/// a table nothing was removed from; past that, [`crate::work::Ticket::room`]
/// counts the excess once it is made.
pub fn grown_table(len: usize, capacity: usize, more: usize) -> Option<usize> {
    let need = len.checked_add(more).expect("a table within memory");
    if need <= capacity {
        return None;
    }
    let asked = need.max(capacity + 1);
    let buckets = match asked {
        0..4 => 4,
        4..8 => 8,
        _ => (asked * 8 / 7).next_power_of_two(),
    };
    Some(if buckets < 8 {
        buckets - 1
    } else {
        buckets / 8 * 7
    })
}

impl<K: HeapBytes, V: HeapBytes, S> HeapBytes for HashMap<K, V, S> {
    fn heap_bytes(&self) -> usize {
        table_bytes::<(K, V)>(self.capacity()) + each(self.keys()) + each(self.values())
    }
}

impl<T: HeapBytes, S> HeapBytes for HashSet<T, S> {
    fn heap_bytes(&self) -> usize {
        table_bytes::<T>(self.capacity()) + each(self.iter())
    }
}

impl HeapBytes for serde_json::Value {
    fn heap_bytes(&self) -> usize {
        match self {
            serde_json::Value::String(text) => text.capacity(),
            serde_json::Value::Array(items) => items.heap_bytes(),
            serde_json::Value::Object(members) => {
                btree_bytes::<String, serde_json::Value>(members.len())
                    + members
                        .iter()
                        .map(|(key, value)| key.heap_bytes() + value.heap_bytes())
                        .sum::<usize>()
            }
            serde_json::Value::Null | serde_json::Value::Bool(_) | serde_json::Value::Number(_) => {
                0
            }
        }
    }
}

// At most what std's B-tree allocates for `len` entries: a node holds its
// parent, index and length and 11 entries, a branch 12 edges more, and a node
// below the root at least 5 entries.
fn btree_bytes<K, V>(len: usize) -> usize {
    let leaf = (size_of::<usize>() + 2 * size_of::<u16>() + 11 * (size_of::<K>() + size_of::<V>()))
        .next_multiple_of(
            align_of::<usize>()
                .max(align_of::<K>())
                .max(align_of::<V>()),
        );
    match len {
        0 => 0,
        1..=11 => leaf,
        _ => (1 + (len - 1) / 5) * (leaf + 12 * size_of::<usize>()),
    }
}

#[cfg(test)]
mod tests {
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::cell::Cell;
    use std::sync::Arc;

    use rustc_hash::{FxHashMap, FxHashSet};

    use super::{HeapBytes, arc_bytes, arc_slice_bytes};
    use crate::util::packed::Packed;

    struct Counting;

    thread_local! {
        static LIVE: Cell<isize> = const { Cell::new(0) };
    }

    // SAFETY: forwards to the system allocator, counting the bytes it hands out.
    unsafe impl GlobalAlloc for Counting {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            LIVE.with(|live| live.set(live.get() + layout.size() as isize));
            unsafe { System.alloc(layout) }
        }

        unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
            LIVE.with(|live| live.set(live.get() - layout.size() as isize));
            unsafe { System.dealloc(at, layout) }
        }

        unsafe fn realloc(&self, at: *mut u8, layout: Layout, size: usize) -> *mut u8 {
            LIVE.with(|live| live.set(live.get() + size as isize - layout.size() as isize));
            unsafe { System.realloc(at, layout, size) }
        }
    }

    #[global_allocator]
    static ALLOCATOR: Counting = Counting;

    fn allocated<T>(build: impl FnOnce() -> T) -> (T, usize) {
        let before = LIVE.with(Cell::get);
        let value = build();
        let after = LIVE.with(Cell::get);
        (value, (after - before) as usize)
    }

    fn sized_as_allocated<T: HeapBytes>(build: impl FnOnce() -> T) {
        let (value, bytes) = allocated(build);
        assert_eq!(value.heap_bytes(), bytes);
    }

    #[test]
    fn sizes_what_it_allocates() {
        for count in [0, 1, 3, 4, 7, 8, 13, 100, 1000] {
            sized_as_allocated(|| (0..count).collect::<Vec<i32>>());
            sized_as_allocated(|| {
                (0..count)
                    .map(|at| (0..at % 5).collect::<Vec<i32>>())
                    .collect::<Vec<_>>()
            });
            sized_as_allocated(|| (0..count).collect::<FxHashSet<i32>>());
            sized_as_allocated(|| {
                (0..count)
                    .map(|at| (at, at as f64))
                    .collect::<FxHashMap<i32, f64>>()
            });
            sized_as_allocated(|| {
                (0..count)
                    .map(|at| (at, vec![at; at as usize % 4]))
                    .collect::<FxHashMap<i32, Vec<i32>>>()
            });
            sized_as_allocated(|| {
                (0..count)
                    .map(|at| (at as u8, at.to_string()))
                    .collect::<Vec<(u8, String)>>()
            });
            let (list, bytes) = allocated(|| (0..count).collect::<Arc<[i32]>>());
            assert_eq!(arc_slice_bytes(&list), bytes);
            for values in [
                (0..count).collect::<Vec<i32>>(),
                (0..count)
                    .map(|at| at.wrapping_mul(-1_640_531_527))
                    .collect(),
            ] {
                let (packed, bytes) = allocated(|| Packed::new(&values));
                assert_eq!(packed.bytes(), bytes);
            }
        }
        for count in [0, 1, 11, 12, 100, 1000] {
            let (json, bytes) = allocated(|| {
                let members = (0..count).map(|at| (format!("k{at}"), serde_json::json!([at])));
                serde_json::Value::Object(members.collect())
            });
            assert!(json.heap_bytes() >= bytes && json.heap_bytes() <= 2 * bytes.max(1));
        }
        assert_eq!(allocated(|| Arc::new([0u8; 3])).1, arc_bytes::<[u8; 3]>());
        assert_eq!(allocated(|| Arc::new(0u128)).1, arc_bytes::<u128>());
    }
}
