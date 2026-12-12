import type { JsonValue } from '../util/canonical-json.js'

/** A value type as a registry declares it (§8): members and alternatives by name, a named type with its value. */
export type GraphTypeDeclaration =
  | { readonly type: 'string' | 'hex' | 'natural' | 'true' | 'boolean' | 'json' }
  | { readonly type: 'enum'; readonly values: readonly string[] }
  | { readonly type: 'map'; readonly values: GraphTypeDeclaration }
  | { readonly type: 'list'; readonly items: GraphTypeDeclaration }
  | { readonly type: 'union'; readonly alternatives: { readonly [name: string]: GraphTypeDeclaration } }
  | {
      readonly type: 'object'
      readonly properties: { readonly [name: string]: GraphTypeDeclaration }
      readonly required?: readonly string[]
    }
  | { readonly type: 'ref' | 'shared'; readonly name: string; readonly value: GraphTypeDeclaration }

export type GraphEntryDeclaration<Subject extends string = string> =
  | {
      readonly subject: Subject
      readonly repeatable: boolean
      readonly written?: boolean
      readonly value: GraphTypeDeclaration
    }
  | { readonly shared: true; readonly value: GraphTypeDeclaration }

export type GraphRegistryDeclaration<Subject extends string = string> = {
  readonly [name: string]: GraphEntryDeclaration<Subject>
}

type Flat<T> = { [K in keyof T]: T[K] }

type RequiredOf<T> = T extends { readonly required: readonly (infer Name)[] } ? Name : never

type ObjectValue<Properties, Required> = Flat<
  { [K in keyof Properties as K extends Required ? K : never]: GraphDeclaredValue<Properties[K]> } & {
    [K in keyof Properties as K extends Required ? never : K]?: GraphDeclaredValue<Properties[K]>
  }
>

type ScalarValue = {
  readonly string: string
  readonly hex: string
  readonly natural: number
  readonly true: true
  readonly boolean: boolean
  readonly json: JsonValue
}

/** The values the declared type `T` accepts. */
export type GraphDeclaredValue<T> = T extends { readonly type: infer Kind extends keyof ScalarValue }
  ? ScalarValue[Kind]
  : T extends { readonly type: 'enum'; readonly values: readonly (infer Value)[] }
    ? Value
    : T extends { readonly type: 'map'; readonly values: infer Values }
      ? Readonly<Record<string, GraphDeclaredValue<Values>>>
      : T extends { readonly type: 'list'; readonly items: infer Items }
        ? readonly GraphDeclaredValue<Items>[]
        : T extends { readonly type: 'union'; readonly alternatives: infer Alternatives }
          ? { [K in keyof Alternatives]: GraphDeclaredValue<Alternatives[K]> }[keyof Alternatives]
          : T extends { readonly type: 'object'; readonly properties: infer Properties }
            ? ObjectValue<Properties, RequiredOf<T>>
            : T extends { readonly type: 'ref' | 'shared'; readonly value: infer Value }
              ? GraphDeclaredValue<Value>
              : never

/** Each declared overlay's and shared type's value, by name. */
export type GraphRegistryValues<R> = {
  -readonly [Name in keyof R]: R[Name] extends { readonly value: infer T } ? GraphDeclaredValue<T> : never
}

/** `type`, its literal types kept, to name a type several declarations use. */
export function graphTypeDeclaration<const T extends GraphTypeDeclaration>(type: T): T {
  return type
}

/** `registry`, its literal types kept, to compose with other declarations. */
export function graphRegistryDeclaration<const R extends GraphRegistryDeclaration>(registry: R): R {
  return registry
}
