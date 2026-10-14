import { alarmSpecs, dashboardBody, type ObservabilityConfig } from "./observability-spec.ts";

const REGION = "us-east-1";

// One alerts topic per stage, shared by every app. The address lives in SSM
// (/platform/{stage}/AlertEmail) so no personal e-mail is committed; "none"
// keeps the topic but sends nothing, for a stage that only needs dashboards.
export async function createAlertsTopic(stage: string) {
  const topic = new aws.sns.Topic("PlatformAlerts", { name: `platform-${stage}-alerts` });
  const { value: email } = await aws.ssm.getParameter({ name: `/platform/${stage}/AlertEmail` });
  if (email !== "none") {
    new aws.sns.TopicSubscription("PlatformAlertsEmail", { topic: topic.arn, protocol: "email", endpoint: email });
  }
  new aws.ssm.Parameter("PlatformAlertsTopicArn", {
    name: `/platform/${stage}/AlertsTopicArn`,
    type: "String",
    value: topic.arn,
    overwrite: true,
  });
  return topic;
}

export async function createObservability(
  config: ObservabilityConfig,
  app: string,
  stage: string,
  prefix: string,
  alertsTopic: aws.sns.Topic,
) {
  for (const spec of alarmSpecs(app, stage, config)) {
    new aws.cloudwatch.MetricAlarm(`${prefix}Alarm-${spec.slug}`, {
      name: spec.name,
      alarmDescription: spec.description,
      comparisonOperator: spec.comparisonOperator,
      threshold: spec.threshold,
      evaluationPeriods: 1,
      treatMissingData: "notBreaching",
      metricQueries: spec.metricQueries,
      alarmActions: [alertsTopic.arn],
      okActions: [alertsTopic.arn],
    });
  }

  // Looked up at deploy time: the app creates its Lambdas after this stack, so
  // the first deploy has none and the logs widget appears from the next one.
  const { logGroupNames } = await aws.cloudwatch.getLogGroups({ logGroupNamePrefix: `/aws/lambda/${config.functionPrefix}` });
  new aws.cloudwatch.Dashboard(`${prefix}Dashboard`, {
    dashboardName: `${app}-${stage}`,
    dashboardBody: JSON.stringify(dashboardBody(app, stage, REGION, config, logGroupNames)),
  });
}
