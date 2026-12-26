import type { ZxcvbnFactory } from '@zxcvbn-ts/core'

/** Ratings guide the room creator. Any nonempty secret is allowed. */
export type Strength = 'weak' | 'fair' | 'good' | 'strong'

let estimator: Promise<ZxcvbnFactory> | null = null

/**
 * Loads zxcvbn with its common password, English and German dictionaries the first time a secret
 * is typed, so opening the page does not download them.
 */
function load() {
  estimator ??= Promise.all([
    import('@zxcvbn-ts/core'),
    import('@zxcvbn-ts/language-common'),
    import('@zxcvbn-ts/language-en'),
    import('@zxcvbn-ts/language-de'),
  ]).then(([core, common, en, de]) => new core.ZxcvbnFactory({
    graphs: common.adjacencyGraphs,
    dictionary: { ...common.dictionary, ...en.dictionary, ...de.dictionary },
    translations: en.translations,
    maxLength: 128,
  }))
  estimator.catch(() => { estimator = null })
  return estimator
}

/**
 * Rates a custom secret after applying the same normalization as the key derivation worker.
 */
export async function secretStrength(secret: string): Promise<Strength> {
  const normalized = secret.normalize('NFC')
  if (Array.from(normalized).length < 16) return 'weak'
  const { score } = (await load()).check(normalized)
  return score <= 1 ? 'weak' : score === 2 ? 'fair' : score === 3 ? 'good' : 'strong'
}
