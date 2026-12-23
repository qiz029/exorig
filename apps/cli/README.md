# ExoRig CLI (`exorig`)

Zero-dependency single-binary Go CLI for the ExoRig multi-tenant cloud agent workstation platform.

## Build

```bash
go build -o exorig ./cmd/exorig
```

## Commands

```bash
# Authenticate using unified Amazon Cognito / Web OIDC (PKCE localhost callback + Device Flow fallback)
exorig login --authority https://cognito-idp.us-east-2.amazonaws.com/us-east-2_EXAMPLE \
  --client-id <client-id> \
  --api-url https://api.exorig.example.com

# Inspect identity & realtime L0 budget / active workers
exorig whoami
exorig status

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
