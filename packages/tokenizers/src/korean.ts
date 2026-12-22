import type { DefaultTokenizer } from 'zbsearch'
import { createSegmenterTokenizer, type SegmenterTokenizerConfig } from './segmenter.js'

export function createTokenizer(config?: SegmenterTokenizerConfig<'korean'>): DefaultTokenizer {
  return createSegmenterTokenizer('ko', 'korean', config)
}
