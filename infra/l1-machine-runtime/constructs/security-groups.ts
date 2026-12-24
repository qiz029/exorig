import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';

export interface MachineSecurityGroupsProps {
  readonly vpc: ec2.IVpc;
  /**
   * Allowed CIDR for authenticated NICE DCV streaming clients hitting the DCV Connection Gateway.
   * Workers NEVER accept direct public DCV traffic; all streams traverse the DCV Gateway.
   * @default '0.0.0.0/0'
   */
  readonly dcvClientCidr?: string;
}

/**
 * L1 Network Security Groups.
 *
 * Security invariants:
 * - ZERO inbound port 22 (SSH) across all security groups; shell access uses AWS SSM Session Manager.
 * - Internal VPC-only ports for L2 Lore QUIC/gRPC (41337 TCP/UDP) and HTTP admin (41339 TCP).
 * - NICE DCV (8443 TCP/UDP) reaches workers ONLY via the DCV Connection Gateway Security Group.
 * - Sidecar control channel (9443 TCP) reaches workers ONLY from the internal Hub Security Group.
 */
export class MachineSecurityGroups extends Construct {
  public readonly workerSecurityGroup: ec2.SecurityGroup;
  public readonly dcvGatewaySecurityGroup: ec2.SecurityGroup;
  public readonly hubSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: MachineSecurityGroupsProps) {
    super(scope, id);

    const vpcPeer = ec2.Peer.ipv4(props.vpc.vpcCidrBlock);
    const dcvClientPeer = ec2.Peer.ipv4(props.dcvClientCidr ?? '0.0.0.0/0');

    this.hubSecurityGroup = new ec2.SecurityGroup(this, 'HubSecurityGroup', {
      vpc: props.vpc,
      securityGroupName: 'exorig-l1-hub-sg',
      description: 'Internal VPC control plane and L2 Lore endpoint security group (no SSH)',
      allowAllOutbound: false,
    });

    this.dcvGatewaySecurityGroup = new ec2.SecurityGroup(this, 'DcvGatewaySecurityGroup', {
      vpc: props.vpc,
      securityGroupName: 'exorig-l1-dcv-gateway-sg',
      description: 'NICE DCV Connection Gateway security group (TLS/QUIC 8443 only, no SSH)',
      allowAllOutbound: false,
    });

    this.workerSecurityGroup = new ec2.SecurityGroup(this, 'WorkerSecurityGroup', {
      vpc: props.vpc,
      securityGroupName: 'exorig-l1-worker-sg',
      description: 'L1 Worker compute instances (SSM outbound only, internal Lore/DCV/sidecar, no SSH)',
      allowAllOutbound: false,
    });

    // --- Worker SG Rules ---
    // Outbound HTTPS (443) for SSM Session Manager, S3/DynamoDB Gateway Endpoints, and package registries.
    this.workerSecurityGroup.addEgressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(443),
      'Outbound HTTPS for SSM Session Manager, AWS APIs, and VPC Gateway Endpoints',
    );
    this.workerSecurityGroup.addEgressRule(
      vpcPeer,
      ec2.Port.udp(53),
      'VPC DNS resolver (UDP)',
    );
    this.workerSecurityGroup.addEgressRule(
      vpcPeer,
      ec2.Port.tcp(53),
      'VPC DNS resolver (TCP)',
    );
    // Internal VPC L2 Lore QUIC/gRPC (41337) & HTTP management (41339).
    this.workerSecurityGroup.addEgressRule(
      vpcPeer,
      ec2.Port.udp(41337),
      'Internal VPC Lore QUIC outbound',
    );
    this.workerSecurityGroup.addEgressRule(
      vpcPeer,
      ec2.Port.tcp(41337),
      'Internal VPC Lore gRPC outbound',
    );
    this.workerSecurityGroup.addEgressRule(
      vpcPeer,
      ec2.Port.tcp(41339),
      'Internal VPC Lore HTTP management outbound',
    );
    this.workerSecurityGroup.addIngressRule(
      vpcPeer,
      ec2.Port.udp(41337),
      'Internal VPC Lore QUIC inbound',
    );
    this.workerSecurityGroup.addIngressRule(
      vpcPeer,
      ec2.Port.tcp(41337),
      'Internal VPC Lore gRPC inbound',
    );
    this.workerSecurityGroup.addIngressRule(
      vpcPeer,
      ec2.Port.tcp(41339),
      'Internal VPC Lore HTTP management inbound',
    );
    // NICE DCV (8443 TCP/UDP) allowed ONLY from DCV Connection Gateway SG or internal Hub SG (reverse proxy).
    this.workerSecurityGroup.addIngressRule(
      this.dcvGatewaySecurityGroup,
      ec2.Port.tcp(8443),
      'NICE DCV TCP stream from DCV Connection Gateway',
    );
    this.workerSecurityGroup.addIngressRule(
      this.dcvGatewaySecurityGroup,
      ec2.Port.udp(8443),
      'NICE DCV QUIC/UDP stream from DCV Connection Gateway',
    );
    this.workerSecurityGroup.addIngressRule(
      this.hubSecurityGroup,
      ec2.Port.tcp(8443),
      'NICE DCV HTTPS/WSS reverse proxy from internal Hub',
    );
    // Sidecar WebSocket bridge (9443 TCP) allowed ONLY from Hub SG.
    this.workerSecurityGroup.addIngressRule(
      this.hubSecurityGroup,
      ec2.Port.tcp(9443),
      'Worker sidecar encrypted WebSocket channel from internal Hub',
    );

    // --- DCV Connection Gateway SG Rules ---
    this.dcvGatewaySecurityGroup.addIngressRule(
      dcvClientPeer,
      ec2.Port.tcp(8443),
      'Authenticated NICE DCV HTTPS/WebSocket clients',
    );
    this.dcvGatewaySecurityGroup.addIngressRule(
      dcvClientPeer,
      ec2.Port.udp(8443),
      'Authenticated NICE DCV QUIC clients',
    );
    this.dcvGatewaySecurityGroup.addEgressRule(
      this.workerSecurityGroup,
      ec2.Port.tcp(8443),
      'Forward NICE DCV TCP traffic to worker instances',
    );
    this.dcvGatewaySecurityGroup.addEgressRule(
      this.workerSecurityGroup,
      ec2.Port.udp(8443),
      'Forward NICE DCV QUIC traffic to worker instances',
    );
    this.dcvGatewaySecurityGroup.addEgressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(443),
      'Outbound HTTPS for SSM, OIDC JWKS, and session resolver APIs',
    );
    this.dcvGatewaySecurityGroup.addEgressRule(
      vpcPeer,
      ec2.Port.udp(53),
      'VPC DNS resolver (UDP)',
    );

    // --- Hub SG Rules ---
    this.hubSecurityGroup.addIngressRule(
      this.workerSecurityGroup,
      ec2.Port.udp(41337),
      'Worker Lore QUIC connections to internal Hub',
    );
    this.hubSecurityGroup.addIngressRule(
      this.workerSecurityGroup,
      ec2.Port.tcp(41337),
      'Worker Lore gRPC connections to internal Hub',
    );
    this.hubSecurityGroup.addIngressRule(
      this.workerSecurityGroup,
      ec2.Port.tcp(41339),
      'Worker Lore HTTP management connections to internal Hub',
    );
    this.hubSecurityGroup.addEgressRule(
      this.workerSecurityGroup,
      ec2.Port.tcp(9443),
      'Hub to worker sidecar WebSocket control plane',
    );
    this.hubSecurityGroup.addEgressRule(
      this.workerSecurityGroup,
      ec2.Port.tcp(8443),
      'Hub to worker NICE DCV HTTPS/WSS reverse proxy',
    );
    this.hubSecurityGroup.addEgressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(443),
      'Outbound HTTPS for AWS APIs and external integrations',
    );
    this.hubSecurityGroup.addEgressRule(
      vpcPeer,
      ec2.Port.udp(53),
      'VPC DNS resolver (UDP)',
    );
  }
}
