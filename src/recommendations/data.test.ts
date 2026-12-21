import { describe, expect, it } from 'vitest'
import locations from '../../recommendations/location-cases.json'
import { exportMetadata } from './data'

const now = 1_800_000_000_000

function exportedOverview(overview: string) {
  const exported = exportMetadata([{
    queryKey: ['itemsRow', 'viewer', 'trending'],
    state: {
      status: 'success',
      dataUpdatedAt: now,
      isInvalidated: false,
      data: [{ Id: '1'.repeat(32), Name: 'Synthetic title', Type: 'Movie', Overview: overview }],
    },
  }], 'viewer', '0'.repeat(32), now)
  return exported?.items[0].overview
}

describe('offline metadata location checks', () => {
  it.each(locations.blocked)('omits filesystem locations in %s', (overview) => {
    expect(exportedOverview(overview)).toBe('')
  })

  it.each(locations.allowed)('keeps ordinary prose in %s', (overview) => {
    expect(exportedOverview(overview)).toBe(overview)
  })
})
