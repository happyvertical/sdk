import { afterEach, describe, expect, it, vi } from 'vitest';

import { NotSupportedError, PropertyNotFoundError } from '../types';
import { GA4Provider } from './ga4';
import { MatomoProvider } from './matomo';
import { PlausibleProvider } from './plausible';

function buildProvider() {
  return new MatomoProvider({
    type: 'matomo',
    baseUrl: 'https://m.example.com',
    tokenAuth: 'tok',
  });
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

interface RecordedCall {
  body: URLSearchParams;
}

function setFetchMock(
  fn: (call: RecordedCall) => Response | Promise<Response>,
): RecordedCall[] {
  const calls: RecordedCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const bodyText =
        typeof init?.body === 'string'
          ? init.body
          : init?.body instanceof URLSearchParams
            ? init.body.toString()
            : '';
      const call = { body: new URLSearchParams(bodyText) };
      calls.push(call);
      return fn(call);
    }),
  );
  return calls;
}

describe('MatomoProvider.generateTrackingSnippet', () => {
  it('emits a Matomo _paq snippet with trackPageView and enableLinkTracking', () => {
    const snippet = buildProvider().generateTrackingSnippet('7');

    expect(snippet.html).toContain('var _paq');
    expect(snippet.html).toContain("_paq.push(['trackPageView']);");
    expect(snippet.html).toContain("_paq.push(['enableLinkTracking']);");
    expect(snippet.html).toContain('_paq.push([\'setSiteId\', "7"]);');
    expect(snippet.html).toContain(
      "_paq.push(['setTrackerUrl', u+'matomo.php']);",
    );
    expect(snippet.scripts).toEqual(['https://m.example.com/matomo.js']);
  });

  it('omits trackPageView when sendPageView is false', () => {
    const snippet = buildProvider().generateTrackingSnippet('7', {
      sendPageView: false,
    });
    expect(snippet.html).not.toContain('trackPageView');
  });

  it('does NOT emit setDoNotTrack when anonymizeIp is true (server-side concern in Matomo)', () => {
    const snippet = buildProvider().generateTrackingSnippet('7', {
      anonymizeIp: true,
    });
    // setDoNotTrack respects the browser's DNT signal, NOT IP anonymization.
    // Matomo IP anonymization is handled server-side by PrivacyManager.
    expect(snippet.html).not.toContain('setDoNotTrack');
    // The caller's flag is still preserved on the returned config so that
    // higher layers know the operator opted in.
    expect(snippet.config.anonymizeIp).toBe(true);
  });

  it('queues custom _paq directives in customConfig', () => {
    const snippet = buildProvider().generateTrackingSnippet('7', {
      customConfig: { setSecureCookie: true },
    });
    expect(snippet.html).toContain('_paq.push(["setSecureCookie", true]);');
  });
});

describe('MatomoProvider.generateConfig', () => {
  it('returns a flat config object suitable for embed/programmatic use', () => {
    const config = buildProvider().generateConfig('7', { anonymizeIp: true });
    expect(config).toMatchObject({
      trackerUrl: 'https://m.example.com/matomo.php',
      scriptUrl: 'https://m.example.com/matomo.js',
      siteId: '7',
      anonymizeIp: true,
      sendPageView: true,
    });
  });
});

describe('MatomoProvider.getProperty', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('throws PropertyNotFoundError when the site does not exist', async () => {
    // Matomo signals a missing site with `result=error, "...website was found
    // in the request..."`. The provider must surface that as
    // PropertyNotFoundError so callers can `instanceof`-check it the same way
    // they do for GA4 and Plausible.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          result: 'error',
          message:
            "An unexpected website was found in the request: website id was set to '999' .",
        }),
      ),
    );
    await expect(buildProvider().getProperty('999')).rejects.toBeInstanceOf(
      PropertyNotFoundError,
    );
  });
});

