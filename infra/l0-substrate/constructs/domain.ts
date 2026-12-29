import * as cdk from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { Construct } from 'constructs';

export interface ExorigEdgeCertsStackProps extends cdk.StackProps {
  /**
   * Primary Route 53 domain name (e.g. `exorig.dev`).
   * @default 'exorig.dev'
   */
  readonly domainName?: string;
}

/**
 * Cross-Region Edge Certificate Stack (MUST deploy to `us-east-1`).
 *
 * AWS requires DNS-validated ACM certificates attached to CloudFront distributions
 * (`app.exorig.dev`, apex `exorig.dev`) and Cognito custom domains (`auth.exorig.dev`)
 * to reside in `us-east-1`, regardless of where the primary workload runs (`us-east-2`).
 */
export class ExorigEdgeCertsStack extends cdk.Stack {
  public readonly domainName: string;
  public readonly hostedZone: route53.IHostedZone;
  public readonly edgeCertificate: acm.Certificate;

  constructor(scope: Construct, id: string, props: ExorigEdgeCertsStackProps = {}) {
    super(scope, id, {
      ...props,
      crossRegionReferences: true,
    });

    this.domainName = props.domainName ?? 'exorig.dev';

    cdk.Tags.of(this).add('Project', 'exorig');
    cdk.Tags.of(this).add('Layer', 'L0');
    cdk.Tags.of(this).add('ManagedBy', 'cdk');

    this.hostedZone = route53.HostedZone.fromLookup(this, 'HostedZone', {
      domainName: this.domainName,
    });

    this.edgeCertificate = new acm.Certificate(this, 'EdgeCertificate', {
      domainName: this.domainName,
      subjectAlternativeNames: [
        `app.${this.domainName}`,
        `auth.${this.domainName}`,
        `*.${this.domainName}`,
      ],
      validation: acm.CertificateValidation.fromDns(this.hostedZone),
    });

    new cdk.CfnOutput(this, 'EdgeCertificateArn', {
      value: this.edgeCertificate.certificateArn,
      description: 'us-east-1 ACM certificate covering apex, app, auth, and wildcard subdomains',
    });
  }
}

export interface RegionalDomainCertProps {
  /**
   * Primary Route 53 domain name (e.g. `exorig.dev`).
   */
  readonly domainName: string;
  /**
   * Optional pre-looked-up Hosted Zone. Looked up automatically if omitted.
   */
  readonly hostedZone?: route53.IHostedZone;
}

/**
 * Regional (`us-east-2`) DNS-validated ACM certificate for ALB endpoints
 * (`api.exorig.dev` and `dcv.exorig.dev`).
 */
export class RegionalDomainCert extends Construct {
  public readonly hostedZone: route53.IHostedZone;
  public readonly certificate: acm.Certificate;

  constructor(scope: Construct, id: string, props: RegionalDomainCertProps) {
    super(scope, id);

    this.hostedZone =
      props.hostedZone ??
      route53.HostedZone.fromLookup(this, 'HostedZone', {
        domainName: props.domainName,
      });

    this.certificate = new acm.Certificate(this, 'RegionalCertificate', {
      domainName: `api.${props.domainName}`,
      subjectAlternativeNames: [`dcv.${props.domainName}`],
      validation: acm.CertificateValidation.fromDns(this.hostedZone),
    });
  }
}
