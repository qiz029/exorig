#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [ $# -lt 1 ]; then
  echo "Usage: $0 <version> [--upload]" >&2
  echo "Example: $0 0.1.0 --upload" >&2
  exit 1
fi

RAW_VERSION="$1"
VERSION="${RAW_VERSION#v}"
UPLOAD=0
RELEASE_NOTES="${EXORIG_RELEASE_NOTES:-ExoRig CLI v${VERSION}}"
MIN_SUPPORTED="${EXORIG_MIN_SUPPORTED_VERSION:-0.1.0}"
RELEASE_BASE_URL="${EXORIG_RELEASE_BASE_URL:-https://app.exorig.dev}"
RELEASE_BASE_URL="${RELEASE_BASE_URL%/}"
AWS_PROFILE_NAME="${AWS_PROFILE:-exorig}"
AWS_REGION_NAME="${AWS_REGION:-us-east-2}"
if [ -n "${EXORIG_WEB_BUCKET:-}" ]; then
  S3_BUCKET="${EXORIG_WEB_BUCKET}"
else
  AWS_ACCOUNT_ID="${AWS_ACCOUNT_ID:-$(aws --profile "${AWS_PROFILE_NAME}" sts get-caller-identity --query Account --output text 2>/dev/null || echo "123456789012")}"
  S3_BUCKET="exorig-web-console-${AWS_ACCOUNT_ID}-${AWS_REGION_NAME}"
fi

shift
while [ $# -gt 0 ]; do
  case "$1" in
    --upload) UPLOAD=1 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
  shift
done

if ! printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$'; then
  echo "error: invalid semantic version '${RAW_VERSION}' (expected e.g. 0.1.0)" >&2
  exit 1
fi

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

file_size_of() {
  wc -c < "$1" | tr -d '[:space:]'
}

# 1. Sync canonical SKILL.md into embedded CLI skill (and apps/web/public/skill.md if present).
SKILL_SRC="${REPO_ROOT}/skills/exorig-setup/SKILL.md"
SKILL_CLI_DST="${REPO_ROOT}/apps/cli/internal/skill/SKILL.md"
cp "${SKILL_SRC}" "${SKILL_CLI_DST}"
if [ -d "${REPO_ROOT}/apps/web/public" ]; then
  cp "${SKILL_SRC}" "${REPO_ROOT}/apps/web/public/skill.md"
fi

SKILL_SHA256="$(sha256_of "${SKILL_SRC}")"
COMMIT="$(git -C "${REPO_ROOT}" rev-parse --short HEAD 2>/dev/null || echo "none")"
BUILT_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

OUT_DIR="${REPO_ROOT}/dist/cli-release/v${VERSION}"
rm -rf "${OUT_DIR}"
mkdir -p "${OUT_DIR}"

TARGETS=(
  "darwin/arm64"
  "darwin/amd64"
  "linux/amd64"
  "linux/arm64"
  "windows/amd64"
)

LDFLAGS="-s -w -X github.com/exorig/cli/internal/version.Version=${VERSION} -X github.com/exorig/cli/internal/version.Commit=${COMMIT} -X github.com/exorig/cli/internal/version.BuiltAt=${BUILT_AT} -X github.com/exorig/cli/internal/version.DefaultReleaseBaseURL=${RELEASE_BASE_URL}"

echo "Building ExoRig CLI v${VERSION} (commit=${COMMIT}, built=${BUILT_AT})..."
: > "${OUT_DIR}/SHA256SUMS"

ARTIFACTS_JSON_ENTRIES=""
for target in "${TARGETS[@]}"; do
  GOOS="${target%/*}"
  GOARCH="${target#*/}"
  EXT=""
  if [ "${GOOS}" = "windows" ]; then
    EXT=".exe"
  fi
  BIN_NAME="exorig-${GOOS}-${GOARCH}${EXT}"
  BIN_PATH="${OUT_DIR}/${BIN_NAME}"

  echo "  -> ${GOOS}/${GOARCH} (${BIN_NAME})"
  (
    cd "${REPO_ROOT}/apps/cli"
    CGO_ENABLED=0 GOOS="${GOOS}" GOARCH="${GOARCH}" \
      go build -trimpath -ldflags="${LDFLAGS}" -o "${BIN_PATH}" ./cmd/exorig
  )

  SHA="$(sha256_of "${BIN_PATH}")"
  SIZE="$(file_size_of "${BIN_PATH}")"
  printf '%s  %s\n' "${SHA}" "${BIN_NAME}" >> "${OUT_DIR}/SHA256SUMS"

  URL="${RELEASE_BASE_URL}/releases/v${VERSION}/${BIN_NAME}"
  ENTRY="    \"${GOOS}/${GOARCH}\": {
      \"url\": \"${URL}\",
      \"sha256\": \"${SHA}\",
      \"size\": ${SIZE}
    }"
  if [ -n "${ARTIFACTS_JSON_ENTRIES}" ]; then
    ARTIFACTS_JSON_ENTRIES="${ARTIFACTS_JSON_ENTRIES},
