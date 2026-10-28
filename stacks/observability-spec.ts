// Alarm and dashboard definitions for an app's `observability:` YAML block.
// Kept free of SST/Pulumi globals so they can be unit-tested with
// `node --test stacks/observability-spec.test.ts`. Metric names and
// dimensions follow the contract in bmartins95/observability's README.

export const NAMESPACE = "Observability";

export interface ProviderConfig {
  // Account-wide monthly quota; alarms when a day's usage runs ahead of 80% of it.
  monthlyQuota?: number;
  // Metric that monthlyQuota counts, for providers that bill in units rather than calls. Defaults to ApiCalls.
  quotaMetric?: string;
  // Alarms when the provider's own remaining-quota header drops below this percent.
  minRemainingPct?: number;
  // Stages that share this provider's key, summed for the quota alarms. Defaults to this stage only.
  quotaStages?: string[];
}

export interface CounterConfig {
  threshold: number;
  periodMinutes: number;
}

export interface ObservabilityConfig {
  // Lambda function name prefix the dashboard charts, e.g. "crypto-assist-backend-dev".
  functionPrefix: string;
  providers?: Record<string, ProviderConfig>;
  counters?: Record<string, CounterConfig>;
  // SES bounce and complaint rates are account-wide, so set this on one stage only.
  sesReputation?: boolean;
}

export interface MetricQuery {
  id: string;
  expression?: string;
  returnData?: boolean;
  metric?: {
    namespace: string;
    metricName: string;
    dimensions: Record<string, string>;
    period: number;
    stat: string;
  };
}

export interface AlarmSpec {
  slug: string;
  name: string;
  description: string;
  comparisonOperator: "GreaterThanOrEqualToThreshold" | "LessThanThreshold";
  threshold: number;
  metricQueries: MetricQuery[];
}

interface Target {
  app: string;
  stage: string;
}

function metricQuery(id: string, target: Target, metricName: string, extra: Record<string, string>, period: number, stat: string): MetricQuery {
  return {
    id,
    returnData: false,
    metric: {
      namespace: NAMESPACE,
      metricName,
      dimensions: { App: target.app, Stage: target.stage, ...extra },
      period,
      stat,
    },
  };
}

function withTotal(queries: MetricQuery[], fn: "SUM" | "MIN"): MetricQuery[] {
  return [...queries, { id: "total", expression: `${fn}([${queries.map(q => q.id).join(",")}])`, returnData: true }];
}

function combined(target: Target, metricName: string, extras: Record<string, string>[], period: number, stat: string): MetricQuery[] {
  return withTotal(extras.map((extra, i) => metricQuery(`m${i}`, target, metricName, extra, period, stat)), "SUM");
}

function acrossStages(target: Target, provider: string, config: ProviderConfig, metricName: string, period: number, stat: string, fn: "SUM" | "MIN"): MetricQuery[] {
  const stages = config.quotaStages ?? [target.stage];
  return withTotal(stages.map((stage, i) => metricQuery(`m${i}`, { app: target.app, stage }, metricName, { Provider: provider }, period, stat)), fn);
}

