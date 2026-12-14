import { describe, expect, it } from 'vitest'
import { isComplexHybridTask } from '../server/hybrid/policy'

describe('hybrid task routing', () => {
  it('keeps a short numeric comparison local while routing a multi-criteria comparison to cloud', () => {
    expect(isComplexHybridTask('Сравни числа 9 и 4: какое больше? Ответь одним числом.')).toBe(false)
    expect(isComplexHybridTask('Сравни локальный, облачный и гибридный чат по приватности, работе без интернета, качеству ответов и стоимости. Для каждого укажи подходящий сценарий использования.')).toBe(true)
  })
})
