import { Construct } from 'constructs';
import { Stack } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as elasticbeanstalk from 'aws-cdk-lib/aws-elasticbeanstalk';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { SecretsConstruct } from './secrets';

export interface ApiConstructProps {
  envName: string;
  vpc: ec2.Vpc;
  securityGroup: ec2.SecurityGroup;
  database: rds.DatabaseInstance;
  secrets: SecretsConstruct;
  jobQueue: sqs.Queue;
  /** The API image repository. The instance role gets pull access only. */
  imageRepository: ecr.IRepository;
  /** Proxies between the client and the container: 2 behind CloudFront + nginx, 1 behind nginx alone. */
  trustProxyHops: 1 | 2;
}

/**
 * Elastic Beanstalk, single instance, Docker platform, t3.micro (free
 * tier). No load balancer -- see architecture/decisions.md #9/#11 (rolling
 * deploy, no blue/green). aws-cdk-lib has no L2 construct for Elastic
 * Beanstalk, so this uses the L1 CfnApplication/CfnEnvironment resources
 * directly, matching architecture/cdk-stack.md's resource map.
 *
 * Scheduled background jobs (EB cron + EventBridge, see decisions.md #12)
 * run inside this same instance/container -- there is no separate compute
 * resource for them.
 */
export class ApiConstruct extends Construct {
  readonly environment: elasticbeanstalk.CfnEnvironment;
  /** EB's public hostname for this environment. CloudFront needs a DNS name, not the instance IP. */
  readonly originDomain: string;

