# ExoRig CLI (`exorig`)

Zero-dependency single-binary Go CLI for the ExoRig multi-tenant cloud agent workstation platform.

## Build

```bash
go build -o exorig ./cmd/exorig
```

## Default Endpoints (`exorig.dev`)

- Control Plane API: `https://api.exorig.dev` (`EXORIG_API_URL`)
- Auth Provider: `cognito` or `workos` (`EXORIG_AUTH_PROVIDER`, auto-detected from `*.authkit.app`)
- Cognito OIDC Auth: `https://auth.exorig.dev` (`EXORIG_OIDC_AUTHORITY`)
- Cognito CLI Client: `8n5uni9emuim0ahnstue264bv` (`EXORIG_OIDC_CLIENT_ID`)
- Web Console: `https://app.exorig.dev` (`EXORIG_WEB_URL`)

## Commands

```bash
# Authenticate using Amazon Cognito or WorkOS AuthKit (PKCE localhost callback + native RFC 8628 Device Flow)
exorig login
exorig login --device
exorig login --auth-provider workos --authority https://your-subdomain.authkit.app --client-id client_... --device

# Inspect identity & realtime L0 budget / active workers
exorig whoami
exorig status

# Invite-only multi-tenant management
exorig tenant status
exorig tenant invite create --budget 150 --max-workers 4
exorig tenant redeem EXOR-INV-XXXX-XXXX

# BYOK LLM secret vault (stored in AWS Secrets Manager; plaintext is never echoed)
exorig byok list
exorig byok set anthropic --from-env ANTHROPIC_API_KEY
exorig byok set openai           # prompts securely via non-echo stdin
exorig byok delete google

# Manage L1/L3 cloud workers
exorig worker spawn --agent claude-code --os windows --compute gpu-l4 --display virtual-gui
exorig worker list
exorig worker stop wrk-win-01
exorig worker resume wrk-win-01 --agent codex

# Open on-demand 60fps AWS NICE DCV stream
exorig dcv wrk-win-01

# Inspect & export L2 semantic checkpoints safely to external Git PR branch
exorig checkpoint list
exorig checkpoint export cp-20261223-04 --policy manifest-pointer
```
