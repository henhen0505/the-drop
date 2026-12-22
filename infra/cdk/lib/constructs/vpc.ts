import { Construct } from 'constructs';
import { Aws, CfnMapping } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

export interface NetworkConstructProps {
  envName: string;
  /** True when a CloudFront distribution fronts the API: only its origin-facing ranges may reach port 80. */
  cloudFrontOnly: boolean;
}

// com.amazonaws.global.cloudfront.origin-facing, one ID per region (research-bfd2-aws-facts, U2).
// us-east-2 (pl-b6a144df) was verified by a read-only AWS call on 2026-12-22; us-east-1 is still
// unverified: confirm with DEPLOY.md 5a. A region missing here fails the deploy on purpose rather
// than falling back to an open group.
const CLOUDFRONT_ORIGIN_PREFIX_LISTS: Record<string, { prefixListId: string }> = {
  'us-east-1': { prefixListId: 'pl-3b927c52' },
  'us-east-2': { prefixListId: 'pl-b6a144df' },
};

/**
 * VPC with 2 AZs, public + private-isolated subnets, and NO NAT Gateway
 * (architecture/cdk-stack.md: NAT costs ~$32/month and breaks the $0
 * target). The EB instance lives in a public subnet (has a public IP, can
 * reach both external APIs and RDS). RDS lives in the private-isolated
 * subnets, reachable only via security group.
 */
export class NetworkConstruct extends Construct {
  readonly vpc: ec2.Vpc;
  readonly apiSecurityGroup: ec2.SecurityGroup;
  readonly databaseSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: NetworkConstructProps) {
    super(scope, id);

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      vpcName: `the-drop-${props.envName}`,
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          name: 'public',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
        },
        {
          name: 'private-isolated',
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
          cidrMask: 24,
        },
      ],
    });

    this.apiSecurityGroup = new ec2.SecurityGroup(this, 'ApiSecurityGroup', {
      vpc: this.vpc,
      description: props.cloudFrontOnly
        ? 'Elastic Beanstalk API instance -- inbound HTTP from CloudFront origin-facing ranges only'
        : 'Elastic Beanstalk API instance -- inbound HTTP from anywhere (no CloudFront in this env)',
      allowAllOutbound: true,
    });
    if (props.cloudFrontOnly) {
      const prefixLists = new CfnMapping(this, 'CloudFrontPrefixLists', {
        mapping: CLOUDFRONT_ORIGIN_PREFIX_LISTS,
      });
      this.apiSecurityGroup.addIngressRule(
        ec2.Peer.prefixList(prefixLists.findInMap(Aws.REGION, 'prefixListId')),
        ec2.Port.tcp(80),
        'HTTP from CloudFront origin-facing ranges',
      );
    } else {
      this.apiSecurityGroup.addIngressRule(
        ec2.Peer.anyIpv4(),
        ec2.Port.tcp(80),
        'HTTP from anywhere',
      );
    }

    this.databaseSecurityGroup = new ec2.SecurityGroup(this, 'DatabaseSecurityGroup', {
      vpc: this.vpc,
      description: 'RDS PostgreSQL -- inbound 5432 from the API security group only',
      allowAllOutbound: false,
    });
    this.databaseSecurityGroup.addIngressRule(
      this.apiSecurityGroup,
      ec2.Port.tcp(5432),
      'PostgreSQL from EB API instance',
    );
  }
}
