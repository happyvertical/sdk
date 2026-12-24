/**
 * Matomo Analytics provider implementation.
 *
 * This first cut implements:
 * - The full `AnalyticsAdminInterface` (sites, users, access, tokens, health)
 *   via {@link MatomoAdmin}. This is the API the tenant doctor uses.
 * - The `AnalyticsInterface` property-management surface, by delegating to the
 *   admin (a Matomo "site" maps 1:1 to a GA4-style "property").
 * - Capabilities, tracking-snippet generation, and a focused reporting surface
 *   for Matomo's VisitsSummary, Actions, Referrers, DevicesDetection,
 *   UserCountry, and Live APIs.
 *
 * GA4-specific concepts that don't translate cleanly (data streams, custom
 * dimensions/metrics, key events, server-side tracking) throw
 * `NotSupportedError`. Matomo has its own analogues (goals, custom dimensions
 * plugin, Tracking HTTP API) — they need a different shape and don't belong on
 * the GA4-shaped methods.
 */

import { validateIntervalReport } from '../interval-report.js';
import type { IntervalReportOptions, IntervalReportResult } from '../types.js';

import {
  type AnalyticsCapabilities,
  type AnalyticsInterface,
  type ConfigOptions,
  type CreateDataStreamOptions,
  type CreatePropertyOptions,
  type CustomDimension,
  type CustomDimensionOptions,
  type CustomMetric,
  type CustomMetricOptions,
  type DataStream,
  type DimensionMetadata,
  type KeyEvent,
  type KeyEventOptions,
  type ListPropertiesOptions,
  type MatomoOptions,
  type MetricMetadata,
  NotSupportedError,
  type PageviewEvent,
  type Property,
  PropertyNotFoundError,
  type RealtimeReportOptions,
  type ReportOptions,
  type ReportResult,
  type SnippetOptions,
  type TrackEvent,
  type TrackingSnippet,
  type UpdatePropertyOptions,
} from '../types.js';
import {
  MatomoAdmin,
  MatomoAdminTransport,
  normalizeMatomoBaseUrl,
} from './matomo-admin.js';

const PROVIDER = 'matomo';

export class MatomoProvider implements AnalyticsInterface {
  private readonly baseUrl: string;
  private readonly reportingTransport: MatomoAdminTransport;
  public readonly admin: MatomoAdmin;

  constructor(options: MatomoOptions) {
    this.baseUrl = normalizeMatomoBaseUrl(options.baseUrl);
    this.reportingTransport = new MatomoAdminTransport({
      baseUrl: this.baseUrl,
      tokenAuth: options.tokenAuth,
      timeout: options.timeout,
    });
    this.admin = new MatomoAdmin({
      baseUrl: this.baseUrl,
      tokenAuth: options.tokenAuth,
      timeout: options.timeout,
    });
  }

  // ---------------------------------------------------------------------------
  // Property management — delegated to admin (site === property in Matomo)
  // ---------------------------------------------------------------------------

  createProperty(_options: CreatePropertyOptions): Promise<Property> {
    // GA4's CreatePropertyOptions doesn't carry a website URL. Matomo
    // mandates one on every site, so use `admin.createSite({ urls: [...] })`
    // directly rather than overloading this method.
    throw new NotSupportedError(
      'createProperty (use admin.createSite instead)',
      PROVIDER,
    );
  }

  async listProperties(_options?: ListPropertiesOptions): Promise<Property[]> {
    const sites = await this.admin.listSites();
    return sites.map((site) => propertyFromSite(site));
  }

  async getProperty(propertyId: string): Promise<Property> {
    const site = await this.admin.getSite(propertyId);
    if (!site) {
      throw new PropertyNotFoundError(propertyId, PROVIDER);
    }
    return propertyFromSite(site);
  }

  async updateProperty(
    _propertyId: string,
    _data: UpdatePropertyOptions,
  ): Promise<Property> {
    // SitesManager.updateSite exists; landing it requires shaping the
    // GA4-style fields onto Matomo's params (siteName/urls/timezone/...).
    // Deferred to the reporting follow-up where we round-trip these fields.
    throw new NotSupportedError('updateProperty', PROVIDER);
  }