describe('MatomoProvider.runReport', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('maps date-dimension reports through VisitsSummary.get', async () => {
    const calls = setFetchMock(() =>
      jsonResponse({
        '2026-04-28': {
          nb_uniq_visitors: 12,
          nb_visits: 14,
          bounce_rate: '50%',
          avg_time_on_site: '00:01:30',
        },
      }),
    );

    const result = await buildProvider().runReport('7', {
      dateRanges: [{ startDate: '30daysAgo', endDate: 'today' }],
      dimensions: [{ name: 'date' }],
      metrics: [
        { name: 'activeUsers' },
        { name: 'sessions' },
        { name: 'bounceRate' },
        { name: 'averageSessionDuration' },
      ],
    });

    expect(calls[0].body.get('method')).toBe('VisitsSummary.get');
    expect(calls[0].body.get('idSite')).toBe('7');
    expect(calls[0].body.get('date')).toBe('last30');
    expect(result.rows).toEqual([
      {
        dimensionValues: [{ value: '2026-04-28' }],
        metricValues: [
          { value: '12' },
          { value: '14' },
          { value: '50' },
          { value: '90' },
        ],
      },
    ]);
  });

  it.each([
    {
      name: 'mixed populated and empty days',
      response: {
        '2026-09-26': { nb_visits: 2, nb_uniq_visitors: 1, nb_pageviews: 5 },
        '2026-09-27': [],
        '2026-09-28': { nb_visits: 3, nb_uniq_visitors: 2, nb_pageviews: 4 },
      },
      counts: [
        ['1', '2', '5'],
        ['0', '0', '0'],
        ['2', '3', '4'],
      ],
    },
    {
      name: 'an entirely empty period',
      response: { '2026-09-26': [], '2026-09-27': [], '2026-09-28': [] },
      counts: [
        ['0', '0', '0'],
        ['0', '0', '0'],
        ['0', '0', '0'],
      ],
    },
    {
      name: 'empty records and missing optional metrics',
      response: {
        '2026-09-26': {},
        '2026-09-27': [],
        '2026-09-28': { nb_visits: 2, future_metric: 'ignored' },
      },
      counts: [
        ['0', '0', '0'],
        ['0', '0', '0'],
        [null, '2', null],
      ],
    },
  ])('preserves daily rows for $name', async ({ response, counts }) => {
    const calls = setFetchMock(() => jsonResponse(response));

    const result = await buildProvider().runReport('7', {
      dateRanges: [{ startDate: '7daysAgo', endDate: 'today' }],
      dimensions: [{ name: 'date' }],
      metrics: [
        { name: 'activeUsers' },
        { name: 'sessions' },
        { name: 'screenPageViews' },
      ],
    });

    expect(calls[0].body.get('period')).toBe('day');
    expect(calls[0].body.get('date')).toBe('last7');
    expect(result.rowCount).toBe(3);
    expect(result.rows).toEqual(
      Object.keys(response).map((date, index) => ({
        dimensionValues: [{ value: date }],
        // A null count was not reported; it must not look like a real zero.
        metricValues: counts[index].map((value) =>
          value === null ? { value: '0', missing: true } : { value },
        ),
      })),
    );
  });

  it.each([
    { response: { nb_visits: 4 }, expected: ['4'] },
    { response: [{ nb_visits: 4 }, null, 'unexpected'], expected: ['4'] },
    { response: [], expected: [] },
    { response: null, expected: [] },
    { response: 'unexpected', expected: [] },
  ])('preserves flat report normalization: $response', async ({
    response,
    expected,
  }) => {
    setFetchMock(() => jsonResponse(response));
    const result = await buildProvider().runReport('7', {
      dateRanges: [{ startDate: 'today', endDate: 'today' }],
      metrics: [{ name: 'sessions' }],
    });

    expect(result.rowCount).toBe(expected.length);
    expect(result.rows.map((row) => row.metricValues[0].value)).toEqual(
      expected,
    );
  });

  it('does not substitute page visits for unavailable unique visitors', async () => {
    setFetchMock(() =>
      jsonResponse([
        {
          url: 'https://example.com/news?source=feed',
          nb_visits: 6,
          nb_hits: 9,
        },
      ]),
    );
    const result = await buildProvider().runReport('7', {
      dateRanges: [{ startDate: '7daysAgo', endDate: 'today' }],
      dimensions: [{ name: 'pagePath' }],
      metrics: [
        { name: 'activeUsers' },
        { name: 'sessions' },
        { name: 'screenPageViews' },
      ],
    });

    expect(result.rows[0]).toEqual({
      dimensionValues: [{ value: 'https://example.com/news?source=feed' }],
      metricValues: [
        { value: '0', missing: true },
        { value: '6' },
        { value: '9' },
      ],
    });
  });

  it('maps page reports through Actions.getPageUrls', async () => {
    const calls = setFetchMock(() =>
      jsonResponse([
        {
          label: '/news',
          url: 'https://example.com/news',
          nb_hits: 9,
          nb_uniq_visitors: 4,
        },
      ]),
    );

    const result = await buildProvider().runReport('7', {
      dateRanges: [{ startDate: '7daysAgo', endDate: 'today' }],
      dimensions: [{ name: 'pagePath' }],
      metrics: [{ name: 'screenPageViews' }, { name: 'activeUsers' }],
      limit: 5,
    });

    expect(calls[0].body.get('method')).toBe('Actions.getPageUrls');
    expect(calls[0].body.get('flat')).toBe('1');
    expect(calls[0].body.get('filter_limit')).toBe('5');
    expect(result.rows[0]).toEqual({
      dimensionValues: [{ value: 'https://example.com/news' }],
      metricValues: [{ value: '9' }, { value: '4' }],
    });
  });

  it('maps referrer reports through Referrers.getAll', async () => {
    const calls = setFetchMock(() =>
      jsonResponse([
        {
          label: 'Google',
          referer_type: 'search',
          nb_visits: 12,
          nb_uniq_visitors: 7,
        },
      ]),
    );

    const result = await buildProvider().runReport('7', {
      dateRanges: [{ startDate: '7daysAgo', endDate: 'today' }],
      dimensions: [{ name: 'sessionSource' }, { name: 'sessionMedium' }],
      metrics: [{ name: 'sessions' }, { name: 'activeUsers' }],
      limit: 10,
    });

    expect(calls[0].body.get('method')).toBe('Referrers.getAll');
    expect(calls[0].body.get('idSite')).toBe('7');
    expect(calls[0].body.get('date')).toBe('last7');
    expect(calls[0].body.get('filter_limit')).toBe('10');
    expect(result.rows[0]).toEqual({
      dimensionValues: [{ value: 'Google' }, { value: 'search' }],
      metricValues: [{ value: '12' }, { value: '7' }],
    });
  });

  const report = (dimensions: string[], metrics = ['sessions']) =>
    buildProvider().runReport('7', {
      dateRanges: [{ startDate: '30daysAgo', endDate: 'today' }],
      dimensions: dimensions.map((name) => ({ name })),
      metrics: metrics.map((name) => ({ name })),
      limit: 100,
    });
  const values = (result: Awaited<ReturnType<typeof report>>) =>
    result.rows.map((row) => [
      ...row.dimensionValues.map((cell) => cell.value),
      ...row.metricValues.map((cell) => (cell.missing ? null : cell.value)),
    ]);

  it('does not take logged-in user IDs for unique visitors', async () => {
    setFetchMock(() =>
      jsonResponse({ '2026-12-20': { nb_visits: 4, nb_users: 5 } }),
    );
    const result = await report(['date'], ['activeUsers', 'sessions']);
    expect(result.rows[0].metricValues).toEqual([
      { value: '0', missing: true },
      { value: '4' },
    ]);
  });

  it('names referrer types and hides unknown search terms', async () => {
    setFetchMock(() =>
      jsonResponse([
        { label: 'Keyword not defined', referer_type: 2, nb_visits: 5 },
        { label: 'town council', referer_type: 2, nb_visits: 1 },
        { label: 'Keyword not defined', referer_type: 3, nb_visits: 1 },
        { label: 'facebook.com', referer_type: 7, nb_visits: 3 },
        { label: 'newsletter', referer_type: '6', nb_visits: 2 },
        { label: 'future', referer_type: 99, nb_visits: 1 },
      ]),
    );
    expect(values(await report(['sessionSource', 'sessionMedium']))).toEqual([
      ['(not provided)', 'search', '5'],
      ['town council', 'search', '1'],
      ['Keyword not defined', 'website', '1'],
      ['facebook.com', 'social', '3'],
      ['newsletter', 'campaign', '2'],
      ['future', '99', '1'],
    ]);
  });

  it('reports every visit by channel, direct entries included', async () => {
    const calls = setFetchMock(() =>
      jsonResponse([
        { label: 'Direct Entry', referrer_type: 1, nb_visits: 40 },
        { label: 'Search Engines', referrer_type: 2, nb_visits: 9 },
        { label: 'AI Assistants', referrer_type: 8, nb_visits: 1 },
      ]),
    );
    expect(values(await report(['sessionDefaultChannelGroup']))).toEqual([
      ['direct', '40'],
      ['search', '9'],
      ['ai', '1'],
    ]);
    expect(calls[0].body.get('method')).toBe('Referrers.getReferrerType');
    expect(calls[0].body.get('language')).toBe('en');
  });

  it.each([
    [
      'landingPage',
      'Actions.getEntryPageUrls',
      'entry_nb_visits',
      ['6', '5', '50'],
    ],
    [
      'exitPage',
      'Actions.getExitPageUrls',
      'exit_nb_visits',
      ['2', null, null],
    ],
  ])('counts the visits of %s, not the page visits', async (dimension, method, column, visits) => {
    const calls = setFetchMock(() =>
      jsonResponse([
        {
          label: '/news',
          url: 'https://town.test/news/',
          nb_visits: 11,
          nb_uniq_visitors: 10,
          bounce_rate: '50%',
          entry_nb_visits: 6,
          entry_nb_uniq_visitors: 5,
          exit_nb_visits: 2,
        },
      ]),
    );
    expect(
      values(
        await report([dimension], ['sessions', 'activeUsers', 'bounceRate']),
      ),
    ).toEqual([['https://town.test/news/', ...visits]]);
    expect(Object.fromEntries(calls[0].body)).toMatchObject({
      method,
      flat: '1',
      filter_sort_column: column,
      filter_sort_order: 'desc',
    });
  });

  it('reports device types', async () => {
    const calls = setFetchMock(() =>
      jsonResponse([
        { label: 'Smartphone', nb_visits: 7 },
        { label: 'unknown', nb_visits: 1 },
      ]),
    );
    expect(values(await report(['deviceCategory']))).toEqual([
      ['Smartphone', '7'],
      ['(not set)', '1'],
    ]);
    expect(calls[0].body.get('method')).toBe('DevicesDetection.getType');
  });

  it.each([
    {
      dimensions: ['country'],
      method: 'UserCountry.getCountry',
      rows: [
        { label: 'Canada', code: 'ca', nb_visits: 8 },
        { label: 'Unknown', code: 'xx', nb_visits: 2 },
      ],
      expected: [
        ['Canada', '8'],
        ['(not set)', '2'],
      ],
    },
    {
      dimensions: ['region', 'country'],
      method: 'UserCountry.getRegion',
      rows: [
        {
          label: 'Alberta, Canada',
          region: 'AB',
          region_name: 'Alberta',
          country: 'ca',
          country_name: 'Canada',
          nb_visits: 8,
        },
        {
          label: 'Unknown',
          region: 'xx',
          region_name: 'Unknown',
          country: 'ca',
          country_name: 'Canada',
          nb_visits: 1,
        },
      ],
      expected: [
        ['Alberta', 'Canada', '8'],
        ['(not set)', 'Canada', '1'],
      ],
    },
    {
      dimensions: ['city', 'region', 'country'],
      method: 'UserCountry.getCity',
      rows: [
        {
          label: 'Lacombe, Alberta, Canada',
          city_name: 'Lacombe',
          region: 'AB',
          region_name: 'Alberta',
          country: 'ca',
          country_name: 'Canada',
          nb_visits: 3,
        },
        {
          label: 'Unknown',
          city: 'xx',
          city_name: 'Unknown',
          region: 'AB',
          region_name: 'Alberta',
          country: 'ca',
          country_name: 'Canada',
          nb_visits: 2,
        },
      ],
      expected: [
        ['Lacombe', 'Alberta', 'Canada', '3'],
        ['(not set)', 'Alberta', 'Canada', '2'],
      ],
    },
  ])('reports locations through $method', async ({
    dimensions,
    method,
    rows,
    expected,
  }) => {
    const calls = setFetchMock(() => jsonResponse(rows));
    expect(values(await report(dimensions))).toEqual(expected);
    expect(calls[0].body.get('method')).toBe(method);
  });

  it.each([
    [['city']],
    [['region']],
    [['city', 'country']],
    [['city', 'country,region']],
  ])('rejects %j, which would list one name several times', async (dimensions) => {
    const calls = setFetchMock(() => jsonResponse([]));
    await expect(report(dimensions)).rejects.toBeInstanceOf(NotSupportedError);
    expect(calls).toHaveLength(0);
  });

  it('rejects unsupported dimension sets instead of calling API.get', async () => {
    const calls = setFetchMock(() => jsonResponse({}));

    await expect(
      buildProvider().runReport('7', {
        dateRanges: [{ startDate: '7daysAgo', endDate: 'today' }],
        dimensions: [{ name: 'browser' }],
        metrics: [{ name: 'activeUsers' }],
      }),
    ).rejects.toBeInstanceOf(NotSupportedError);

    expect(calls).toHaveLength(0);
  });
});

