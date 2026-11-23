import { auroraSpec } from "./aurora-spec.ts";

export function createPlatform(stage: string) {
  // NAT instance (cheap t4g.nano) gives Lambdas in private subnets outbound internet.
  // Required so the backend can reach public endpoints from inside the VPC: Cognito
  // JWKS (token validation), CoinGecko (prices), and Secrets Manager. Without it,
  // every authenticated request hangs on the JWKS fetch until the Lambda times out.
  const vpc = new sst.aws.Vpc("MainVpc", { nat: "ec2" });

  // Security group for Lambda functions that need DB access
  const lambdaSg = new aws.ec2.SecurityGroup("LambdaSg", {
    vpcId: vpc.nodes.vpc.id,
    description: "Lambda functions with DB access",
    egress: [{ protocol: "-1", fromPort: 0, toPort: 0, cidrBlocks: ["0.0.0.0/0"], description: "All outbound" }],
  });

  // Dedicated security group for RDS — only allows inbound from Lambda SG
  const dbSg = new aws.ec2.SecurityGroup("DbSg", {
    vpcId: vpc.nodes.vpc.id,
    description: "RDS Aurora cluster",
    ingress: [{
      protocol: "tcp",
      fromPort: 5432,
      toPort: 5432,
      securityGroups: [lambdaSg.id],
      description: "PostgreSQL from Lambda SG",
    }],
    egress: [{ protocol: "-1", fromPort: 0, toPort: 0, cidrBlocks: ["0.0.0.0/0"], description: "All outbound" }],
  });

  const aurora = auroraSpec(stage);
  const rdsKey = aws.kms.getAliasOutput({ name: "alias/aws/rds" });
  const db = new sst.aws.Postgres.v1("MainDb", {
    vpc,
    scaling: { min: `${aurora.minAcu} ACU`, max: "4 ACU" },
    transform: {
      cluster: (args) => {
        // Replace SST's auto-created SG with our explicit DbSg so Lambda can connect
        args.vpcSecurityGroupIds = [dbSg.id];
        args.storageEncrypted = true;
        // A restore from an unencrypted snapshot is only encrypted when it names a key.
        args.kmsKeyId = rdsKey.targetKeyArn;
        args.snapshotIdentifier = aurora.snapshotIdentifier;
        args.backupRetentionPeriod = aurora.backupRetentionPeriod;
        args.deletionProtection = aurora.deletionProtection;
      },
    },
  });

  new aws.ssm.Parameter("PlatformVpcId", {
    name: `/platform/${stage}/VpcId`,
    type: "String",
    value: vpc.nodes.vpc.id,
    overwrite: true,
  });

  new aws.ssm.Parameter("PlatformVpcPrivateSubnets", {
    name: `/platform/${stage}/VpcPrivateSubnetIds`,
    type: "String",
    value: $util.all(vpc.privateSubnets).apply(subnets => subnets.join(",")),
    overwrite: true,
  });

  new aws.ssm.Parameter("PlatformLambdaSgId", {
    name: `/platform/${stage}/LambdaSgId`,
    type: "String",
    value: lambdaSg.id,
    overwrite: true,
  });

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
