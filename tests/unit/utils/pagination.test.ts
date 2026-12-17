import {
  buildPaginationMeta,
  getPaginationParams,
  paginationSchema,
  parseLimitOffsetParams,
  parsePageParam,
  toNonNegativeInteger,
} from '../../../src/utils/pagination'

describe('pagination helpers', () => {
  it('uses bounded defaults and computes an offset', () => {
    expect(getPaginationParams({})).toEqual({ page: 1, limit: 20, skip: 0 })
    expect(getPaginationParams({ page: '3', limit: '25' })).toEqual({
      page: 3,
      limit: 25,
      skip: 50,
    })
  })

  it('rejects out-of-range pagination requests', () => {
    expect(paginationSchema.safeParse({ page: '0' }).success).toBe(false)
    expect(paginationSchema.safeParse({ limit: '51' }).success).toBe(false)
  })

  it('returns stable metadata for empty and populated pages', () => {
    expect(buildPaginationMeta(1, 20, 0)).toEqual({
      page: 1,
      limit: 20,
      total: 0,
      totalPages: 0,
      hasNext: false,
      hasPrevious: false,
    })
    expect(buildPaginationMeta(2, 10, 25)).toEqual({
      page: 2,
      limit: 10,
      total: 25,
      totalPages: 3,
      hasNext: true,
      hasPrevious: true,
    })
  })
})

describe('admin limit/offset parsing (#992)', () => {
  it('toNonNegativeInteger accepts only safe non-negative integers', () => {
    expect(toNonNegativeInteger('0')).toBe(0)
    expect(toNonNegativeInteger('25')).toBe(25)
    expect(toNonNegativeInteger(10)).toBe(10)
    expect(toNonNegativeInteger('-1')).toBeNull()
    expect(toNonNegativeInteger('-0')).toBeNull()
    expect(toNonNegativeInteger('10.5')).toBeNull()
    expect(toNonNegativeInteger('10abc')).toBeNull()
    expect(toNonNegativeInteger('abc')).toBeNull()
    expect(toNonNegativeInteger('')).toBeNull()
    expect(toNonNegativeInteger('1e3')).toBeNull()
    expect(toNonNegativeInteger(Number.MAX_SAFE_INTEGER + 1)).toBeNull()
    expect(toNonNegativeInteger('99999999999999999999')).toBeNull()
    expect(toNonNegativeInteger(undefined)).toBeNull()
    expect(toNonNegativeInteger(null)).toBeNull()
    expect(toNonNegativeInteger(NaN)).toBeNull()
    expect(toNonNegativeInteger(Infinity)).toBeNull()
    expect(toNonNegativeInteger(-3)).toBeNull()
    expect(toNonNegativeInteger(2.5)).toBeNull()
  })

  it('parseLimitOffsetParams applies defaults for missing or malformed input', () => {
    expect(parseLimitOffsetParams({})).toEqual({ limit: 50, offset: 0 })
    expect(parseLimitOffsetParams({ limit: 'abc', offset: '-4' })).toEqual({
      limit: 50,
      offset: 0,
    })
    expect(parseLimitOffsetParams({ limit: '10.5' })).toEqual({
      limit: 50,
      offset: 0,
    })
  })

  it('parseLimitOffsetParams enforces the hard max limit and non-negative offset', () => {
    expect(parseLimitOffsetParams({ limit: '999999', offset: '12' })).toEqual({
      limit: 500,
      offset: 12,
    })
    expect(
      parseLimitOffsetParams(
        { limit: '0', offset: '0' },
        { defaultLimit: 10, maxLimit: 50 }
      )
    ).toEqual({ limit: 1, offset: 0 })
    expect(
      parseLimitOffsetParams(
        { limit: '5000' },
        { defaultLimit: 10, maxLimit: 50 }
      )
    ).toEqual({ limit: 50, offset: 0 })
  })

  it('parsePageParam falls back on malformed input and clamps to >= 1', () => {
    expect(parsePageParam(undefined)).toBe(1)
    expect(parsePageParam('abc')).toBe(1)
    expect(parsePageParam('-2')).toBe(1)
    expect(parsePageParam('0')).toBe(1)
    expect(parsePageParam('3')).toBe(3)
  })
})