  async deleteProperty(propertyId: string): Promise<void> {
    await this.admin.deleteSite(propertyId);
  }

  // ---------------------------------------------------------------------------
  // Capabilities
  // ---------------------------------------------------------------------------

  async getCapabilities(): Promise<AnalyticsCapabilities> {
    return {
      propertyManagement: true,
      dataStreams: false,
      customDimensions: false,
      customMetrics: false,
      keyEvents: false,
      reporting: true,
      timestampIntervalReporting: {
        precision: 'utc-calendar-days',
        metrics: ['screenPageViews'],
      },
      realtimeReporting: true,
      serverSideTracking: false,
      clientSideSnippet: true,
      userIdentification: false,
      batchTracking: false,
    };
  }

  // ---------------------------------------------------------------------------
  // Client-side snippet
  // ---------------------------------------------------------------------------

  /**
   * Generate a Matomo `_paq` tracking snippet.
   *
   * Note on `SnippetOptions.anonymizeIp`: Matomo handles IP anonymization
   * **server-side** via the PrivacyManager plugin (Matomo admin → Privacy →
   * Anonymize visitors' IP addresses). The JS tracker has no equivalent
   * client-side directive — `setDoNotTrack` respects the browser's DNT
   * signal but does not anonymize IPs, so we deliberately do not emit it
   * here. The flag is preserved on the returned `config` object as a
   * caller-visible signal, but its enforcement is the operator's
   * responsibility on the Matomo install.
   */
  generateTrackingSnippet(
    propertyId: string,
    options: SnippetOptions = {},
  ): TrackingSnippet {
    const trackerUrl = `${this.baseUrl}/matomo.php`;
    const scriptUrl = `${this.baseUrl}/matomo.js`;
    const sendPageView = options.sendPageView ?? true;

    const lines: string[] = ['var _paq = window._paq = window._paq || [];'];
    if (sendPageView) {
      lines.push("_paq.push(['trackPageView']);");
    }
    lines.push("_paq.push(['enableLinkTracking']);");
    if (options.customConfig) {
      for (const [key, value] of Object.entries(options.customConfig)) {
        lines.push(
          `_paq.push([${JSON.stringify(key)}, ${JSON.stringify(value)}]);`,
        );
      }
    }
    lines.push(
      `(function() { var u=${JSON.stringify(`${this.baseUrl}/`)};` +
        ` _paq.push(['setTrackerUrl', u+'matomo.php']);` +
        ` _paq.push(['setSiteId', ${JSON.stringify(propertyId)}]);` +
        ` var d=document, g=d.createElement('script'), s=d.getElementsByTagName('script')[0];` +
        ` g.async=true; g.src=u+'matomo.js'; s.parentNode.insertBefore(g,s); })();`,
    );

    return {
      html: `<script>\n${lines.join('\n')}\n</script>`,
      config: {
        trackerUrl,
        scriptUrl,
        siteId: propertyId,
        anonymizeIp: !!options.anonymizeIp,
        sendPageView,
      },
      scripts: [scriptUrl],
    };
  }

  generateConfig(
    propertyId: string,
    options: ConfigOptions = {},
  ): Record<string, unknown> {
    return {
      trackerUrl: `${this.baseUrl}/matomo.php`,
      scriptUrl: `${this.baseUrl}/matomo.js`,
      siteId: propertyId,
      anonymizeIp: !!options.anonymizeIp,
      sendPageView: options.sendPageView ?? true,
      userId: options.userId,
      customDimensions: options.customDimensions,
    };
  }

  // ---------------------------------------------------------------------------
  // Methods deferred to a follow-up PR — they have meaningful Matomo analogues
  // but warrant their own tests and a wider review surface.
  // ---------------------------------------------------------------------------

