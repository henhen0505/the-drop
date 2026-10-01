import { Construct } from 'constructs';
import { CfnOutput, RemovalPolicy } from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';

export interface DeployArtifactsConstructProps {
  envName: string;
}

/**
 * S3 bucket for the zip bundles the deploy workflow hands to Elastic
 * Beanstalk. Deterministic name so the workflow can reference it without a
 * GitHub secret. The workflow's IAM user lives outside this stack.
 */
export class DeployArtifactsConstruct extends Construct {
  constructor(scope: Construct, id: string, props: DeployArtifactsConstructProps) {
    super(scope, id);

    const bucket = new s3.Bucket(this, 'DeployArtifactsBucket', {
      bucketName: `the-drop-deploy-artifacts-${props.envName}`.toLowerCase(),
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      // Not DESTROY + autoDeleteObjects: that's implemented with a CDK-provisioned
      // Lambda, and this stack has none (decisions.md #12). After `cdk destroy`
      // the bucket has to be emptied and deleted by hand.
      removalPolicy: RemovalPolicy.RETAIN,
      // No expiry rule: EB re-reads the live version's bundle from here
      // whenever it launches an instance, so an expired zip would break
      // instance replacement on an environment that hasn't deployed recently.
    });

    new CfnOutput(this, 'DeployArtifactsBucketName', {
      value: bucket.bucketName,
      description: 'S3 bucket for EB deployment artifacts',
    });
  }
}