  constructor(scope: Construct, id: string, props: ApiConstructProps) {
    super(scope, id);

    const appName = `the-drop-api-${props.envName}`;
    const cnamePrefix = appName;
    this.originDomain = `${cnamePrefix}.${Stack.of(this).region}.elasticbeanstalk.com`;

    const application = new elasticbeanstalk.CfnApplication(this, 'Application', {
      applicationName: appName,
    });

    const instanceRole = new iam.Role(this, 'InstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AWSElasticBeanstalkWebTier'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('AWSElasticBeanstalkMulticontainerDocker'),
      ],
    });
    // Read-only access to this env's SSM secrets (jwt-secret, API keys).
    // GetParametersByPath is authorized against the path itself
    // (/the-drop/{env}), which the /* pattern doesn't match, so both are listed.
    instanceRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameter', 'ssm:GetParameters', 'ssm:GetParametersByPath'],
        resources: [
          `arn:aws:ssm:*:*:parameter${props.secrets.prefix}`,
          `arn:aws:ssm:*:*:parameter${props.secrets.parameterPath('*')}`,
        ],
      }),
    );

    props.jobQueue.grantConsumeMessages(instanceRole);
    // Pull (GetAuthorizationToken, BatchGetImage, GetDownloadUrlForLayer,
    // BatchCheckLayerAvailability). Pushing is the deploy user's job, not the instance's.
    props.imageRepository.grantPull(instanceRole);
    // EB's documented single-repository policy (docker-configuration.remote-repo) also lists
    // these read-only calls. On this repository only.
    props.imageRepository.grant(
      instanceRole,
      'ecr:DescribeRepositories',
      'ecr:ListImages',
      'ecr:GetRepositoryPolicy',
    );

    const instanceProfile = new iam.CfnInstanceProfile(this, 'InstanceProfile', {
      roles: [instanceRole.roleName],
    });

    this.environment = new elasticbeanstalk.CfnEnvironment(this, 'Environment', {
      environmentName: `the-drop-api-${props.envName}`,
      applicationName: application.applicationName!,
      cnamePrefix,
      // Solution stack for single-container Docker on Amazon Linux 2023.
      // Verify the current stack name with `aws elasticbeanstalk
      // list-available-solution-stacks` before deploying -- these strings
      // are periodically retired by AWS.
      solutionStackName: '64bit Amazon Linux 2023 v4.15.3 running Docker',
      optionSettings: [
        {
          namespace: 'aws:autoscaling:launchconfiguration',
          optionName: 'InstanceType',
          value: 't3.micro',
        },
        {
          namespace: 'aws:autoscaling:launchconfiguration',
          optionName: 'IamInstanceProfile',
          value: instanceProfile.ref,
        },
        {
          namespace: 'aws:autoscaling:launchconfiguration',
          optionName: 'SecurityGroups',
          value: props.securityGroup.securityGroupId,
        },
        {
          // Without this EB attaches its own default group next to ours, and the rules are unioned.
          namespace: 'aws:autoscaling:launchconfiguration',
          optionName: 'DisableDefaultEC2SecurityGroup',
          value: 'true',
        },
        {
          namespace: 'aws:ec2:vpc',
          optionName: 'VPCId',
          value: props.vpc.vpcId,
        },
        {
          namespace: 'aws:ec2:vpc',
          optionName: 'Subnets',
          value: props.vpc.publicSubnets.map((s) => s.subnetId).join(','),
        },
        {
          namespace: 'aws:ec2:vpc',
          optionName: 'AssociatePublicIpAddress',
          value: 'true',
        },
        {
          namespace: 'aws:autoscaling:asg',
          optionName: 'MinSize',
          value: '1',
        },
        {
          namespace: 'aws:autoscaling:asg',
          optionName: 'MaxSize',
          value: '1',
        },
        {
          namespace: 'aws:elasticbeanstalk:environment',
          optionName: 'EnvironmentType',
          value: 'SingleInstance', // no load balancer, per decisions.md #9
        },
        {
          namespace: 'aws:elasticbeanstalk:application:environment',
          optionName: 'NODE_ENV',
          // NODE_ENV means "a deployed build" (Secure refresh cookie, no dev-only flags, and the
          // API refuses SSM_PARAM_PREFIX without it). The stage is envName, not NODE_ENV.
          value: 'production',
        },
        {
          // An infra fact, set here and never in SSM: loadSecretsFromSsm would overwrite it.
          namespace: 'aws:elasticbeanstalk:application:environment',
          optionName: 'TRUST_PROXY_HOPS',
          value: String(props.trustProxyHops),
        },
        {
          namespace: 'aws:elasticbeanstalk:application:environment',
          optionName: 'PORT',
          value: '3000',
        },
        {
          // The SSM and SQS clients (new SSMClient({})) read the region only from AWS_REGION; they
          // do not fall back to instance metadata, so a container without it dies at boot.
          namespace: 'aws:elasticbeanstalk:application:environment',
          optionName: 'AWS_REGION',
          value: Stack.of(this).region,
        },
        // Secret values are NOT resolved into environment variables here:
        // CloudFormation only permits {{resolve:ssm-secure:...}} dynamic
        // references in specific allow-listed resource properties, and
        // Elastic Beanstalk's OptionSettings.Value is not one of them.
        // Instead we pass the SSM parameter path prefix (SSM_PARAM_PREFIX
        // below); the app resolves the actual values at boot via the AWS
        // SDK (apps/api/src/config/secrets.ts), using the instance role's
        // ssm:GetParametersByPath grant above.
        {
          namespace: 'aws:elasticbeanstalk:application:environment',
          optionName: 'DB_HOST',
          value: props.database.dbInstanceEndpointAddress,
        },
        {
          namespace: 'aws:elasticbeanstalk:application:environment',
          optionName: 'DB_PORT',
          value: props.database.dbInstanceEndpointPort,
        },
        {
          namespace: 'aws:elasticbeanstalk:application:environment',
          optionName: 'DB_NAME',
          value: 'thedrop',
        },
        {
          namespace: 'aws:elasticbeanstalk:application:environment',
          optionName: 'DB_USER',
          value: 'thedrop_admin',
        },
        {
          namespace: 'aws:elasticbeanstalk:application:environment',
          optionName: 'DB_PASSWORD_SSM_PARAM',
          value: props.secrets.parameterPath('db-password'),
        },
        {
          namespace: 'aws:elasticbeanstalk:application:environment',
          optionName: 'JWT_SECRET_SSM_PARAM',
          value: props.secrets.parameterPath('jwt-secret'),
        },
        {
          namespace: 'aws:elasticbeanstalk:application:environment',
          optionName: 'JOB_SECRET_SSM_PARAM',
          value: props.secrets.parameterPath('job-secret'),
        },
        {
          namespace: 'aws:elasticbeanstalk:application:environment',
          optionName: 'SSM_PARAM_PREFIX',
          value: `/the-drop/${props.envName}`,
        },
        {
          namespace: 'aws:elasticbeanstalk:application:environment',
          optionName: 'SQS_QUEUE_URL',
          value: props.jobQueue.queueUrl,
        },
      ],
      // aws:elasticbeanstalk:environment:process:default -- health check
      // path is set via .ebextensions in the app bundle (Sprint 9), not
      // here, since it ships with the API source, not the infra stack.
    });
    this.environment.addDependency(application);
  }
}
