import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getGeoAdapter } from './index';

describe('OpenStreetMap POI query', () => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ elements: [] }),
  );

  let latitude = 0;

  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  async function queryFor(type: string): Promise<string> {
    const geo = await getGeoAdapter({
      provider: 'openstreetmap',
      rateLimitDelay: 1,
    });
    // A new position each time, so no answer comes from the cache
    latitude += 1;
    await geo.findPoisNear(latitude, 10, 100, { types: [type] });
    const body = String(fetchMock.mock.calls[0][1].body);
    const query = new URLSearchParams(body).get('data') ?? '';
    return query.replaceAll(/around:[\d.,]+/g, 'around');
  }

  it('leaves ordinary types unchanged', async () => {
    expect(await queryFor('fast_food')).toContain('["amenity"="fast_food"]');
  });

  it.each([
    ['a "quoted" type', 'a \\"quoted\\" type'],
    ['back\\slash', 'back\\\\slash'],
    ['\\', '\\\\'],
    ['\\"];node(1);out;//', '\\\\\\"];node(1);out;//'],
  ])('keeps %j inside one string', async (type, quoted) => {
    const ordinary = await queryFor('cafe');
    fetchMock.mockClear();
    const query = await queryFor(type);
    expect(query).toContain(`["amenity"="${quoted}"]`);

    // Outside of string literals the query is the same as for any other type
    const structure = (text: string) =>
      text.replace(/"(?:\\.|[^"\\])*"/g, '""');
    expect(structure(query)).toBe(structure(ordinary));
  });
});
