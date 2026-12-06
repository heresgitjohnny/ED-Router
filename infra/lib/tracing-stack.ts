import { Stack, type StackProps, Validations } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import type * as kms from "aws-cdk-lib/aws-kms";
import * as logs from "aws-cdk-lib/aws-logs";
import * as xray from "aws-cdk-lib/aws-xray";
import * as cr from "aws-cdk-lib/custom-resources";
import type { Construct } from "constructs";

export interface TracingStackProps extends StackProps {
  /** Key for the aws/spans log group. X-Ray applies it only when it creates the log group at enable time. */
  tracesKey: kms.IKey;
}

/**
 * CloudWatch Transaction Search for the account and Region (design section 9, task 12.1).
 * Account-wide, so it is kept out of ed-finder-backend: a backend teardown must not turn it off.
 *
 * Deleting this stack turns Transaction Search off but keeps aws/spans. A later create of this stack then fails,
 * because SpansLogGroupKmsKeyId is only accepted while aws/spans does not exist. Remove that property before
 * re-creating, and use logs:AssociateKmsKey to set the key.
 */
export class TracingStack extends Stack {
  constructor(scope: Construct, id: string, props: TracingStackProps) {
    super(scope, id, props);
    const { account, region, partition } = this;
    const spansGroup = "aws/spans";

    const xrayToLogs = new logs.CfnResourcePolicy(this, "XRayLogResourcePolicy", {
      policyName: "TransactionSearchAccess",
      policyDocument: JSON.stringify({
        Version: "2012-10-17",
        Statement: [
          {
            Sid: "TransactionSearchXRayAccess",
            Effect: "Allow",
            Principal: { Service: "xray.amazonaws.com" },
            Action: "logs:PutLogEvents",
            Resource: [
              `arn:${partition}:logs:${region}:${account}:log-group:${spansGroup}:*`,
              `arn:${partition}:logs:${region}:${account}:log-group:/aws/application-signals/data:*`,
            ],
            Condition: {
              ArnLike: { "aws:SourceArn": `arn:${partition}:xray:${region}:${account}:*` },
              StringEquals: { "aws:SourceAccount": account },
            },
          },
        ],
      }),
    });

    const config = new xray.CfnTransactionSearchConfig(this, "TransactionSearchConfig", {
      // 1% of traces are indexed as trace summaries. Every span still lands in aws/spans for Logs Insights.
      indexingPercentage: 1,
      cloudWatchLogsConfiguration: { spansLogGroupKmsKeyId: props.tracesKey.keyArn },
    });
    config.node.addDependency(xrayToLogs);

    // X-Ray creates aws/spans with no expiry. Design: 30-day retention.
    const retention = new cr.AwsCustomResource(this, "SpansRetention", {
      onCreate: {
        service: "CloudWatchLogs",
        action: "putRetentionPolicy",
        parameters: { logGroupName: spansGroup, retentionInDays: 30 },
        physicalResourceId: cr.PhysicalResourceId.of(`${spansGroup}-retention`),
      },
      onUpdate: {
        service: "CloudWatchLogs",
        action: "putRetentionPolicy",
        parameters: { logGroupName: spansGroup, retentionInDays: 30 },
        physicalResourceId: cr.PhysicalResourceId.of(`${spansGroup}-retention`),
      },
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          actions: ["logs:PutRetentionPolicy"],
          resources: [`arn:${partition}:logs:${region}:${account}:log-group:${spansGroup}`, `arn:${partition}:logs:${region}:${account}:log-group:${spansGroup}:*`],
        }),
      ]),
      installLatestAwsSdk: false,
    });
    retention.node.addDependency(config);

    // cdk-nag acknowledgements. The AwsCustomResource provider is a stack-level singleton managed by aws-cdk-lib,
    // so its findings are acknowledged on the stack with the exact finding ids.
    const ack = (id: string, reason: string) => Validations.of(this).acknowledge({ id, reason });
    ack("AwsSolutions::AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole]",
      "CDK AwsCustomResource provider uses AWSLambdaBasicExecutionRole for its own logs.");
    ack("AwsSolutions::AwsSolutions-L1", "Runtime of the CDK-managed AwsCustomResource provider is set by aws-cdk-lib.");
    ack(`AwsSolutions::AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:logs:${region}:${account}:log-group:aws/spans:*]`,
      "PutRetentionPolicy on aws/spans only; the :* form is the log-group ARN suffix, not a wildcard over groups.");
  }
}
