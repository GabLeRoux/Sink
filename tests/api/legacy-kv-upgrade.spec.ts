import { env } from 'cloudflare:workers'

import type { Link } from '../../shared/schemas/link'
import {
  clearLinkMigrationState,
  deleteStoredLinks,
  fetch,
  fetchWithAuth,
  getD1Link,
  getStoredLink,
  postJson,
  putJson,
} from '../utils'

// Exact shape written by Sink v0.1.x and v0.2.0 for a link without optional fields:
// five JSON fields, no `tags`, and metadata without an expiration.
function legacyRecord(slug: string, url: string) {
  return { url, slug, id: 'k7m2p9xq4d', createdAt: 1728400000, updatedAt: 1728400000 }
}

const PLAIN = legacyRecord('upgrade-plain', 'https://example.com/a/b?x=1&y=two#frag')
const MIXED = legacyRecord('UpgradeMixed', 'https://example.com/mixed')
const LOWER = legacyRecord('upgrademixed', 'https://example.com/lower')

const testEnv = env as unknown as Record<string, unknown>

async function putLegacy(...records: ReturnType<typeof legacyRecord>[]) {
  for (const record of records)
    await env.KV.put(`link:${record.slug}`, JSON.stringify(record), { metadata: {} })
}

async function expectRedirect(slug: string, url: string) {
  const response = await fetch(`/${slug}`, { redirect: 'manual' })
  expect(response.status).toBe(301)
  expect(response.headers.get('Location')).toBe(url)
}

async function migrate() {
  const response = await postJson('/api/link/migration/run', {})
  expect(response.status).toBe(200)
  const result = await response.json()
  expect(result).toMatchObject({ completed: true, failed: 0 })
  return result
}

async function listLinks(): Promise<Link[]> {
  const response = await fetchWithAuth('/api/link/list?limit=1000&status=all')
  expect(response.status).toBe(200)
  return ((await response.json()) as { links: Link[] }).links
}

describe('upgrade from KV-only links', { concurrent: false }, () => {
  beforeEach(clearLinkMigrationState)

  afterEach(async () => {
    delete testEnv.SINK_CASE_SENSITIVE
    await deleteStoredLinks([PLAIN.slug, MIXED.slug, LOWER.slug])
    await clearLinkMigrationState()
  })

  it('redirects before migration, then migrates, lists, and edits without data loss', async () => {
    await putLegacy(PLAIN)
    await expectRedirect(PLAIN.slug, PLAIN.url)
    expect((await fetchWithAuth('/api/link/list')).status).toBe(423)

    await migrate()
    expect(await getStoredLink(PLAIN.slug)).toEqual(PLAIN)
    await expectRedirect(PLAIN.slug, PLAIN.url)
    expect(await listLinks()).toContainEqual(expect.objectContaining(PLAIN))

    const url = 'https://example.com/edited'
    const edit = await putJson('/api/link/edit', { slug: PLAIN.slug, url })
    expect(edit.status).toBe(201)
    await expectRedirect(PLAIN.slug, url)
    expect(await getStoredLink(PLAIN.slug)).toMatchObject({
      id: PLAIN.id,
      createdAt: PLAIN.createdAt,
      url,
    })
  })

  it('keeps slugs that differ only by case apart with SINK_CASE_SENSITIVE=true', async () => {
    testEnv.SINK_CASE_SENSITIVE = 'true'
    await putLegacy(MIXED, LOWER)
    await expectRedirect(MIXED.slug, MIXED.url)

    await migrate()
    expect(await getD1Link(MIXED.slug)).toMatchObject({ url: MIXED.url })
    expect(await getD1Link(LOWER.slug)).toMatchObject({ url: LOWER.url })
    const slugs = (await listLinks()).map((link) => link.slug)
    expect(slugs).toEqual(expect.arrayContaining([MIXED.slug, LOWER.slug]))

    const url = 'https://example.com/mixed-edited'
    expect((await putJson('/api/link/edit', { slug: MIXED.slug, url })).status).toBe(201)
    await expectRedirect(MIXED.slug, url)
    await expectRedirect(LOWER.slug, LOWER.url)

    expect((await postJson('/api/link/delete', { slug: MIXED.slug })).status).toBe(204)
    expect((await fetch(`/${MIXED.slug}`, { redirect: 'manual' })).status).toBe(404)
  })

  it('lowercases mixed-case slugs by default and leaves the old KV entry behind', async () => {
    await putLegacy(MIXED)
    await migrate()
    await expectRedirect(MIXED.slug, MIXED.url)
    expect(await getD1Link(MIXED.slug)).toBeNull()
    expect(await getD1Link(LOWER.slug)).toMatchObject({ url: MIXED.url })

    // Deleting through the dashboard only removes the lowercase key, so the original
    // mixed-case entry still redirects. This is why upgraded installs need the flag above.
    expect((await postJson('/api/link/delete', { slug: LOWER.slug })).status).toBe(204)
    await expectRedirect(MIXED.slug, MIXED.url)
  })
})