export function alarmSpecs(app: string, stage: string, config: ObservabilityConfig): AlarmSpec[] {
  const target = { app, stage };
  const named = (slug: string) => ({ slug, name: `${app}-${stage}-${slug}` });
  const providers = Object.entries(config.providers ?? {});
  const perProvider = providers.map(([provider]) => ({ Provider: provider }));
  const specs: AlarmSpec[] = [];

  if (providers.length > 0) {
    specs.push(
      {
        ...named("api-rate-limited"),
        description: "An external API answered 429 (rate limited) in the last 5 minutes.",
        comparisonOperator: "GreaterThanOrEqualToThreshold",
        threshold: 1,
        metricQueries: combined(target, "ApiRateLimited", perProvider, 300, "Sum"),
      },
      {
        ...named("api-failures"),
        description: "10 or more external API calls failed in the last 15 minutes.",
        comparisonOperator: "GreaterThanOrEqualToThreshold",
        threshold: 10,
        metricQueries: combined(target, "ApiFailures", perProvider, 900, "Sum"),
      },
    );
  }

  const errorAlarms: [string, number, number, string][] = [
    ["backend", 5, 900, "5 or more backend errors in the last 15 minutes."],
    ["web", 20, 900, "20 or more front-end errors in the last 15 minutes."],
    ["job", 1, 300, "A scheduled job failed."],
  ];
  for (const [source, threshold, period, description] of errorAlarms) {
    specs.push({
      ...named(`${source}-errors`),
      description,
      comparisonOperator: "GreaterThanOrEqualToThreshold",
      threshold,
      metricQueries: [{ ...metricQuery("m0", target, "Errors", { Source: source }, period, "Sum"), returnData: true }],
    });
  }

  for (const [counter, { threshold, periodMinutes }] of Object.entries(config.counters ?? {})) {
    specs.push({
      ...named(counter),
      description: `${counter} reached ${threshold} in ${periodMinutes} minutes.`,
      comparisonOperator: "GreaterThanOrEqualToThreshold",
      threshold,
      metricQueries: [{ ...metricQuery("m0", target, counter, {}, periodMinutes * 60, "Sum"), returnData: true }],
    });
  }

  for (const [provider, providerConfig] of providers) {
    if (providerConfig.monthlyQuota !== undefined) {
      specs.push({
        ...named(`${provider}-quota-pace`),
        description: `${provider}: ${providerConfig.quotaMetric ?? "calls"} in the last day are on pace to pass 80% of the monthly quota (${providerConfig.monthlyQuota}).`,
        comparisonOperator: "GreaterThanOrEqualToThreshold",
        threshold: Math.floor((providerConfig.monthlyQuota * 0.8) / 30),
        metricQueries: acrossStages(target, provider, providerConfig, providerConfig.quotaMetric ?? "ApiCalls", 86400, "Sum", "SUM"),
      });
    }
    if (providerConfig.minRemainingPct !== undefined) {
      specs.push({
        ...named(`${provider}-quota-remaining`),
        description: `${provider}: less than ${providerConfig.minRemainingPct}% of the quota remains.`,
        comparisonOperator: "LessThanThreshold",
        threshold: providerConfig.minRemainingPct,
        metricQueries: acrossStages(target, provider, providerConfig, "ApiQuotaRemainingPct", 3600, "Minimum", "MIN"),
      });
    }
  }

  if (config.sesReputation) {
    // SES reviews an account at 5% bounces or 0.1% complaints and can pause sending at 10% and 0.5%.
    const reputation: [string, string, number, string][] = [
      ["ses-bounce-rate", "Reputation.BounceRate", 0.05, "SES bounce rate reached 5%. SES pauses sending at 10%."],
      ["ses-complaint-rate", "Reputation.ComplaintRate", 0.001, "SES complaint rate reached 0.1%. SES pauses sending at 0.5%."],
    ];
    for (const [slug, metricName, threshold, description] of reputation) {
      specs.push({
        ...named(slug),
        description,
        comparisonOperator: "GreaterThanOrEqualToThreshold",
        threshold,
        metricQueries: [{
          id: "m0",
          returnData: true,
          metric: { namespace: "AWS/SES", metricName, dimensions: {}, period: 3600, stat: "Maximum" },
        }],
      });
    }
  }

  return specs;
}

type WidgetMetric = (string | Record<string, string>)[];

function customMetrics(
  app: string,
  stage: string,
  metricName: string,
  extras: Record<string, string>[],
  label: (value: string) => string = value => value,
): WidgetMetric[] {
  return extras.map(extra => {
    const [value] = Object.values(extra);
    return [NAMESPACE, metricName, "App", app, "Stage", stage, ...Object.entries(extra).flat(), { label: label(value) }];
  });
}

