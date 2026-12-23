import * as cdk from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { Construct } from 'constructs';

export interface CustomAuthDomainConfig {
  /**
   * Custom domain name for Cognito hosted UI / OIDC endpoints (e.g. `auth.exorig.dev`).
   */
  readonly domainName: string;
  /**
   * DNS-validated ACM certificate in `us-east-1` matching `domainName`.
   */
  readonly certificate: acm.ICertificate;
}

export interface SubstrateAuthProps {
  /**
   * Primary base domain (e.g. `exorig.dev`) used to build default Web SPA & CLI callback URLs.
   * @default 'exorig.dev'
   */
  readonly baseDomain?: string;
  /**
   * Globally unique Cognito Hosted UI domain prefix (used when `enablePrefixDomain` is true
   * and no `customDomain` is attached).
   * @default 'exorig-auth-908244052941'
   */
  readonly domainPrefix?: string;
  /**
   * Whether to provision the default Cognito prefix domain (`<prefix>.auth.<region>.amazoncognito.com`).
   * Set to `false` when attaching a custom domain (`auth.<baseDomain>`) from `ExorigWebEdgeStack`,
   * because a Cognito User Pool supports only one domain at a time.
   * @default true (when `customDomain` is not set)
   */
  readonly enablePrefixDomain?: boolean;
  /**
   * Optional custom domain attached directly to this User Pool (requires a `us-east-1` ACM certificate
   * and an existing apex `A` record on the parent domain).
   */
  readonly customDomain?: CustomAuthDomainConfig;
  /**
   * Allowed callback URLs for the Web SPA (OAuth2 Authorization Code + PKCE).
   */
  readonly webCallbackUrls?: readonly string[];
  /**
   * Allowed logout URLs for the Web SPA.
   */
  readonly webLogoutUrls?: readonly string[];
  /**
   * Allowed callback URLs for the CLI (local PKCE callback + web-assisted device auth).
   */
  readonly cliCallbackUrls?: readonly string[];
  /**
   * Allowed logout URLs for the CLI.
   */
  readonly cliLogoutUrls?: readonly string[];
  /**
   * Removal policy for the User Pool.
   * @default RemovalPolicy.RETAIN
   */
  readonly removalPolicy?: cdk.RemovalPolicy;
}

/**
 * Unified OIDC Identity Provider backed by Amazon Cognito User Pool.
 *
 * Serves:
 * - Web SPA Console (Authorization Code + PKCE, public client with no secret)
 * - Local CLI (PKCE localhost callback + web-assisted Device-compatible flow, no secret)
 * - Downstream L2 VCS OIDC verification and L1 DCV session authorization via `custom:tenant_id`
 */
export class SubstrateAuth extends Construct {
  public readonly userPool: cognito.UserPool;
  public readonly userPoolDomain?: cognito.UserPoolDomain;
  public readonly webSpaClient: cognito.UserPoolClient;
  public readonly cliClient: cognito.UserPoolClient;
  public readonly oidcIssuerUrl: string;

