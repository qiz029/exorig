import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';

export interface SubstrateNetworkProps {
  /**
   * Primary IPv4 CIDR block for the multi-tenant VPC.
   * @default '10.42.0.0/16'
   */
  readonly cidr?: string;
  /**
   * Explicit availability zones to keep synthesis deterministic offline.
   * @default ['us-east-2a', 'us-east-2b']
   */
  readonly availabilityZones?: readonly string[];
  /**
   * Number of NAT Gateways to provision.
   *
   * Cost guardrail: defaults to 0 to eliminate NAT Gateway hourly ($32+/mo each)
   * and per-GB data processing ($0.045/GB) cost traps.
   * - S3 and DynamoDB traffic always traverses FREE Gateway VPC Endpoints.
   * - Public subnets (with strict zero-SSH Security Groups) host DCV Gateway and
   *   ephemeral workers needing direct outbound HTTPS without NAT fees.
   * - Private isolated subnets host internal L2/L3 services and isolated workers
   *   communicating over VPC endpoints and internal VPC routing.
   *
   * Set > 0 only when a deployment explicitly opts into private-egress NAT subnets.
   * @default 0
   */
  readonly natGateways?: number;
  /**
   * Optionally provision AWS PrivateLink Interface VPC Endpoints (SSM, SSM Messages,
   * EC2 Messages, Secrets Manager) for fully air-gapped private isolated subnets.
   * Defaults to false in V1 Bridge mode to minimize fixed hourly endpoint charges.
   * @default false
   */
  readonly enableInterfaceEndpoints?: boolean;
}

/**
 * L0 Multi-tenant VPC with FREE S3 and DynamoDB Gateway VPC Endpoints.
 *
 * Subnet layout:
 * - `public` (SubnetType.PUBLIC, /20): DCV Connection Gateway and outbound-capable
 *   ephemeral compute nodes protected by strict zero-SSH Security Groups.
 * - `isolated` (SubnetType.PRIVATE_ISOLATED, /20): Internal control plane, shared
 *   VCS hub, and air-gapped compute using Gateway/Interface VPC Endpoints.
 * - `private-egress` (SubnetType.PRIVATE_WITH_EGRESS, /20): Created ONLY if
 *   `natGateways > 0` is explicitly requested.
 */
export class SubstrateNetwork extends Construct {
  public readonly vpc: ec2.Vpc;
  public readonly s3GatewayEndpoint: ec2.GatewayVpcEndpoint;
  public readonly dynamoDbGatewayEndpoint: ec2.GatewayVpcEndpoint;

  constructor(scope: Construct, id: string, props: SubstrateNetworkProps = {}) {
    super(scope, id);

    const natGateways = props.natGateways ?? 0;
    const availabilityZones = [...(props.availabilityZones ?? ['us-east-2a', 'us-east-2b'])];

    const subnetConfiguration: ec2.SubnetConfiguration[] = [
      {
        name: 'public',
        subnetType: ec2.SubnetType.PUBLIC,
        cidrMask: 20,
      },
      {
        name: 'isolated',
        subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
        cidrMask: 20,
      },
    ];

    if (natGateways > 0) {
      subnetConfiguration.push({
        name: 'private-egress',
        subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
        cidrMask: 20,
      });
    }

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      vpcName: 'exorig-l0-vpc',
      ipAddresses: ec2.IpAddresses.cidr(props.cidr ?? '10.42.0.0/16'),
      availabilityZones,
      natGateways,
      enableDnsHostnames: true,
      enableDnsSupport: true,
      restrictDefaultSecurityGroup: true,
      subnetConfiguration,
    });

    const allSubnetSelections: ec2.SubnetSelection[] = [
      { subnetType: ec2.SubnetType.PUBLIC },
      { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
    ];
    if (natGateways > 0) {
      allSubnetSelections.push({ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS });
    }

    // FREE S3 Gateway VPC Endpoint: eliminates NAT per-GB fees for snapshots, blobs, and artifacts.
    this.s3GatewayEndpoint = this.vpc.addGatewayEndpoint('S3GatewayEndpoint', {
      service: ec2.GatewayVpcEndpointAwsService.S3,
      subnets: allSubnetSelections,
    });

    // FREE DynamoDB Gateway VPC Endpoint: keeps state, leases, and ledger traffic inside AWS network.
    this.dynamoDbGatewayEndpoint = this.vpc.addGatewayEndpoint('DynamoDbGatewayEndpoint', {
      service: ec2.GatewayVpcEndpointAwsService.DYNAMODB,
      subnets: allSubnetSelections,
    });

    if (props.enableInterfaceEndpoints) {
      const endpointSubnets: ec2.SubnetSelection = {
        subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
      };
      this.vpc.addInterfaceEndpoint('SsmEndpoint', {
        service: ec2.InterfaceVpcEndpointAwsService.SSM,
        subnets: endpointSubnets,
      });
      this.vpc.addInterfaceEndpoint('SsmMessagesEndpoint', {
        service: ec2.InterfaceVpcEndpointAwsService.SSM_MESSAGES,
        subnets: endpointSubnets,
      });
      this.vpc.addInterfaceEndpoint('Ec2MessagesEndpoint', {
        service: ec2.InterfaceVpcEndpointAwsService.EC2_MESSAGES,
        subnets: endpointSubnets,
      });
      this.vpc.addInterfaceEndpoint('SecretsManagerEndpoint', {
        service: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
        subnets: endpointSubnets,
      });
    }
  }
}
