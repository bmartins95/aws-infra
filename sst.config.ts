/// <reference path=".sst/platform/config.d.ts" />

export default $config({
  app(input) {
    return {
      name: "infra",
      removal: input?.stage === "prod" ? "retain" : "remove",
      protect: input?.stage === "prod",
      home: "aws",
    };
  },
  async run() {
    const { readFileSync, existsSync, readdirSync } = await import("fs");
    const { join } = await import("path");
    const { load: loadYaml } = await import("js-yaml");
    const { createPlatform } = await import("./stacks/platform");
    const { createAppStack, toPascalCase } = await import("./stacks/app-stack");
    const { createAlertsTopic, createObservability } = await import("./stacks/observability");

    const stage = $app.stage;

    createPlatform(stage);
    const alertsTopic = await createAlertsTopic(stage);

    const appsDir = join(process.cwd(), "apps");
    if (existsSync(appsDir)) {
      for (const appName of readdirSync(appsDir)) {
        const yamlPath = join(appsDir, appName, `${stage}.yaml`);
        if (existsSync(yamlPath)) {
          const config = loadYaml(readFileSync(yamlPath, "utf-8")) as Parameters<typeof createAppStack>[0];
          await createAppStack(config, stage);
          if (config.observability) {
            await createObservability(config.observability, config.name, stage, toPascalCase(config.name), alertsTopic);
          }
        }
      }
    }
  },
});