  constructor(scope: Construct, id: string, props: SubstrateAuthProps = {}) {
    super(scope, id);

    const stack = cdk.Stack.of(this);
    const removalPolicy = props.removalPolicy ?? cdk.RemovalPolicy.RETAIN;
    const baseDomain = props.baseDomain ?? 'exorig.dev';
    const appOrigin = `https://app.${baseDomain}`;

    this.userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: 'exorig-l0-users',
      selfSignUpEnabled: false,
      signInAliases: {
        email: true,
      },
      autoVerify: {
        email: true,
      },
      standardAttributes: {
        email: {
          required: true,
          mutable: true,
        },
        preferredUsername: {
          required: false,
          mutable: true,
        },
      },
      customAttributes: {
        tenant_id: new cognito.StringAttribute({
          minLen: 2,
          maxLen: 64,
          mutable: false,
        }),
        role: new cognito.StringAttribute({
          minLen: 2,
          maxLen: 32,
          mutable: true,
        }),
      },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
        tempPasswordValidity: cdk.Duration.days(3),
      },
      mfa: cognito.Mfa.OPTIONAL,
      mfaSecondFactor: {
        sms: false,
        otp: true,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy,
    });

    if (props.customDomain) {
      this.userPoolDomain = this.userPool.addDomain('CustomDomain', {
        customDomain: {
          domainName: props.customDomain.domainName,
          certificate: props.customDomain.certificate,
        },
      });
    } else if (props.enablePrefixDomain ?? true) {
      this.userPoolDomain = this.userPool.addDomain('HostedUiDomain', {
        cognitoDomain: {
          domainPrefix: props.domainPrefix ?? `exorig-auth-${stack.account}`,
        },
      });
    }

    // Users can read custom:tenant_id and custom:role, but NEVER self-write them.
    // Cognito requires every required standard attribute (email) to be listed in writeAttributes.
    const readableAttributes = new cognito.ClientAttributes()
      .withStandardAttributes({
        email: true,
        emailVerified: true,
        preferredUsername: true,
      })
      .withCustomAttributes('tenant_id', 'role');

    const writableAttributes = new cognito.ClientAttributes().withStandardAttributes({
      email: true,
      preferredUsername: true,
    });

    const webCallbackUrls = [
      ...(props.webCallbackUrls ?? [
        `${appOrigin}/auth/callback`,
        `${appOrigin}`,
        'http://localhost:5173/auth/callback',
        'http://localhost:5173/',
      ]),
    ];
    const webLogoutUrls = [
      ...(props.webLogoutUrls ?? [
        `${appOrigin}/`,
        `${appOrigin}`,
        'http://localhost:5173/',
      ]),
    ];

    this.webSpaClient = this.userPool.addClient('WebSpaClient', {
      userPoolClientName: 'exorig-web-spa',
      generateSecret: false,
      authFlows: {
        userSrp: true,
        userPassword: false,
        adminUserPassword: false,
        custom: false,
      },
      oAuth: {
        flows: {
          authorizationCodeGrant: true,
          implicitCodeGrant: false,
          clientCredentials: false,
        },
        scopes: [
          cognito.OAuthScope.OPENID,
          cognito.OAuthScope.EMAIL,
          cognito.OAuthScope.PROFILE,
        ],
        callbackUrls: webCallbackUrls,
        logoutUrls: webLogoutUrls,
      },
      accessTokenValidity: cdk.Duration.hours(1),
      idTokenValidity: cdk.Duration.hours(1),
      refreshTokenValidity: cdk.Duration.days(7),
      enableTokenRevocation: true,
      preventUserExistenceErrors: true,
      readAttributes: readableAttributes,
      writeAttributes: writableAttributes,
    });

    const cliCallbackUrls = [
      ...(props.cliCallbackUrls ?? [
        'http://127.0.0.1:8765/callback',
        'http://localhost:8765/callback',
        `${appOrigin}/cli-auth`,
        'http://localhost:5173/cli-auth',
      ]),
    ];
    const cliLogoutUrls = [
      ...(props.cliLogoutUrls ?? [
        'http://127.0.0.1:8765/logout',
        `${appOrigin}/`,
        'http://localhost:5173/',
      ]),
    ];

    this.cliClient = this.userPool.addClient('CliClient', {
      userPoolClientName: 'exorig-cli',
      generateSecret: false,
      authFlows: {
        userSrp: true,
        userPassword: false,
        adminUserPassword: false,
        custom: true,
      },
      oAuth: {
        flows: {
          authorizationCodeGrant: true,
          implicitCodeGrant: false,
          clientCredentials: false,
        },
        scopes: [
          cognito.OAuthScope.OPENID,
          cognito.OAuthScope.EMAIL,
          cognito.OAuthScope.PROFILE,
        ],
        callbackUrls: cliCallbackUrls,
        logoutUrls: cliLogoutUrls,
      },
      accessTokenValidity: cdk.Duration.hours(1),
      idTokenValidity: cdk.Duration.hours(1),
      refreshTokenValidity: cdk.Duration.days(14),
      enableTokenRevocation: true,
      preventUserExistenceErrors: true,
      readAttributes: readableAttributes,
      writeAttributes: writableAttributes,
    });

    this.oidcIssuerUrl = `https://cognito-idp.${stack.region}.amazonaws.com/${this.userPool.userPoolId}`;
  }
}
