import { App, Validations } from "aws-cdk-lib";
import { AwsSolutionsChecks } from "cdk-nag";
import { BackendStack } from "../lib/backend-stack.js";
import { TracingStack } from "../lib/tracing-stack.js";

const app = new App();
Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));

const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: "ap-southeast-2" };

const backend = new BackendStack(app, "ed-finder-backend", {
  stackName: "ed-finder-backend",
  description: "ED Finder backend - AgentCore harness, Gateway, Policy, Lambda tools, state and observability",
  env,
  terminationProtection: true,
  tags: { app: "ed-finder" },
});

new TracingStack(app, "ed-finder-tracing", {
  stackName: "ed-finder-tracing",
  description: "ED Finder - CloudWatch Transaction Search for the account and Region (aws/spans, KMS, 30-day retention)",
  env,
  terminationProtection: true,
  tags: { app: "ed-finder" },
  tracesKey: backend.tracesKey,
});