describe('MatomoProvider.runRealtimeReport', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('maps aggregate realtime counters through Live.getCounters', async () => {
    const calls = setFetchMock(() =>
      jsonResponse([{ visitors: 3, visits: 5, actions: 8 }]),
    );

    const result = await buildProvider().runRealtimeReport('7', {
      metrics: [{ name: 'activeUsers' }, { name: 'sessions' }],
    });

    expect(calls[0].body.get('method')).toBe('Live.getCounters');
    expect(calls[0].body.get('lastMinutes')).toBe('30');
    expect(result.rows).toEqual([
      {
        dimensionValues: [],
        metricValues: [{ value: '3' }, { value: '5' }],
      },
    ]);
  });

  it('maps realtime page dimensions through Live.getLastVisitsDetails', async () => {
    const calls = setFetchMock(() =>
      jsonResponse([
        {
          visitorId: 'a',
          actionDetails: [
            { pageTitle: 'News', url: '/news' },
            { pageTitle: 'News', url: '/news' },
          ],
        },
        {
          visitorId: 'b',
          actionDetails: [{ pageTitle: 'News', url: '/news' }],
        },
      ]),
    );

    const result = await buildProvider().runRealtimeReport('7', {
      dimensions: [{ name: 'unifiedScreenName' }],
      metrics: [{ name: 'activeUsers' }],
      limit: 10,
    });

    expect(calls[0].body.get('method')).toBe('Live.getLastVisitsDetails');
    expect(result.rows).toEqual([
      {
        dimensionValues: [{ value: 'News' }],
        metricValues: [{ value: '2' }],
      },
    ]);
  });
});

