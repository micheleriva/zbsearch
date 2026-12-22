import type { DefaultTokenizer } from 'zbsearch'
import { createSegmenterTokenizer, type SegmenterTokenizerConfig } from './segmenter.js'

export function createTokenizer(config?: SegmenterTokenizerConfig<'mandarin'>): DefaultTokenizer {
  return createSegmenterTokenizer('zh-CN', 'mandarin', config)
}
