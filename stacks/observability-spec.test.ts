import { test } from "node:test";
import assert from "node:assert/strict";
import { alarmSpecs, dashboardBody, NAMESPACE, type AlarmSpec, type ObservabilityConfig } from "./observability-spec.ts";

const config: ObservabilityConfig = {
  functionPrefix: "crypto-assist-backend-prod",
  providers: {
    coingecko: { monthlyQuota: 10000, quotaStages: ["dev", "stg", "prod"] },
    zerion: { minRemainingPct: 20, quotaStages: ["dev", "prod"] },
    paddle: {},
  },
  counters: { ConnectionSyncFailures: { threshold: 5, periodMinutes: 60 } },
};

function byName(specs: AlarmSpec[], slug: string): AlarmSpec {
  const spec = specs.find(s => s.slug === slug);
  assert.ok(spec, `missing alarm ${slug}`);
  return spec;
}

test("names every alarm after the app and stage", () => {
  const specs = alarmSpecs("datum", "prod", config);
  assert.deepEqual(
    specs.map(s => s.name),
    [
      "datum-prod-api-rate-limited",
      "datum-prod-api-failures",
      "datum-prod-backend-errors",
      "datum-prod-web-errors",
      "datum-prod-job-errors",
      "datum-prod-ConnectionSyncFailures",
      "datum-prod-coingecko-quota-pace",
      "datum-prod-zerion-quota-remaining",
    ],
  );
  assert.ok(specs.every(s => s.name === `datum-prod-${s.slug}`));
});

test("sums rate-limited calls across every provider", () => {
  const spec = byName(alarmSpecs("datum", "dev", config), "api-rate-limited");
  assert.equal(spec.threshold, 1);
  assert.equal(spec.comparisonOperator, "GreaterThanOrEqualToThreshold");
  const metrics = spec.metricQueries.filter(q => q.metric);
  assert.deepEqual(metrics.map(q => q.metric?.dimensions.Provider), ["coingecko", "zerion", "paddle"]);
  assert.ok(metrics.every(q => q.metric?.namespace === NAMESPACE && q.metric.dimensions.Stage === "dev" && q.returnData === false));
  const total = spec.metricQueries.at(-1);
  assert.deepEqual(total, { id: "total", expression: "SUM([m0,m1,m2])", returnData: true });
});

test("error alarms read the Errors metric by source", () => {
  const specs = alarmSpecs("datum", "dev", config);
  const web = byName(specs, "web-errors");
  assert.equal(web.threshold, 20);
  assert.deepEqual(web.metricQueries, [
    {
      id: "m0",
      returnData: true,
      metric: { namespace: NAMESPACE, metricName: "Errors", dimensions: { App: "datum", Stage: "dev", Source: "web" }, period: 900, stat: "Sum" },
    },
  ]);
  assert.equal(byName(specs, "backend-errors").threshold, 5);
  assert.equal(byName(specs, "job-errors").metricQueries[0].metric?.period, 300);
});

test("app counters use their own threshold and period", () => {
  const spec = byName(alarmSpecs("datum", "dev", config), "ConnectionSyncFailures");
  assert.equal(spec.threshold, 5);
  assert.deepEqual(spec.metricQueries[0].metric?.dimensions, { App: "datum", Stage: "dev" });
  assert.equal(spec.metricQueries[0].metric?.period, 3600);
});

test("the quota pace alarm sums the stages that share the key", () => {
  const spec = byName(alarmSpecs("datum", "prod", config), "coingecko-quota-pace");
  assert.equal(spec.threshold, 266);
  const stages = spec.metricQueries.filter(q => q.metric).map(q => q.metric?.dimensions.Stage);
  assert.deepEqual(stages, ["dev", "stg", "prod"]);
  assert.equal(spec.metricQueries[0].metric?.period, 86400);
  assert.equal(spec.metricQueries.at(-1)?.expression, "SUM([m0,m1,m2])");
});

test("the remaining-quota alarm takes the lowest reading across stages", () => {
  const spec = byName(alarmSpecs("datum", "prod", config), "zerion-quota-remaining");
  assert.equal(spec.comparisonOperator, "LessThanThreshold");
  assert.equal(spec.threshold, 20);
  assert.equal(spec.metricQueries[0].metric?.stat, "Minimum");
  assert.equal(spec.metricQueries.at(-1)?.expression, "MIN([m0,m1])");
});

test("quota alarms default to the deploying stage", () => {
  const spec = byName(alarmSpecs("datum", "dev", { functionPrefix: "x", providers: { coingecko: { monthlyQuota: 3000 } } }), "coingecko-quota-pace");
  assert.deepEqual(spec.metricQueries.filter(q => q.metric).map(q => q.metric?.dimensions.Stage), ["dev"]);
});

