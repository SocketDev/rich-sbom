/** Each list's start in the lists laid end to end, and one past the last. */
export function listStarts(lists: readonly (readonly number[])[]): Uint32Array {
  const starts = new Uint32Array(lists.length + 1)
  for (const [at, list] of lists.entries()) {
    starts[at + 1] = (starts[at] ?? 0) + list.length
  }
  return starts
}

export function flatLists(lists: readonly (readonly number[])[], starts = listStarts(lists)): Uint32Array {
  const values = new Uint32Array(starts[lists.length] ?? 0)
  for (const [at, list] of lists.entries()) {
    values.set(list, starts[at])
  }
  return values
}

export function splitLists(starts: Uint32Array, values: Int32Array | Uint32Array): number[][] {
  return Array.from({ length: starts.length - 1 }, (_, at) => Array.from(values.subarray(starts[at], starts[at + 1])))
}
