import type { DefaultTokenizer } from 'zbsearch'
import { createSegmenterTokenizer, type SegmenterTokenizerConfig } from './segmenter.js'

export function createTokenizer(config?: SegmenterTokenizerConfig<'japanese'>): DefaultTokenizer {
  return createSegmenterTokenizer('ja', 'japanese', config)
}
