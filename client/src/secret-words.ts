import { wordlist } from '@scure/bip39/wordlists/english.js'

// Each independent word adds 11 random bits. Seven give 77 bits, twelve give 132.
export function wordSecret(count: 7 | 12 = 7) {
  const picks = crypto.getRandomValues(new Uint16Array(count))
  // 65536 is a multiple of 2048, so every word is equally likely.
  return Array.from(picks, (n) => wordlist[n % wordlist.length]).join('-')
}