// Each entry of a widget's `metrics` is itself an array, even when it holds only an expression.
// The prefix stays unquoted: CloudWatch search finds nothing for a quoted partial name.
function lambdaSearch(prefix: string, metricName: string, stat: string, id: string): Record<string, string>[][] {
  return [[{ expression: `SEARCH('{AWS/Lambda,FunctionName} MetricName="${metricName}" ${prefix}', '${stat}', 300)`, id }]];
}

const ERROR_LOG_QUERY = [
  "fields @timestamp, severity, kind, message, source, provider, status, outcome, route, request_id",
  '| filter severity = "ERROR" or kind = "error" or outcome in ["failed", "rate_limited", "error"]',
  "| sort @timestamp desc",
  "| limit 50",
].join("\n");

export function dashboardBody(app: string, stage: string, region: string, config: ObservabilityConfig, logGroups: string[]): object {
  const providers = Object.keys(config.providers ?? {}).map(provider => ({ Provider: provider }));
  const counters = Object.keys(config.counters ?? {});
  const metricWidget = (title: string, metrics: unknown[], stat: string, period: number, extra: object = {}) => ({
    type: "metric",
    width: 12,
    height: 6,
    properties: { title, metrics, stat, period, region, view: "timeSeries", ...extra },
  });

  const widgets: object[] = [
    {
      type: "text",
      width: 24,
      height: 2,
      properties: {
        markdown: `# ${app} · ${stage}\nExternal API usage, errors and Lambda health. Times are UTC. To follow one request, search for its request_id in Logs Insights.`,
      },
    },
  ];

  if (providers.length > 0) {
    widgets.push(
      metricWidget("External API calls per hour", customMetrics(app, stage, "ApiCalls", providers), "Sum", 3600, { stacked: true }),
      metricWidget(
        "Failed and rate-limited calls",
        [
          ...customMetrics(app, stage, "ApiFailures", providers, provider => `${provider} failed`),
          ...customMetrics(app, stage, "ApiRateLimited", providers, provider => `${provider} 429`),
        ],
        "Sum",
        900,
      ),
      {
        type: "metric",
        width: 12,
        height: 4,
        properties: {
          title: "Calls in the last 30 days (this stage)",
          metrics: customMetrics(app, stage, "ApiCalls", providers),
          stat: "Sum",
          period: 2592000,
          region,
          view: "singleValue",
          setPeriodToTimeRange: true,
        },
      },
      metricWidget("Quota remaining (%)", customMetrics(app, stage, "ApiQuotaRemainingPct", providers), "Minimum", 3600, {
        yAxis: { left: { min: 0, max: 100 } },
      }),
    );
  }

  widgets.push(
    metricWidget(
      "Errors by source",
      customMetrics(app, stage, "Errors", [{ Source: "backend" }, { Source: "web" }, { Source: "job" }]),
      "Sum",
      900,
    ),
  );

  if (counters.length > 0) {
    widgets.push(
      metricWidget(
        "App counters",
        counters.map(counter => [NAMESPACE, counter, "App", app, "Stage", stage, { label: counter }]),
        "Sum",
        3600,
      ),
    );
  }

  widgets.push(
    metricWidget("Lambda invocations", lambdaSearch(config.functionPrefix, "Invocations", "Sum", "inv"), "Sum", 300),
    metricWidget("Lambda errors and timeouts", lambdaSearch(config.functionPrefix, "Errors", "Sum", "err"), "Sum", 300),
    metricWidget("Lambda max duration (ms)", lambdaSearch(config.functionPrefix, "Duration", "Maximum", "dur"), "Maximum", 300),
    metricWidget("Lambda throttles", lambdaSearch(config.functionPrefix, "Throttles", "Sum", "thr"), "Sum", 300),
  );

  if (logGroups.length > 0) {
    widgets.push({
      type: "log",
      width: 24,
      height: 8,
      properties: {
        title: "Latest errors and failed calls",
        query: `${logGroups.map(group => `SOURCE '${group}'`).join(" | ")} | ${ERROR_LOG_QUERY}`,
        region,
        view: "table",
      },
    });
  }

  return { widgets };
}
