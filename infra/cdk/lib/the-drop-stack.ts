import { Construct } from 'constructs';
import { Stack, type StackProps } from 'aws-cdk-lib';
import { NetworkConstruct } from './constructs/vpc';
import { SecretsConstruct } from './constructs/secrets';
import { DatabaseConstruct } from './constructs/database';
import { ApiConstruct } from './constructs/api';
import { FrontendConstruct } from './constructs/frontend';
import { JobsConstruct } from './constructs/jobs';
import { ApiImageConstruct } from './constructs/api-image';
import { DeployArtifactsConstruct } from './constructs/deploy-artifacts';

export interface TheDropStackProps extends StackProps {
  envName: 'dev' | 'prod';
}

/**
 * Single stack, parameterized by environment context
 * (`cdk deploy --context env=dev|prod`), per architecture/decisions.md #9
 * and cdk-stack.md. No nested stacks -- unnecessary complexity at this
 * scale.
 */
export class TheDropStack extends Stack {
  constructor(scope: Construct, id: string, props: TheDropStackProps) {
    // Prod can't be deleted by an accidental `cdk destroy`; DEPLOY.md §7 turns it off first.
    super(scope, id, { ...props, terminationProtection: props.envName === 'prod' });

    const { envName } = props;

    // Prod is the only environment with a distribution (cdk-stack.md's environment table). One flag
    // drives the origin lockdown, the proxy hop count and the distribution so they can't disagree.
    const behindCloudFront = envName === 'prod';

    const network = new NetworkConstruct(this, 'Network', {
      envName,
      cloudFrontOnly: behindCloudFront,
    });

    const secrets = new SecretsConstruct(this, 'Secrets', { envName });

    const database = new DatabaseConstruct(this, 'Database', {
      envName,
      vpc: network.vpc,
      securityGroup: network.databaseSecurityGroup,
      secrets,
    });

    const jobs = new JobsConstruct(this, 'Jobs', { envName });

    const apiImage = new ApiImageConstruct(this, 'ApiImage', { envName });

    const api = new ApiConstruct(this, 'Api', {
      envName,
      vpc: network.vpc,
      securityGroup: network.apiSecurityGroup,
      database: database.instance,
      secrets,
      jobQueue: jobs.queue,
      imageRepository: apiImage.repository,
      trustProxyHops: behindCloudFront ? 2 : 1,
    });

    new FrontendConstruct(this, 'Frontend', {
      envName,
      apiEnvironment: api.environment,
      apiOriginDomain: api.originDomain,
      secrets,
      createDistribution: behindCloudFront,
    });

    new DeployArtifactsConstruct(this, 'DeployArtifacts', { envName });
  }
}
