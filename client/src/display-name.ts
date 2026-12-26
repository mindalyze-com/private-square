const NAME_KEY = 'private-square/display-name'

export function cleanDisplayName(value: string) {
  return Array.from(value.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, '').normalize('NFC').trim())
    .slice(0, 32).join('').trim()
}

export function savedDisplayName() {
  try {
    return cleanDisplayName(localStorage.getItem(NAME_KEY) ?? '')
  } catch {
    return ''
  }
}

export function saveDisplayName(value: string) {
  try {
    const name = cleanDisplayName(value)
    if (name) localStorage.setItem(NAME_KEY, name)
    else localStorage.removeItem(NAME_KEY)
  } catch {
    // The name can still be used in this room.
  }
}

export function displayName(names: ReadonlyMap<string, string>, member: string) {
  const code = member.slice(-6)
  const name = names.get(member)
  return name ? name + ' · ' + code : 'Guest ' + code
}
