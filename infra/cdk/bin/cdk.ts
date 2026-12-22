#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { TheDropStack } from '../lib/the-drop-stack';

const app = new App();

const envName = app.node.tryGetContext('env') ?? 'dev';
if (envName !== 'dev' && envName !== 'prod') {
  throw new Error(`Invalid --context env=${envName}; expected "dev" or "prod"`);
}

// Deliberately environment-agnostic (no account/region): CDK falls back to
// CloudFormation pseudo-parameters (Fn::GetAZs, etc.) instead of doing
// account-specific lookups, so `cdk synth` works without live AWS
// credentials. The region then comes from the CDK CLI's environment: set AWS_REGION and the
// profile's region (docs/DEPLOY.md section 1), or it falls back to us-east-1. CDK_DEFAULT_REGION
// does not steer it.
new TheDropStack(app, `TheDropStack-${envName}`, {
  envName,
  description: `The Drop -- ${envName} environment`,
});
