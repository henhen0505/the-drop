import { Construct } from 'constructs';
import { RemovalPolicy } from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as elasticbeanstalk from 'aws-cdk-lib/aws-elasticbeanstalk';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { SecretsConstruct } from './secrets';

export interface FrontendConstructProps {
  envName: string;
  apiEnvironment: elasticbeanstalk.CfnEnvironment;
  /** EB's DNS name for the API (CloudFront rejects an IP address as an origin). */
  apiOriginDomain: string;
  secrets: SecretsConstruct;
  createDistribution: boolean;
}

/**
 * S3 (private, versioned, static site content) + CloudFront in front of
 * it. `/api/*` is forwarded to the Elastic Beanstalk endpoint so the SPA
 * and API share one origin from the browser's perspective. Price class
 * 100 (US/EU only) to stay within the 1TB/month free tier -- see
 * architecture/cdk-stack.md.
 *
 * Dev: CloudFront is skipped (direct EB access), per the environment
 * separation table in cdk-stack.md.
 */
export class FrontendConstruct extends Construct {
  readonly bucket: s3.Bucket;
  readonly distribution?: cloudfront.Distribution;

  constructor(scope: Construct, id: string, props: FrontendConstructProps) {
    super(scope, id);

    const isProd = props.envName === 'prod';

    this.bucket = new s3.Bucket(this, 'FrontendBucket', {
      bucketName: `the-drop-frontend-${props.envName}`.toLowerCase(),
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      versioned: true,
      removalPolicy: isProd ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      autoDeleteObjects: !isProd,
    });

    if (!props.createDistribution) {
      // Dev: no CloudFront distribution, per the environment table.
      return;
    }

    const apiOrigin = new origins.HttpOrigin(props.apiOriginDomain, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY, // EB SingleInstance has no TLS listener
      // The API rejects /api/* requests without this value. It has to be a String parameter:
      // CloudFront can't take an ssm-secure reference.
      customHeaders: {
        'X-Origin-Verify': props.secrets.stringValue(this, 'OriginSecret', 'origin-secret'),
      },
    });

    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      // DNS stops returning IPv6 edge addresses, so viewers arrive over IPv4. An IPv6 request that
      // still gets through is keyed on its /56 (clientIpKey in the API).
      enableIpv6: false,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      },
      additionalBehaviors: {
        '/api/*': {
          origin: apiOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        },
      },
    });

    // The origin is a hostname string, so CloudFormation sees no link to the environment. Without
    // this it could delete the environment first and release a name the distribution still targets.
    this.distribution.node.addDependency(props.apiEnvironment);

    // Published through SSM rather than an EB option setting: the API's
    // loadSecretsFromSsm picks it up as FRONTEND_URL at boot, and EB's
    // template never references the distribution, so there's no CFN cycle.
    new ssm.StringParameter(this, 'FrontendUrlParameter', {
      parameterName: props.secrets.parameterPath('frontend-url'),
      stringValue: `https://${this.distribution.distributionDomainName}`,
    });
  }
}
