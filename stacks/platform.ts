export function createPlatform(stage: string) {
  const vpc = new sst.aws.Vpc("MainVpc");

  const db = new sst.aws.Postgres.v1("MainDb", {
    vpc,
    scaling: { min: "0 ACU", max: "4 ACU" },
  });

  // Publish DB connection info to SSM so app pipelines can wire Lambda → RDS
  new aws.ssm.Parameter("PlatformDbHost", {
    name: `/platform/${stage}/DbHost`,
    type: "String",
    value: db.host,
    overwrite: true,
  });

  new aws.ssm.Parameter("PlatformDbPort", {
    name: `/platform/${stage}/DbPort`,
    type: "String",
    value: db.port.apply(String),
    overwrite: true,
  });

  new aws.ssm.Parameter("PlatformDbSecretArn", {
    name: `/platform/${stage}/DbSecretArn`,
    type: "String",
    value: db.secretArn,
    overwrite: true,
  });

  return { vpc, db };
}