  getDataStreams(_propertyId: string): Promise<DataStream[]> {
    throw new NotSupportedError('dataStreams', PROVIDER);
  }
  createDataStream(
    _propertyId: string,
    _options: CreateDataStreamOptions,
  ): Promise<DataStream> {
    throw new NotSupportedError('dataStreams', PROVIDER);
  }
  deleteDataStream(_propertyId: string, _streamId: string): Promise<void> {
    throw new NotSupportedError('dataStreams', PROVIDER);
  }
  getCustomDimensions(_propertyId: string): Promise<CustomDimension[]> {
    throw new NotSupportedError('customDimensions', PROVIDER);
  }
  createCustomDimension(
    _propertyId: string,
    _options: CustomDimensionOptions,
  ): Promise<CustomDimension> {
    throw new NotSupportedError('customDimensions', PROVIDER);
  }
  archiveCustomDimension(
    _propertyId: string,
    _dimensionId: string,
  ): Promise<void> {
    throw new NotSupportedError('customDimensions', PROVIDER);
  }
  getCustomMetrics(_propertyId: string): Promise<CustomMetric[]> {
    throw new NotSupportedError('customMetrics', PROVIDER);
  }
  createCustomMetric(
    _propertyId: string,
    _options: CustomMetricOptions,
  ): Promise<CustomMetric> {
    throw new NotSupportedError('customMetrics', PROVIDER);
  }
  archiveCustomMetric(_propertyId: string, _metricId: string): Promise<void> {
    throw new NotSupportedError('customMetrics', PROVIDER);
  }
  getKeyEvents(_propertyId: string): Promise<KeyEvent[]> {
    throw new NotSupportedError('keyEvents', PROVIDER);
  }
  createKeyEvent(
    _propertyId: string,
    _options: KeyEventOptions,
  ): Promise<KeyEvent> {
    throw new NotSupportedError('keyEvents', PROVIDER);
  }
  deleteKeyEvent(_propertyId: string, _eventId: string): Promise<void> {
    throw new NotSupportedError('keyEvents', PROVIDER);
  }
  async runIntervalReport(
    propertyId: string,
    options: IntervalReportOptions,
  ): Promise<IntervalReportResult> {
    const interval = validateIntervalReport(options);
    const unsupported = {
      status: 'unsupported',
      interval,
      reason: 'timestamp-precision',
    } as const;
    const start = new Date(interval.startTime);
    const end = new Date(interval.endTime);
    if (
      options.metrics.some((metric) => metric.name !== 'screenPageViews') ||
      start.toISOString().slice(11) !== '00:00:00.000Z' ||
      end.toISOString().slice(11) !== '00:00:00.000Z'
    )
      return unsupported;
    if (end.getTime() > Date.now()) {
      return { status: 'unavailable', interval, reason: 'interval-incomplete' };
    }
    const property = await this.getProperty(propertyId);
    if (!property.timeZone)
      return {
        status: 'unavailable',
        interval,
        reason: 'property-timezone-unknown',
      };
    try {
      if (
        new Intl.DateTimeFormat('en', {
          timeZone: property.timeZone,
        }).resolvedOptions().timeZone !== 'UTC'
      )
        return unsupported;
    } catch {
      return {
        status: 'unavailable',
        interval,
        reason: 'property-timezone-unknown',
      };
    }
    // Matomo range dates are inclusive in the verified property's timezone.
    // Subtract one millisecond only after proving both UTC-midnight boundaries.
    const response = await this.reportingTransport.call<unknown>(
      'Actions.get',
      {
        idSite: propertyId,
        period: 'range',
        date: `${start.toISOString().slice(0, 10)},${new Date(end.getTime() - 1).toISOString().slice(0, 10)}`,
        columns: 'nb_pageviews',
      },
    );
    const value = isRecord(response) ? response.nb_pageviews : undefined;
    if (
      (typeof value !== 'number' && typeof value !== 'string') ||
      (typeof value === 'string' && !/^\d+$/.test(value)) ||
      !Number.isSafeInteger(Number(value)) ||
      Number(value) < 0
    ) {
      return {
        status: 'unavailable',
        interval,
        reason: 'pageviews-missing-or-invalid',
      };
    }
    return {
      status: 'available',
      interval,
      metrics: [{ name: 'screenPageViews', value: String(value) }],
    };
  }

