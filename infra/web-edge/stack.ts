import * as cdk from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

export interface ExorigWebEdgeStackProps extends cdk.StackProps {
  /**
   * L0 Cognito User Pool to attach the custom auth domain (`auth.<domainName>`) when domain is enabled.
   */
  readonly userPool: cognito.IUserPool;
  /**
   * Optional primary domain name (e.g. `exorig.dev`). When omitted, deploys CloudFront on its
   * default `*.cloudfront.net` domain without Route 53 records or a Cognito custom domain.
   */
  readonly domainName?: string;
  /**
   * DNS-validated ACM certificate in `us-east-1` covering `<domainName>`, `app.<domainName>`,
   * `auth.<domainName>`, and `*.<domainName>`. Provide either `edgeCertificate` (from
   * `ExorigEdgeCertsStack`) or `edgeCertificateArn` (pre-created in `us-east-1` when
   * Organizations SCP restricts CloudFormation to `us-east-2`).
   */
  readonly edgeCertificate?: acm.ICertificate;
  /**
   * Optional ARN of an existing DNS-validated ACM certificate in `us-east-1`.
   */
  readonly edgeCertificateArn?: string;
  /**
   * Optional pre-looked-up Route 53 Hosted Zone.
   */
  readonly hostedZone?: route53.IHostedZone;
  /**
   * Removal policy for the Web Console S3 bucket.
   * @default RemovalPolicy.RETAIN
   */
  readonly removalPolicy?: cdk.RemovalPolicy;
}

/**
 * Web Console Edge & Custom Auth Domain Stack (`ExorigWebEdgeStack`).
 *
 * Provisions:
 * - Encrypted S3 bucket (`enforceSSL: true`, `BlockPublicAccess.BLOCK_ALL`) for Web SPA assets
 * - CloudFront Distribution with Origin Access Control (OAC) and SPA fallback (`403`/`404` -> `/index.html`)
 * - When `domainName` + `edgeCertificate` (`us-east-1`) are configured:
 *   - Route 53 apex `A`/`AAAA` alias records (`exorig.dev` -> CloudFront) — ALSO satisfies Cognito's
 *     mandatory parent-apex `A` record requirement before creating `auth.exorig.dev`!
 *   - Route 53 `app.exorig.dev` `A`/`AAAA` alias records (-> CloudFront)
 *   - Cognito Custom Domain (`auth.exorig.dev`) with explicit CloudFormation dependency on the apex `A` record
 *   - Route 53 `auth.exorig.dev` `A` alias record (-> Cognito CloudFront distribution)
 */
export class ExorigWebEdgeStack extends cdk.Stack {
  public readonly webBucket: s3.Bucket;
  public readonly distribution: cloudfront.Distribution;
  public readonly apexARecord?: route53.ARecord;
  public readonly appARecord?: route53.ARecord;
  public readonly wildcardARecord?: route53.ARecord;
  public readonly cognitoCustomDomain?: cognito.UserPoolDomain;
  public readonly authARecord?: route53.ARecord;

  constructor(scope: Construct, id: string, props: ExorigWebEdgeStackProps) {
    super(scope, id, {
      ...props,
      crossRegionReferences: true,
    });

    const removalPolicy = props.removalPolicy ?? cdk.RemovalPolicy.RETAIN;
    const autoDeleteObjects = removalPolicy === cdk.RemovalPolicy.DESTROY;
    const suffix = `${this.account}-${this.region}`;

    cdk.Tags.of(this).add('Project', 'exorig');
    cdk.Tags.of(this).add('Layer', 'L0');
    cdk.Tags.of(this).add('ManagedBy', 'cdk');

    const resolvedEdgeCertificate =
      props.edgeCertificate ??
      (props.edgeCertificateArn
        ? acm.Certificate.fromCertificateArn(this, 'ImportedEdgeCert', props.edgeCertificateArn)
        : undefined);

    if (props.domainName && !resolvedEdgeCertificate) {
      throw new Error(
        'edgeCertificate or edgeCertificateArn (in us-east-1) is required when domainName is specified',
      );
    }

    this.webBucket = new s3.Bucket(this, 'WebConsoleBucket', {
      bucketName: `exorig-web-console-${suffix}`,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      versioned: false,
      removalPolicy,
      autoDeleteObjects,
    });

    const responseHeadersPolicy = new cloudfront.ResponseHeadersPolicy(
      this,
      'WebSecurityHeadersPolicy',
      {
        responseHeadersPolicyName: `exorig-web-security-headers-${this.region}`,
        securityHeadersBehavior: {
          strictTransportSecurity: {
            accessControlMaxAge: cdk.Duration.days(365),
            includeSubdomains: true,
            preload: true,
            override: true,
          },
          contentTypeOptions: { override: true },
          frameOptions: {
            frameOption: cloudfront.HeadersFrameOption.DENY,
            override: true,
          },
          referrerPolicy: {
            referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
            override: true,
          },
        },
      },
    );

    const appDomain = props.domainName ? `app.${props.domainName}` : undefined;
    const authDomain = props.domainName ? `auth.${props.domainName}` : undefined;
    const wildcardDomain = props.domainName ? `*.${props.domainName}` : undefined;

    this.distribution = new cloudfront.Distribution(this, 'WebDistribution', {
      comment: 'ExoRig Multi-Tenant Web Console & Public Showcase (SPA + OAC)',
      defaultRootObject: 'index.html',
      minimumProtocolVersion: resolvedEdgeCertificate
        ? cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021
        : undefined,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      domainNames:
        props.domainName && appDomain && wildcardDomain
          ? [appDomain, props.domainName, wildcardDomain]
          : undefined,
      certificate: resolvedEdgeCertificate,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.webBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
        cachedMethods: cloudfront.CachedMethods.CACHE_GET_HEAD_OPTIONS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy,
        compress: true,
      },
      errorResponses: [
        {
          httpStatus: 403,
          responseHttpStatus: 200,
          responsePagePath: '/index.html',
          ttl: cdk.Duration.seconds(0),
        },
        {
          httpStatus: 404,
          responseHttpStatus: 200,
          responsePagePath: '/index.html',
          ttl: cdk.Duration.seconds(0),
        },
      ],
    });

