/// <reference path=".sst/platform/config.d.ts" />

import { readFileSync, existsSync, readdirSync } from "fs";
import { join } from "path";
import { load as loadYaml } from "js-yaml";
import { createPlatform } from "./stacks/platform";
import { createAppStack, type AppConfig } from "./stacks/app-stack";

function loadAppConfigs(stage: string): AppConfig[] {
  const appsDir = join(process.cwd(), "apps");
  if (!existsSync(appsDir)) return [];

  const configs: AppConfig[] = [];
  for (const appName of readdirSync(appsDir)) {
    const yamlPath = join(appsDir, appName, `${stage}.yaml`);
    if (existsSync(yamlPath)) {
      configs.push(loadYaml(readFileSync(yamlPath, "utf-8")) as AppConfig);
    }
  }
  return configs;
}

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
    const stage = $app.stage;

    createPlatform(stage);

    const configs = loadAppConfigs(stage);
    for (const config of configs) {
      createAppStack(config, stage);
    }
  },
});