  async runReport(
    propertyId: string,
    options: ReportOptions,
  ): Promise<ReportResult> {
    const dimensions = options.dimensions ?? [];
    const metrics = options.metrics;
    const dateRange = options.dateRanges[0] ?? {
      startDate: '7daysAgo',
      endDate: 'today',
    };
    const query = matomoDateQuery(dateRange);
    const dimensionNames = dimensions.map((dimension) => dimension.name);
    const method = reportMethodForDimensions(dimensionNames);
    const visitsColumn = COLUMNS_BY_METHOD[method]?.sessions;
    const response = await this.reportingTransport.call<unknown>(method, {
      idSite: propertyId,
      period: method === 'VisitsSummary.get' ? 'day' : query.period,
      date: query.date,
      segment: options.segment,
      filter_limit: options.limit,
      filter_offset: options.offset,
      // Entry and exit rows also carry page columns; rank by the visits that
      // started or ended there, so the limit keeps the right rows.
      filter_sort_column: visitsColumn,
      filter_sort_order: visitsColumn ? 'desc' : undefined,
      flat: method.startsWith('Actions.') ? 1 : undefined,
      // Labels (channels, countries, device types) are translated otherwise.
      language: 'en',
    });

    const sourceRows = normalizeMatomoRows(response);
    const rows = sourceRows.map((row) => ({
      dimensionValues: dimensions.map((dimension) => ({
        value: dimensionValue(row, dimension.name),
      })),
      metricValues: metrics.map((metric) =>
        reportMetric(row, metric.name, method),
      ),
    }));

    return {
      dimensionHeaders: dimensions.map((dimension) => ({
        name: dimension.name,
      })),
      metricHeaders: metrics.map((metric) => ({
        name: metric.name,
        type: metricType(metric.name),
      })),
      rows,
      rowCount: rows.length,
    };
  }
  async runRealtimeReport(
    propertyId: string,
    options: RealtimeReportOptions = {},
  ): Promise<ReportResult> {
    const dimensions = options.dimensions ?? [];
    const metrics = options.metrics ?? [{ name: 'activeUsers' }];
    const limit = options.limit ?? 10;
    const lastMinutes = options.minuteRanges?.[0]?.startMinutesAgo ?? 30;

    if (dimensions.some(isPageDimension)) {
      const response = await this.reportingTransport.call<unknown>(
        'Live.getLastVisitsDetails',
        {
          idSite: propertyId,
          period: 'day',
          date: 'today',
          filter_limit: limit,
          lastMinutes,
          segment: options.segment,
        },
      );
      const rows = realtimePageRows(response, dimensions, metrics, limit);
      return {
        dimensionHeaders: dimensions.map((dimension) => ({
          name: dimension.name,
        })),
        metricHeaders: metrics.map((metric) => ({
          name: metric.name,
          type: metricType(metric.name),
        })),
        rows,
        rowCount: rows.length,
      };
    }

    const response = await this.reportingTransport.call<unknown>(
      'Live.getCounters',
      {
        idSite: propertyId,
        lastMinutes,
        segment: options.segment,
      },
    );
    const counters = firstRecord(response);
    const row = {
      dimensionValues: dimensions.map((dimension) => ({
        value: dimensionValue(counters, dimension.name),
      })),
      metricValues: metrics.map((metric) => ({
        value: realtimeMetricValue(counters, metric.name),
      })),
    };

    return {
      dimensionHeaders: dimensions.map((dimension) => ({
        name: dimension.name,
      })),
      metricHeaders: metrics.map((metric) => ({
        name: metric.name,
        type: metricType(metric.name),
      })),
      rows: [row],
      rowCount: 1,
    };
  }
  getMetrics(_propertyId: string): Promise<MetricMetadata[]> {
    throw new NotSupportedError('getMetrics', PROVIDER);
  }
  getDimensions(_propertyId: string): Promise<DimensionMetadata[]> {
    throw new NotSupportedError('getDimensions', PROVIDER);
  }
  track(_event: TrackEvent): Promise<void> {
    throw new NotSupportedError('track', PROVIDER);
  }
  trackPageview(_pageview: PageviewEvent): Promise<void> {
    throw new NotSupportedError('trackPageview', PROVIDER);
  }
  trackBatch(_events: TrackEvent[]): Promise<void> {
    throw new NotSupportedError('trackBatch', PROVIDER);
  }
  identify(_userId: string, _traits?: Record<string, unknown>): Promise<void> {
    throw new NotSupportedError('identify', PROVIDER);
  }
}

