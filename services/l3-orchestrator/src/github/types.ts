export type GitHubAccountType = 'User' | 'Organization';
export type GitHubRepositorySelection = 'all' | 'selected';

export interface GitHubInstallationRecord {
  installation_id: number;
  tenant_id: string;
  account_login: string;
  account_type: GitHubAccountType;
  repository_selection: GitHubRepositorySelection;
  installed_at: string;
  updated_at: string;
}

export interface GitHubAccessibleRepo {
  id: number;
  full_name: string;
  name: string;
  owner: string;
  private: boolean;
  default_branch: string;
  clone_url: string;
  html_url: string;
}

export interface GitHubConnectionStatus {
  app_configured: boolean;
  app_slug?: string;
  install_url?: string;
  installations: GitHubInstallationRecord[];
  pat_configured: boolean;
  pat_last4?: string;
}

export interface GitHubCallbackRequest {
  code: string;
  installation_id: number | string;
  setup_action?: string;
}

export interface GitHubPullRequestResult {
  repo_id: string;
  alias: string;
  branch: string;
  pr_number?: number;
  pr_url?: string;
  title?: string;
  skipped: boolean;
  reason?: string;
}

export interface GitHubAppSecretConfig {
  app_id: string;
  app_slug: string;
  client_id: string;
  client_secret: string;
  private_key_pem: string;
}

export class GitHubError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'GitHubError';
    this.statusCode = statusCode;
  }
}

export function parseGitHubOwnerRepo(
  gitUrl: string,
): { owner: string; repo: string } | undefined {
  const trimmed = (gitUrl ?? '').trim();
  const httpsMatch = trimmed.match(
    /^https?:\/\/(?:[^@]+@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
  );
  if (httpsMatch) {
    return { owner: httpsMatch[1], repo: httpsMatch[2] };
  }
  const sshMatch = trimmed.match(
    /^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
  );
  if (sshMatch) {
    return { owner: sshMatch[1], repo: sshMatch[2] };
  }
  return undefined;
}
