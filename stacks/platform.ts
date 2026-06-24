export function createPlatform(stage: string) {
  const vpc = new sst.aws.Vpc("MainVpc");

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

  const db = new sst.aws.Postgres.v1("MainDb", {
    vpc,
    scaling: { min: "0 ACU", max: "4 ACU" },
    transform: {
      cluster: (args) => {
        // Replace SST's auto-created SG with our explicit DbSg so Lambda can connect
        args.vpcSecurityGroupIds = [dbSg.id];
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