function propertyFromSite(site: {
  id: string;
  name: string;
  url?: string;
  timezone?: string;
  currency?: string;
}): Property {
  return {
    id: site.id,
    name: `sites/${site.id}`,
    displayName: site.name,
    createTime: '',
    timeZone: site.timezone,
    currencyCode: site.currency,
  };
}

type MatomoRow = Record<string, unknown>;

function isRecord(value: unknown): value is MatomoRow {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function firstRecord(value: unknown): MatomoRow {
  if (Array.isArray(value)) {
    return value.find(isRecord) ?? {};
  }
  return isRecord(value) ? value : {};
}

function normalizeMatomoRows(value: unknown): MatomoRow[] {
  if (Array.isArray(value)) {
    return value.filter(isRecord);
  }
  if (!isRecord(value)) {
    return [];
  }
  const entries = Object.entries(value);
  // Matomo represents a day without visits as [], alongside populated records.
  if (
    entries.length > 0 &&
    entries.every(
      ([, row]) => isRecord(row) || (Array.isArray(row) && row.length === 0),
    )
  ) {
    return entries.map(([date, row]) => ({
      ...(isRecord(row) ? row : {}),
      date,
    }));
  }
  return [value];
}

function matomoDateQuery(range: { startDate: string; endDate: string }): {
  period: string;
  date: string;
} {
  if (range.endDate === 'today') {
    const daysAgo = /^(\d+)daysAgo$/.exec(range.startDate);
    if (daysAgo) {
      return { period: 'range', date: `last${daysAgo[1]}` };
    }
  }
  if (range.startDate === range.endDate) {
    return { period: 'day', date: range.startDate };
  }
  return { period: 'range', date: `${range.startDate},${range.endDate}` };
}

/** Matomo's `Common::REFERRER_TYPE_*` codes. */
const CHANNEL_BY_REFERRER_TYPE: Record<string, string> = {
  '1': 'direct',
  '2': 'search',
  '3': 'website',
  '6': 'campaign',
  '7': 'social',
  '8': 'ai',
};

/**
 * Entry and exit rows also carry the page's own columns, which describe
 * everyone who viewed it. These describe the visits that started or ended there.
 * Matomo has no bounce rate for exits: its page rate is per entrance.
 */
const COLUMNS_BY_METHOD: Record<
  string,
  Record<string, string | undefined> | undefined
> = {
  'Actions.getEntryPageUrls': {
    sessions: 'entry_nb_visits',
    activeUsers: 'entry_nb_uniq_visitors',
    bounceRate: 'bounce_rate',
  },
  'Actions.getExitPageUrls': {
    sessions: 'exit_nb_visits',
    activeUsers: 'exit_nb_uniq_visitors',
    bounceRate: undefined,
  },
};

/** For each location dimension: the name column and the code column. */
const LOCATION_FIELDS: Record<string, { name: string; code: string }> = {
  country: { name: 'country_name', code: 'country' },
  region: { name: 'region_name', code: 'region' },
  city: { name: 'city_name', code: 'city' },
};

const NOT_SET = '(not set)';
const NOT_PROVIDED = '(not provided)';

function reportMethodForDimensions(dimensions: string[]): string {
  if (dimensions.length === 0) {
    return 'VisitsSummary.get';
  }
  if (dimensions.every((dimension) => dimension === 'date')) {
    return 'VisitsSummary.get';
  }
  if (dimensions.every(isPageDimension)) {
    return 'Actions.getPageUrls';
  }
  if (
    dimensions.every(
      (dimension) =>
        dimension === 'sessionSource' || dimension === 'sessionMedium',
    )
  ) {
    return 'Referrers.getAll';
  }
  if (dimensions.every((name) => name === 'sessionDefaultChannelGroup')) {
    return 'Referrers.getReferrerType';
  }
  if (dimensions.every((name) => name === 'landingPage')) {
    return 'Actions.getEntryPageUrls';
  }
  if (dimensions.every((name) => name === 'exitPage')) {
    return 'Actions.getExitPageUrls';
  }
  if (dimensions.every((name) => name === 'deviceCategory')) {
    return 'DevicesDetection.getType';
  }
  // Matomo groups cities within a region and regions within a country. Leaving
  // the wider place out would return the same name in several rows.
  const places = dimensions.every((name) => name in LOCATION_FIELDS)
    ? [...dimensions].sort().join()
    : '';
  if (places === 'country') return 'UserCountry.getCountry';
  if (places === 'country,region') return 'UserCountry.getRegion';
  if (places === 'city,country,region') return 'UserCountry.getCity';
  throw new NotSupportedError(
    `Matomo report dimensions (${dimensions.join(', ')})`,
    PROVIDER,
  );
}

function isPageDimension(dimension: { name: string } | string): boolean {
  const name = typeof dimension === 'string' ? dimension : dimension.name;
  return [
    'pagePath',
    'pageTitle',
    'unifiedScreenName',
    'unifiedPagePathScreen',
  ].includes(name);
}

function dimensionValue(row: MatomoRow, name: string): string {
  switch (name) {
    case 'date':
      return readString(row.date) ?? '';
    case 'pagePath':
    case 'unifiedPagePathScreen':
    case 'landingPage':
    case 'exitPage':
      return readString(row.url) ?? readString(row.label) ?? '';
    case 'pageTitle':
    case 'unifiedScreenName':
      return (
        readString(row.pageTitle) ??
        readString(row.title) ??
        readString(row.label) ??
        ''
      );
    case 'sessionSource':
      if (isHiddenSearchTerm(row)) return NOT_PROVIDED;
      return (
        readString(row.label) ??
        readString(row.referer_name) ??
        readString(row.refererName) ??
        ''
      );
    case 'sessionMedium':
      return channelName(row.referer_type ?? row.refererType ?? row.type);
    case 'sessionDefaultChannelGroup':
      return channelName(row.referrer_type ?? row.label);
    case 'deviceCategory':
      return knownOrNotSet(readString(row.label));
    case 'country':
    case 'region':
    case 'city':
      return locationValue(row, name);
    default:
      return readString(row[name]) ?? '';
  }
}

function channelName(value: unknown): string {
  const type = readString(value) ?? '';
  return CHANNEL_BY_REFERRER_TYPE[type] ?? type;
}

/** Search engines rarely pass the search term on. Matomo then labels the visit. */
function isHiddenSearchTerm(row: MatomoRow): boolean {
  if (channelName(row.referer_type ?? row.refererType) !== 'search') {
    return false;
  }
  const label = readString(row.label);
  return !label || label === 'Keyword not defined';
}

function knownOrNotSet(value: string | undefined): string {
  return !value || value.toLowerCase() === 'unknown' ? NOT_SET : value;
}

function locationValue(row: MatomoRow, name: string): string {
  const fields = LOCATION_FIELDS[name];
  if (row[fields.code] === 'xx' || row.code === 'xx') return NOT_SET;
  // Only the country report names its rows by label alone.
  const label = name === 'country' ? readString(row.label) : undefined;
  return knownOrNotSet(readString(row[fields.name]) ?? label);
}

/** A metric cell, marked `missing` when Matomo did not report the metric. */
function reportMetric(
  row: MatomoRow,
  name: string,
  method: string,
): { value: string; missing?: boolean } {
  const columns = COLUMNS_BY_METHOD[method];
  let raw = rawMetric(row, name);
  if (columns && name in columns) {
    const column = columns[name];
    raw = column ? row[column] : undefined;
  } else if (name === 'activeUsers') {
    // `nb_users` counts logged-in user IDs, so it does not stand in for visitors.
    raw = row.nb_uniq_visitors;
  }

  const value = readNumber(raw);
  if (value !== undefined) return { value: String(value) };
  // An empty day is an observed day without visits, so its zeros are real.
  const empty = Object.keys(row).every((key) => key === 'date');
  return empty ? { value: '0' } : { value: '0', missing: true };
}

function rawMetric(row: MatomoRow, name: string): unknown {
  switch (name) {
    case 'activeUsers':
      return row.nb_uniq_visitors ?? row.nb_users;
    case 'sessions':
      return row.nb_visits;
    case 'bounceRate':
      return row.bounce_rate;
    case 'averageSessionDuration':
      return row.avg_time_on_site;
    case 'screenPageViews':
      return row.nb_hits ?? row.nb_pageviews;
    default:
      return row[name];
  }
}

function metricValue(row: MatomoRow, name: string): string {
  return readNumericString(rawMetric(row, name));
}

function realtimeMetricValue(row: MatomoRow, name: string): string {
  switch (name) {
    case 'activeUsers':
      return readNumericString(row.visitors ?? row.nb_uniq_visitors);
    case 'sessions':
      return readNumericString(row.visits ?? row.nb_visits);
    case 'screenPageViews':
      return readNumericString(row.actions ?? row.nb_hits ?? row.nb_pageviews);
    default:
      return metricValue(row, name);
  }
}

function metricType(name: string): string {
  return name === 'bounceRate' ? 'TYPE_FLOAT' : 'TYPE_INTEGER';
}

function readString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return undefined;
}

