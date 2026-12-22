const WORD_CHARACTER = '[\\p{L}\\p{M}\\p{N}_]'

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function createExactMatcher(term: string): (value: unknown) => boolean {
  const regexes = term
    .trim()
    .split(/\s+/)
    .map((word) => new RegExp(`(?:^|(?!${WORD_CHARACTER})[^])${escapeRegex(word)}(?!${WORD_CHARACTER})`, 'u'))

  return (value) => {
    const texts = (Array.isArray(value) ? value : [value]).filter((text) => typeof text === 'string')
    return texts.length > 0 && regexes.every((regex) => texts.some((text) => regex.test(text)))
  }
}