${ENTRY}"
  else
    ARTIFACTS_JSON_ENTRIES="${ENTRY}"
  fi
done

MANIFEST_PATH="${OUT_DIR}/manifest.json"
LATEST_PATH="${REPO_ROOT}/dist/cli-release/latest.json"

cat > "${MANIFEST_PATH}" <<EOF
{
  "version": "${VERSION}",
  "released_at": "${BUILT_AT}",
  "min_supported_version": "${MIN_SUPPORTED}",
  "skill_sha256": "${SKILL_SHA256}",
  "notes": "${RELEASE_NOTES}",
  "artifacts": {
${ARTIFACTS_JSON_ENTRIES}
  }
}
EOF
cp "${MANIFEST_PATH}" "${LATEST_PATH}"

echo "Release artifacts generated in ${OUT_DIR}:"
ls -lh "${OUT_DIR}"

if [ "${UPLOAD}" -eq 1 ]; then
  echo "Uploading release v${VERSION} to s3://${S3_BUCKET} (profile=${AWS_PROFILE_NAME}, region=${AWS_REGION_NAME})..."

  for target in "${TARGETS[@]}"; do
    GOOS="${target%/*}"
    GOARCH="${target#*/}"
    EXT=""
    if [ "${GOOS}" = "windows" ]; then
      EXT=".exe"
    fi
    BIN_NAME="exorig-${GOOS}-${GOARCH}${EXT}"
    aws s3 cp "${OUT_DIR}/${BIN_NAME}" "s3://${S3_BUCKET}/releases/v${VERSION}/${BIN_NAME}" \
      --profile "${AWS_PROFILE_NAME}" --region "${AWS_REGION_NAME}" \
      --content-type "application/octet-stream" \
      --cache-control "public, max-age=31536000, immutable"
  done

  aws s3 cp "${OUT_DIR}/SHA256SUMS" "s3://${S3_BUCKET}/releases/v${VERSION}/SHA256SUMS" \
    --profile "${AWS_PROFILE_NAME}" --region "${AWS_REGION_NAME}" \
    --content-type "text/plain; charset=utf-8" \
    --cache-control "public, max-age=31536000, immutable"

  aws s3 cp "${MANIFEST_PATH}" "s3://${S3_BUCKET}/releases/v${VERSION}/manifest.json" \
    --profile "${AWS_PROFILE_NAME}" --region "${AWS_REGION_NAME}" \
    --content-type "application/json; charset=utf-8" \
    --cache-control "public, max-age=31536000, immutable"

  aws s3 cp "${LATEST_PATH}" "s3://${S3_BUCKET}/releases/latest.json" \
    --profile "${AWS_PROFILE_NAME}" --region "${AWS_REGION_NAME}" \
    --content-type "application/json; charset=utf-8" \
    --cache-control "no-cache"

  aws s3 cp "${REPO_ROOT}/scripts/install.sh" "s3://${S3_BUCKET}/install.sh" \
    --profile "${AWS_PROFILE_NAME}" --region "${AWS_REGION_NAME}" \
    --content-type "text/x-shellscript; charset=utf-8" \
    --cache-control "no-cache"

  aws s3 cp "${REPO_ROOT}/scripts/install.ps1" "s3://${S3_BUCKET}/install.ps1" \
    --profile "${AWS_PROFILE_NAME}" --region "${AWS_REGION_NAME}" \
    --content-type "text/plain; charset=utf-8" \
    --cache-control "no-cache"

  aws s3 cp "${SKILL_SRC}" "s3://${S3_BUCKET}/skill.md" \
    --profile "${AWS_PROFILE_NAME}" --region "${AWS_REGION_NAME}" \
    --content-type "text/markdown; charset=utf-8" \
    --cache-control "no-cache"

  echo "Upload complete for ExoRig CLI v${VERSION}."
fi