function readNumericString(value: unknown): string {
  return String(readNumber(value) ?? 0);
}

function readNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return undefined;

  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes(':')) return parseDurationSeconds(trimmed);

  const numeric = Number(trimmed.replace('%', ''));
  return Number.isFinite(numeric) ? numeric : undefined;
}

function parseDurationSeconds(value: string): number {
  const parts = value.split(':').map((part) => Number(part));
  if (parts.some((part) => !Number.isFinite(part))) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function realtimePageRows(
  response: unknown,
  dimensions: { name: string }[],
  metrics: { name: string }[],
  limit: number,
): {
  dimensionValues: { value: string }[];
  metricValues: { value: string }[];
}[] {
  const pageCounts = new Map<string, MatomoRow & { visitors: Set<string> }>();
  const visits = normalizeMatomoRows(response);

  for (const visit of visits) {
    const visitorId =
      readString(visit.visitorId) ?? readString(visit.idVisit) ?? '';
    const actions = Array.isArray(visit.actionDetails)
      ? visit.actionDetails.filter(isRecord)
      : [];

    for (const action of actions) {
      const title =
        readString(action.pageTitle) ??
        readString(action.title) ??
        readString(action.url) ??
        '';
      const url = readString(action.url) ?? title;
      const key = `${title}\u0000${url}`;
      const existing = pageCounts.get(key) ?? {
        pageTitle: title,
        url,
        visitors: new Set<string>(),
        actions: 0,
      };
      existing.actions = Number(existing.actions ?? 0) + 1;
      if (visitorId) existing.visitors.add(visitorId);
      pageCounts.set(key, existing);
    }
  }

  return [...pageCounts.values()]
    .sort((a, b) => Number(b.actions ?? 0) - Number(a.actions ?? 0))
    .slice(0, limit)
    .map((row) => ({
      dimensionValues: dimensions.map((dimension) => ({
        value: dimensionValue(row, dimension.name),
      })),
      metricValues: metrics.map((metric) => ({
        value:
          metric.name === 'activeUsers'
            ? String(row.visitors.size)
            : realtimeMetricValue(row, metric.name),
      })),
    }));
}
