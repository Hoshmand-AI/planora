import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { compactSchedule, expandSchedule } from './schedule-compact'
import { streamed, streamedJson } from './server/stream-response'

const uuid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
const full = {
  schedule: { id: 's', name: 'P' }, metrics: { totalActivities: 3 },
  activities: [1, 2, 3].map(i => ({ id: uuid(i), scheduleId: 's', activityId: `A${i}`, duration: i, actualStart: i === 1 ? '2026-01-01' : null, constraint2Type: null, ...(i === 2 ? { extra: 'x' } : {}) })),
  relationships: [{ id: 'r1', scheduleId: 's', predecessorId: uuid(1), successorId: uuid(2), type: 'FS', lag: 0, driving: true, order: 1 }, { id: 'r2', scheduleId: 's', predecessorId: uuid(2), successorId: 'gone', type: 'SS', lag: 1.5, driving: null, order: undefined }],
}

describe('the compact whole-schedule answer', () => {
  it('expands to exactly the default answer', () => {
    const wire = (x: unknown) => JSON.parse(JSON.stringify(x))
    expect(expandSchedule(wire(compactSchedule(full)))).toEqual(wire(full))
    expect(expandSchedule(wire(full))).toEqual(wire(full))
    expect(expandSchedule(wire(compactSchedule({ ...full, activities: [], relationships: [] })))).toMatchObject({ activities: [], relationships: [] })
  })
  it('one activity, whose values are all shared, is still one activity', () => {
    const one = { activities: [full.activities[0]], relationships: [] }
    expect(expandSchedule(JSON.parse(JSON.stringify(compactSchedule(one)))).activities).toEqual(one.activities)
  })
})

describe('large answers', () => {
  it('are sent in pieces, with the same bytes and headers and no announced length', async () => {
    const body = Buffer.alloc(5_000_000, 'ab')
    const res = streamed(body, { headers: { 'Content-Type': 'application/zip' } })
    expect([res.headers.get('content-type'), res.headers.get('content-length')]).toEqual(['application/zip', null])
    const sizes: number[] = []
    for (const r = res.clone().body!.getReader(); ;) { const { done, value } = await r.read(); if (done) break; sizes.push(value.length) }
    expect(sizes.length).toBeGreaterThan(10)
    expect(Buffer.from(await res.arrayBuffer()).equals(body)).toBe(true)
    expect(await streamedJson({ a: 'é' }).json()).toEqual({ a: 'é' })
  })
  it('every answer that grows with the schedule is streamed: the comparison and windows downloads too', () => {
    for (const route of ['compare', 'windows', '[id]/export', '[id]/package', '[id]/report', '[id]/evm'])
      expect(readFileSync(new URL(`../app/api/schedules/${route}/route.ts`, import.meta.url), 'utf8'), route).not.toMatch(/new NextResponse\(/)
  })
})