test("the quota-pace alarm can count a units metric instead of calls", () => {
  const providers = { alchemy: { monthlyQuota: 30_000_000, quotaMetric: "AlchemyComputeUnits", quotaStages: ["dev", "prod"] } };
  const spec = byName(alarmSpecs("datum", "prod", { functionPrefix: "x", providers }), "alchemy-quota-pace");
  assert.equal(spec.threshold, 800_000);
  assert.deepEqual(spec.metricQueries.filter(q => q.metric).map(q => q.metric?.metricName), ["AlchemyComputeUnits", "AlchemyComputeUnits"]);
  assert.deepEqual(spec.metricQueries.filter(q => q.metric).map(q => q.metric?.dimensions.Provider), ["alchemy", "alchemy"]);
  assert.equal(spec.metricQueries.at(-1)?.expression, "SUM([m0,m1])");
  assert.match(spec.description, /AlchemyComputeUnits/);
});

test("without providers or counters only the error alarms exist", () => {
  const specs = alarmSpecs("site", "dev", { functionPrefix: "site-dev" });
  assert.deepEqual(specs.map(s => s.slug), ["backend-errors", "web-errors", "job-errors"]);
});

test("sesReputation alarms on the account-wide SES bounce and complaint rates", () => {
  const specs = alarmSpecs("datum", "prod", { functionPrefix: "datum-prod", sesReputation: true });
  const bounce = byName(specs, "ses-bounce-rate");
  const complaint = byName(specs, "ses-complaint-rate");
  assert.equal(bounce.threshold, 0.05);
  assert.equal(complaint.threshold, 0.001);
  assert.deepEqual(bounce.metricQueries, [{
    id: "m0",
    returnData: true,
    metric: { namespace: "AWS/SES", metricName: "Reputation.BounceRate", dimensions: {}, period: 3600, stat: "Maximum" },
  }]);
  assert.equal(complaint.metricQueries[0].metric?.metricName, "Reputation.ComplaintRate");
});

type Widget = { type: string; properties: Record<string, unknown> };

test("the dashboard charts providers, errors, counters and Lambda health", () => {
  const body = dashboardBody("datum", "dev", "us-east-1", config, ["/aws/lambda/crypto-assist-backend-dev-Api"]) as { widgets: Widget[] };
  const titles = body.widgets.map(w => w.properties.title).filter(Boolean);
  assert.deepEqual(titles, [
    "External API calls per hour",
    "Failed and rate-limited calls",
    "Calls in the last 30 days (this stage)",
    "Quota remaining (%)",
    "Errors by source",
    "App counters",
    "Lambda invocations",
    "Lambda errors and timeouts",
    "Lambda max duration (ms)",
    "Lambda throttles",
    "Latest errors and failed calls",
  ]);
  const calls = body.widgets[1].properties.metrics as unknown[][];
  assert.deepEqual(calls[0], [NAMESPACE, "ApiCalls", "App", "datum", "Stage", "dev", "Provider", "coingecko", { label: "coingecko" }]);
  const failures = body.widgets[2].properties.metrics as unknown[][];
  assert.deepEqual(failures.map(m => (m.at(-1) as { label: string }).label), [
    "coingecko failed",
    "zerion failed",
    "paddle failed",
    "coingecko 429",
    "zerion 429",
    "paddle 429",
  ]);
  const lambda = body.widgets.find(w => w.properties.title === "Lambda errors and timeouts");
  const [[search]] = lambda?.properties.metrics as { expression: string }[][];
  assert.equal(search.expression, `SEARCH('{AWS/Lambda,FunctionName} MetricName="Errors" crypto-assist-backend-prod', 'Sum', 300)`);
  const logs = body.widgets.at(-1) as Widget;
  assert.equal(logs.type, "log");
  assert.match(String(logs.properties.query), /^SOURCE '\/aws\/lambda\/crypto-assist-backend-dev-Api' \| fields @timestamp/);
});

test("every metric widget lists each metric as an array, as PutDashboard requires", () => {
  const body = dashboardBody("datum", "dev", "us-east-1", config, ["/aws/lambda/x"]) as { widgets: Widget[] };
  const metricWidgets = body.widgets.filter(w => w.type === "metric");
  assert.ok(metricWidgets.length > 0);
  for (const widget of metricWidgets) {
    const metrics = widget.properties.metrics as unknown[];
    assert.ok(metrics.length > 0, `${String(widget.properties.title)} has no metrics`);
    for (const entry of metrics) {
      assert.ok(Array.isArray(entry), `${String(widget.properties.title)} has a metric that is not an array`);
    }
  }
});

test("the dashboard leaves out sections with nothing to show", () => {
  const body = dashboardBody("site", "dev", "us-east-1", { functionPrefix: "site-dev" }, []) as { widgets: Widget[] };
  const titles = body.widgets.map(w => w.properties.title).filter(Boolean);
  assert.deepEqual(titles, ["Errors by source", "Lambda invocations", "Lambda errors and timeouts", "Lambda max duration (ms)", "Lambda throttles"]);
});
