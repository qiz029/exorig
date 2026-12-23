import {
  AdminUpdateUserAttributesCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import type { TenantRole } from './types.js';

export interface AssignTenantAttributesInput {
  username: string;
  tenantId: string;
  role: TenantRole;
}

export interface IdentityAdmin {
  assignTenantAttributes(input: AssignTenantAttributesInput): Promise<void>;
}

export interface CognitoIdentityAdminConfig {
  region: string;
  userPoolId: string;
  client?: Pick<CognitoIdentityProviderClient, 'send'>;
}

export class CognitoIdentityAdmin implements IdentityAdmin {
  private readonly userPoolId: string;
  private readonly client: Pick<CognitoIdentityProviderClient, 'send'>;

  constructor(config: CognitoIdentityAdminConfig) {
    this.userPoolId = config.userPoolId;
    this.client =
      config.client ??
      new CognitoIdentityProviderClient({ region: config.region });
  }

  async assignTenantAttributes(
    input: AssignTenantAttributesInput,
  ): Promise<void> {
    await this.client.send(
      new AdminUpdateUserAttributesCommand({
        UserPoolId: this.userPoolId,
        Username: input.username,
        UserAttributes: [
          { Name: 'custom:tenant_id', Value: input.tenantId },
          { Name: 'custom:role', Value: input.role },
        ],
      }),
    );
  }
}

export class InMemoryIdentityAdmin implements IdentityAdmin {
  readonly assignments: AssignTenantAttributesInput[] = [];

  async assignTenantAttributes(
    input: AssignTenantAttributesInput,
  ): Promise<void> {
    this.assignments.push({ ...input });
  }
}

export class NoopIdentityAdmin implements IdentityAdmin {
  async assignTenantAttributes(
    _input: AssignTenantAttributesInput,
  ): Promise<void> {
    // Provider-agnostic invite mode persists membership directly in TenantStore (USER#<sub>)
    // and does not require IdP custom attribute mutations.
  }
}