describe('report segments', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const segment = 'resolution!=800x600;browserCode!=HC';
  const week = [{ startDate: '7daysAgo', endDate: 'today' }];
  const sessions = [{ name: 'sessions' }];

  it.each([
    [['date']],
    [['pagePath']],
    [['sessionDefaultChannelGroup']],
    [['sessionSource', 'sessionMedium']],
    [['landingPage']],
    [['exitPage']],
    [['deviceCategory']],
    [['city', 'region', 'country']],
  ])('limits the %j report to the segment', async (names) => {
    const calls = setFetchMock(() => jsonResponse([]));
    const dimensions = names.map((name) => ({ name }));
    const provider = buildProvider();

    await provider.runReport('7', {
      dateRanges: week,
      dimensions,
      metrics: sessions,
      segment,
    });
    await provider.runReport('7', {
      dateRanges: week,
      dimensions,
      metrics: sessions,
    });

    expect(calls.map(({ body }) => body.get('segment'))).toEqual([
      segment,
      null,
    ]);
  });

  it('limits both realtime reports to the segment', async () => {
    const calls = setFetchMock(() => jsonResponse([]));

    await buildProvider().runRealtimeReport('7', { segment });
    await buildProvider().runRealtimeReport('7', {
      dimensions: [{ name: 'unifiedPagePathScreen' }],
      segment,
    });

    expect(
      calls.map(({ body }) => [body.get('method'), body.get('segment')]),
    ).toEqual([
      ['Live.getCounters', segment],
      ['Live.getLastVisitsDetails', segment],
    ]);
  });

  it('is refused by providers that cannot apply it', async () => {
    const calls = setFetchMock(() => jsonResponse({}));
    const providers = [
      new GA4Provider({ type: 'ga4' }),
      new PlausibleProvider({ type: 'plausible', apiKey: 'key' }),
    ];

    for (const provider of providers) {
      await expect(
        provider.runReport('7', {
          dateRanges: week,
          metrics: sessions,
          segment,
        }),
      ).rejects.toBeInstanceOf(NotSupportedError);
      await expect(
        provider.runRealtimeReport('7', { segment }),
      ).rejects.toBeInstanceOf(NotSupportedError);
    }
    expect(calls).toHaveLength(0);
  });
});
