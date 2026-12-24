# @happyvertical/analytics

Unified analytics interfaces for Google Analytics 4, Plausible, and Matomo.

## Matomo reports

Date-dimension reports use `VisitsSummary.get` with `period=day`. Each date in
Matomo's response produces one report row, including dates represented by an
empty array or empty record. Empty days have zero metrics; populated days retain
their counts. The provider does not invent dates absent from the response.

Page reports use `Actions.getPageUrls`. For compatibility, `pagePath` and
`unifiedPagePathScreen` return Matomo's full page URL when supplied, falling back
to its label. Consumers matching local content paths should parse the URL at
their application boundary.

A metric Matomo does not report for a row is returned as `{ value: '0',
missing: true }`; an observed zero has no `missing` flag. Days without visits are
observed zeros. `activeUsers` is `nb_uniq_visitors`; when Matomo omits it (for
example for multi-day ranges) the cell is `missing`, also when `nb_users`, the
count of logged-in user IDs, is present. `nb_visits` maps to `sessions` and must
not be substituted for unique visitors. Page-view metrics read `nb_hits` or
`nb_pageviews`.

| Dimensions | Matomo report | Values |
| --- | --- | --- |
| `sessionDefaultChannelGroup` | `Referrers.getReferrerType` | All visits: `direct`, `search`, `website`, `social`, `campaign`, `ai` |
| `sessionSource`, `sessionMedium` | `Referrers.getAll` | Where visits came from. `sessionMedium` uses the channel names; a hidden search term is `(not provided)`. Matomo leaves direct entries out |
| `landingPage` | `Actions.getEntryPageUrls` | `sessions` is the visits that started on the page |
| `exitPage` | `Actions.getExitPageUrls` | `sessions` is the visits that ended on the page |
| `deviceCategory` | `DevicesDetection.getType` | Matomo's English device names |
| `country` | `UserCountry.getCountry` | English names |
| `region`, `country` | `UserCountry.getRegion` | English names |
| `city`, `region`, `country` | `UserCountry.getCity` | English names |

Entry and exit rows count only the visits and visitors that started or ended on
the page. Matomo has no bounce rate for exits, so it is `missing` there. A city
or region must be asked for together with its wider places, because names repeat.

Unknown devices and places are `(not set)`. Matomo's location quality depends on
the installation: without a geolocation database it guesses the country from the
browser language, and IP anonymisation can blur regions and cities.

`segment` on `runReport` and `runRealtimeReport` limits a Matomo report to matching
visits, written as a Matomo segment expression (`;` is and, `,` is or). Matomo
computes a new segment on demand unless the installation turns that off, so the
first report can be slow. Two traps: `browserName` only takes exact names (a
"contains" match becomes "unknown browser"), so match `browserCode`; and visits
without a value count as matching `!=`. The
expression is sent unchanged and Matomo URL-decodes values more than once, so do
not rely on matching a literal `+` or `%`. GA4 and Plausible reject `segment`.

Run package validation with `pnpm --filter @happyvertical/analytics test` and
`pnpm exec turbo run build --filter=@happyvertical/analytics`.

## Exact timestamp interval aggregates

`runIntervalReport(propertyId, { interval: { startTime, endTime, timeZone },
metrics })` is separate from calendar-date `runReport`. It describes the exact
half-open interval `[startTime, endTime)`: the end instant is excluded. Timestamps
require seconds and an explicit offset (`Z` or `+/-HH:MM`), with up to three
fractional digits. The explicit IANA `timeZone` provides context; the timestamp
offsets define the instants, including during DST folds. Empty/reversed intervals,
invalid calendar timestamps, unknown-offset `-00:00`, unknown zones and empty or
duplicate metrics reject with `RangeError` before provider access.

Check `getCapabilities().timestampIntervalReporting` and the optional method
before calling; absent capabilities/methods mean unsupported. Matomo advertises
`{ precision: 'utc-calendar-days', metrics: ['screenPageViews'] }`. It verifies
the property's timezone from provider metadata and supports only UTC properties
with both instants at UTC midnight. Intervals ending after the current time
return unavailable (`interval-incomplete`) without a provider report. It requests
`Actions.get` once for the
inclusive calendar range ending the day before the exclusive boundary. This
supports reproducible whole-day or quarterly pageview totals without summing
visitor counts. Non-UTC properties, DST days, partial days and other metrics
return `status: 'unsupported'`; unknown property timezone returns unavailable.

Only `status: 'available'` contains `metrics`, including an observed value `'0'`.
Missing/malformed provider pageviews return `status: 'unavailable'`, never zero.
Authentication, network and provider failures reject normally. GA4 and Plausible
currently advertise `false` and return unsupported precision without a request.
No adapter silently converts arbitrary timestamps to calendar dates. Existing
calendar reports retain their behavior and their documented availability limits.

```typescript
const capabilities = await analytics.getCapabilities();
if (capabilities.timestampIntervalReporting && analytics.runIntervalReport) {
  const result = await analytics.runIntervalReport('site-id', {
    interval: {
      startTime: '2026-07-01T00:00:00Z',
      endTime: '2026-10-01T00:00:00Z',
      timeZone: 'UTC',
    },
    metrics: [{ name: 'screenPageViews' }],
  });
  if (result.status === 'available') console.log(result.metrics);
}
```

Provider boundary contract: [Matomo Reporting API](https://developer.matomo.org/guides/reporting-api)
uses inclusive calendar ranges in the property's timezone. Plausible's documented
timestamp support does not by itself establish this API's exact half-open
precision guarantees, so it remains unsupported here.
