import {
  canonicalJsonKnowing,
  canonicalJsonOfIJson,
  type KnownTexts,
} from '../util/canonical-json.js'

// A value is not changed once held or read, so an object's text is kept for
// as long as what holds or reads it.
export class GraphValueTexts {
  constructor(
    private readonly texts = new WeakMap<object, string>(),
    private readonly json: (value: unknown, known: KnownTexts) => string = canonicalJsonKnowing,
  ) {}

  // Documents are found I-JSON before they are read.
  reading(): GraphValueTexts {
    return new GraphValueTexts(this.texts, canonicalJsonOfIJson)
  }

  readonly known = (value: object): string | undefined => this.texts.get(value)

  readonly text = (value: unknown): string => {
    if (typeof value !== 'object' || value === null) {
      return this.json(value, this.known)
    }
    let text = this.known(value)
    if (text === undefined) {
      text = this.json(value, this.known)
      this.texts.set(value, text)
    }
    return text
  }

  // A repeatable subject's values are read again, their list only once.
  readonly listText = (value: unknown): string => {
    if (!Array.isArray(value)) {
      return this.text(value)
    }
    const elements: unknown[] = value
    return `[${Array.from(elements, this.text).join(',')}]`
  }

  keep(value: object, text: string): void {
    this.texts.set(value, text)
  }
}
