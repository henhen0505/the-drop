import { Construct } from 'constructs';
import { CfnOutput, RemovalPolicy } from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';

export interface ApiImageConstructProps {
  envName: string;
}

/**
 * ECR repository for the API image. The image is built off the instance (a t3.micro can't build
 * it, DEPLOY.md 6g), pushed here tagged with the commit SHA, and EB only pulls and runs it.
 * Deterministic name so the deploy script and workflow can reference it without a secret.
 */
export class ApiImageConstruct extends Construct {
  readonly repository: ecr.Repository;

  constructor(scope: Construct, id: string, props: ApiImageConstructProps) {
    super(scope, id);

    this.repository = new ecr.Repository(this, 'Repository', {
      repositoryName: `the-drop-api-${props.envName}`.toLowerCase(),
      imageScanOnPush: true,
      // Tags are commit SHAs. A tag that can't move means a version label always names the same
      // image, so rollback and instance replacement run what was tested.
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      // Default AES256 encryption: no KMS key to pay for.
      lifecycleRules: [{ description: 'Keep the newest 20 images', maxImageCount: 20 }],
      // Like the artifacts bucket: not DESTROY + emptyOnDelete, which needs a CDK-provisioned
      // Lambda this stack doesn't have. After `cdk destroy`, delete the repository by hand.
      removalPolicy: RemovalPolicy.RETAIN,
    });

    new CfnOutput(this, 'ApiRepositoryUri', {
      value: this.repository.repositoryUri,
      description: 'ECR repository for the API image',
    });
  }
}
