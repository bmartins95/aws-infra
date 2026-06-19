/// <reference path=".sst/platform/config.d.ts" />

export default $config({
  app(input) {
    return {
      name: "infra",
      removal: input?.stage === "production" ? "retain" : "remove",
      protect: ["production"].includes(input?.stage),
      home: "aws",
    };
  },
  async run() {
    const vpc = new sst.aws.Vpc("MainVpc");

    const db = new sst.aws.Postgres.v1("MainDb", {
      vpc,
      scaling: { min: "0 ACU", max: "4 ACU" },
    });

    const bucket = new sst.aws.Bucket("Backups");

    const auth = new sst.aws.CognitoUserPool("Auth", {
      usernames: ["email"],
    });

    return {
      DbUrl: db.url,
      BucketName: bucket.name,
      UserPoolId: auth.id,
    };
  },
});
