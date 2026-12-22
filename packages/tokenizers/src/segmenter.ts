import type { DefaultTokenizer, DefaultTokenizerConfig } from 'zbsearch'
import { tokenizer as defaultTokenizer } from 'zbsearch/components'

export type SegmenterTokenizerConfig<Language extends string> = Omit<DefaultTokenizerConfig, 'language'> & {
  language?: Language
}

export function createSegmenterTokenizer<Language extends string>(
  locale: string,
  language: Language,
  config: SegmenterTokenizerConfig<Language> = {}
): DefaultTokenizer {
  const segmenter = new Intl.Segmenter(locale, { granularity: 'word' })
  const tokenizer = defaultTokenizer.createTokenizer({ ...config, language: 'multilingual' })

  tokenizer.language = (config.language ?? language) as DefaultTokenizer['language']
  tokenizer.tokenize = (input: string, _language?: string, prop: string = '', withCache: boolean = true): string[] => {
    if (typeof input !== 'string') {
      return [input]
    }

    const words = tokenizer.tokenizeSkipProperties.has(prop)
      ? [input]
      : Array.from(segmenter.segment(input))
          .filter(({ isWordLike }) => isWordLike)
          .map(({ segment }) => segment.toLowerCase())

    const tokens = words.map((word) => tokenizer.normalizeToken(prop, word, withCache)).filter(Boolean)

    return tokenizer.allowDuplicates ? tokens : Array.from(new Set(tokens))
  }

  return tokenizer
}
