import { describe, expect, it } from 'vitest'
import { create, insertMultiple, search } from 'zbsearch'
import { createTokenizer as createJapanese } from '../src/japanese.js'
import { createTokenizer as createKorean } from '../src/korean.js'
import { createTokenizer as createMandarin } from '../src/mandarin.js'

describe.each([
  ['japanese', createJapanese, '東京', '大阪'],
  ['korean', createKorean, '서울', '부산'],
  ['mandarin', createMandarin, '北京', '上海']
])('%s tokenizer options', (language, createTokenizer: (config?: any) => any, first, second) => {
  const text = `${first} ${second} ${first}`

  it('should keep repeated words, unless allowDuplicates is false', () => {
    expect(createTokenizer().tokenize(text)).toEqual([first, second, first])
    expect(createTokenizer({ allowDuplicates: true }).tokenize(text)).toEqual([first, second, first])
    expect(createTokenizer({ allowDuplicates: false }).tokenize(text)).toEqual([first, second])
  })

  it('should not split the properties in tokenizeSkipProperties', () => {
    const tokenizer = createTokenizer({ tokenizeSkipProperties: ['code'] })

    expect(tokenizer.tokenize(text, undefined, 'code')).toEqual([text])
    expect(tokenizer.tokenize(text, undefined, 'title')).toEqual([first, second, first])
    expect(tokenizer.tokenize('', undefined, 'code')).toEqual([])
  })

  it('should remove stop words', () => {
    expect(createTokenizer({ stopWords: [first] }).tokenize(text)).toEqual([second])
    expect(createTokenizer({ stopWords: () => [second, 'the'] }).tokenize(`The ${text}`)).toEqual([first, first])
    expect(createTokenizer({ stopWords: false }).tokenize(text)).toEqual([first, second, first])
    expect(() => createTokenizer({ stopWords: [1] })).toThrow()
  })

  it('should apply a stemmer, except to the properties in stemmerSkipProperties', () => {
    const tokenizer = createTokenizer({ stemmer: (word: string) => word.slice(0, 1), stemmerSkipProperties: ['code'] })

    expect(tokenizer.tokenize(first, undefined, 'title')).toEqual([first[0]])
    expect(tokenizer.tokenize(first, undefined, 'code')).toEqual([first])
  })

  it('should normalize case and accents', () => {
    expect(createTokenizer().tokenize(`React ${first} Café`)).toEqual(['react', first, 'cafe'])
  })

  it('should keep its language and leave the config alone', () => {
    const config = { allowDuplicates: false }

    expect(createTokenizer(config).language).toBe(language)
    expect(createTokenizer({ language }).language).toBe(language)
    expect(config).toEqual({ allowDuplicates: false })
  })

  it('should find words regardless of case, and rank by frequency', () => {
    const db = create({ schema: { text: 'string' } as const, components: { tokenizer: createTokenizer() } })
    insertMultiple(db, [
      { id: 'once', text: `React ${first} ${second} ${second}` },
      { id: 'twice', text: `React ${first} ${first} ${second}` }
    ])

    const ids = (term: string) => (search(db, { term }) as any).hits.map(({ id }: { id: string }) => id)
    expect(ids('react').sort()).toEqual(['once', 'twice'])
    expect(ids('REACT').sort()).toEqual(['once', 'twice'])
    expect(ids(first)).toEqual(['twice', 'once'])
  })
})
