export class GraphRecordError extends Error {
  constructor(
    readonly rule: string,
    message: string,
  ) {
    super(message)
  }
}

export class GraphSpecError extends Error {}

/** A host limit on reading overlays, not a rule of the spec, that a read went past. */
export class GraphBudgetError extends Error {
  constructor(
    readonly budget: 'treeBudget' | 'itemBudget',
    readonly limit: number,
  ) {
    super(
      budget === 'treeBudget'
        ? `The subject trees take more than the host's ${budget} of ${limit}`
        : `The values as read hold more than the host's ${budget} of ${limit} items`,
    )
  }
}

/** A document's text that is not I-JSON (RFC 7493). */
export class GraphTextError extends Error {}

// Takes the call itself, which may refuse before it gives a promise.
export async function engineCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (error) {
    throw engineError(error, (rule, message) => new GraphRecordError(rule, message))
  }
}

// An engine refusal's first line is `<kind>:<rule>`; `other` reads the
// kinds other than `record`, `text`, `spec`, `type` and `budget`.
export function engineError(
  error: unknown,
  refuse: (rule: string, message: string) => Error,
  other: (kind: string, rule: string | undefined, message: string) => Error | undefined = () => undefined,
): unknown {
  // napi gives the engine's errors their status as `code`; a failed `require`
  // of the engine, or a host's error, may span lines too.
  if (!(error instanceof Error) || !('code' in error) || error.code !== 'GenericFailure') {
    return error
  }
  const split = error.message.indexOf('\n')
  if (split < 0) {
    return error
  }
  const [kind = '', rule] = error.message.slice(0, split).split(':')
  const message = error.message.slice(split + 1)
  if (kind === 'record' && rule !== undefined) {
    return refuse(rule, message)
  }
  if (kind === 'text') {
    return new GraphTextError(message)
  }
  if (kind === 'spec') {
    return new GraphSpecError(message)
  }
  if (kind === 'type') {
    return new TypeError(message)
  }
  if (kind === 'budget' && (rule === 'treeBudget' || rule === 'itemBudget')) {
    return new GraphBudgetError(rule, Number(message))
  }
  return other(kind, rule, message) ?? new Error(message)
}