    if (props.domainName && resolvedEdgeCertificate && appDomain && authDomain) {
      const hostedZone =
        props.hostedZone ??
        route53.HostedZone.fromLookup(this, 'HostedZone', {
          domainName: props.domainName,
        });

      const cfTarget = route53.RecordTarget.fromAlias(
        new targets.CloudFrontTarget(this.distribution),
      );

      // Apex A record MUST exist before Cognito permits creating the `auth.<domainName>` subdomain.
      this.apexARecord = new route53.ARecord(this, 'ApexARecord', {
        zone: hostedZone,
        recordName: props.domainName,
        target: cfTarget,
      });

      new route53.AaaaRecord(this, 'ApexAaaaRecord', {
        zone: hostedZone,
        recordName: props.domainName,
        target: cfTarget,
      });

      this.appARecord = new route53.ARecord(this, 'AppARecord', {
        zone: hostedZone,
        recordName: appDomain,
        target: cfTarget,
      });

      new route53.AaaaRecord(this, 'AppAaaaRecord', {
        zone: hostedZone,
        recordName: appDomain,
        target: cfTarget,
      });

      // Wildcard subdomain alias (`*.<domainName>`) for per-tenant public showcase sites.
      // Explicit Route 53 records (`app.`, `api.`, `auth.`, `dcv.`) always take precedence.
      this.wildcardARecord = new route53.ARecord(this, 'WildcardARecord', {
        zone: hostedZone,
        recordName: '*',
        target: cfTarget,
      });

      new route53.AaaaRecord(this, 'WildcardAaaaRecord', {
        zone: hostedZone,
        recordName: '*',
        target: cfTarget,
      });

      this.cognitoCustomDomain = new cognito.UserPoolDomain(this, 'CognitoCustomAuthDomain', {
        userPool: props.userPool,
        customDomain: {
          domainName: authDomain,
          certificate: resolvedEdgeCertificate,
        },
      });
      // Enforce CloudFormation ordering: apex A record MUST be created before Cognito custom domain.
      this.cognitoCustomDomain.node.addDependency(this.apexARecord);

      this.authARecord = new route53.ARecord(this, 'AuthARecord', {
        zone: hostedZone,
        recordName: authDomain,
        target: route53.RecordTarget.fromAlias({
          bind: () => ({
            dnsName: this.cognitoCustomDomain!.cloudFrontEndpoint,
            hostedZoneId: targets.CloudFrontTarget.CLOUDFRONT_ZONE_ID,
          }),
        }),
      });

      new cdk.CfnOutput(this, 'WebConsoleUrl', {
        value: `https://${appDomain}`,
      });
      new cdk.CfnOutput(this, 'AuthCustomDomainUrl', {
        value: `https://${authDomain}`,
      });
    } else {
      new cdk.CfnOutput(this, 'WebConsoleUrl', {
        value: `https://${this.distribution.distributionDomainName}`,
      });
    }

    new cdk.CfnOutput(this, 'WebConsoleBucketName', {
      value: this.webBucket.bucketName,
    });
    new cdk.CfnOutput(this, 'CloudFrontDistributionId', {
      value: this.distribution.distributionId,
    });
  }
}
