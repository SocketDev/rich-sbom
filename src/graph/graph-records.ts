import type { GraphForm, GraphKind } from './graph-spec.js'

export type GraphRecord = {
  readonly kind: GraphKind
  readonly form: GraphForm
  readonly strings: readonly (string | undefined)[]
  // One list per slot of the form, its targets as the record gives them.
  readonly lists: readonly (readonly number[])[]
}

export type GraphRecordReader = {
  readonly kind: string
  readonly form: string
  string(column: number): string
  optionalString(column: number): string | undefined
  one(slot: number): number
  optional(slot: number): number | undefined
  list(slot: number): number[]
}

export function graphRecordReader({
  kind,
  form,
  strings,
  lists,
}: GraphRecord): GraphRecordReader {
  return {
    kind: kind.name,
    form: form.name,
    string: column => strings[column] ?? '',
    optionalString: column => strings[column],
    one: slot => lists[slot]?.[0] ?? -1,
    optional: slot => lists[slot]?.[0],
    list: slot => [...(lists[slot] ?? [])],
  }
}
