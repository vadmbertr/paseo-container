#!/usr/bin/env bash
set -euo pipefail

BOX="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

DEFAULT_OCI_IMAGE="ghcr.io/vadmbertr/paseo-container:latest"
DEFAULT_LOCAL_IMAGE="paseo-box:local"
if [[ -f "$BOX/box.env" ]]; then
    # shellcheck source=/dev/null
    source "$BOX/box.env"
fi

OCI_IMAGE="${PASEO_BOX_IMAGE:-$DEFAULT_OCI_IMAGE}"
LOCAL_IMAGE="$DEFAULT_LOCAL_IMAGE"
SIF="${PC_SIF:-$BOX/paseo-box.sif}"

resolve_gh_token() {
    local tok="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
    if [[ -z "$tok" || "$tok" == "replace_me" ]] && [[ -r "$BOX/secrets.env" ]]; then
        tok="$(awk '
            /^[[:space:]]*GH_TOKEN=/ {
                val = $0
                sub(/^[[:space:]]*GH_TOKEN=/, "", val)
                sub(/\r$/, "", val)
                if ((val ~ /^".*"$/) || (val ~ /^'\''.*'\''$/)) {
                    val = substr(val, 2, length(val) - 2)
                }
            }
            END {
                if (val ~ /[^[:space:]]/ && val != "replace_me") print val
            }
        ' "$BOX/secrets.env")"
    fi
    if [[ -z "$tok" || "$tok" == "replace_me" ]] && command -v gh >/dev/null 2>&1; then
        tok="$(gh auth token 2>/dev/null || true)"
    fi
    if [[ -n "$tok" && "$tok" != "replace_me" ]]; then
        printf '%s\n' "$tok"
    fi
}

prepare_secret_args() {
    secret_args=()
    local tok
    tok="$(resolve_gh_token)"
    if [[ -n "$tok" ]]; then
        export GH_TOKEN="$tok"
        secret_args+=(--secret id=gh_token,env=GH_TOKEN)
    fi
}

if command -v docker >/dev/null 2>&1; then
    RUNTIME=docker
elif command -v apptainer >/dev/null 2>&1; then
    RUNTIME=apptainer
else
    echo "Neither a Docker runtime nor Apptainer is available" >&2
    exit 1
fi

case "$RUNTIME" in
    docker)
        case "${1:-build}" in
            build)
                prepare_secret_args
                docker build ${secret_args[@]+"${secret_args[@]}"} -t "$LOCAL_IMAGE" "$BOX"
                ;;
            publish)
                # Publish both architectures
                prepare_secret_args
                docker buildx build \
                    --platform linux/amd64,linux/arm64 \
                    -t "$OCI_IMAGE" \
                    ${secret_args[@]+"${secret_args[@]}"} \
                    --push \
                    "$BOX"
                ;;
            sync)
                # Use the image published to GHCR
                docker pull "$OCI_IMAGE"
                docker tag "$OCI_IMAGE" "$LOCAL_IMAGE"
                ;;
            *)
                echo "Usage: $0 [build|publish|sync]" >&2
                exit 1
                ;;
        esac
        ;;
    apptainer)
        case "${1:-sync}" in
            sync)
                APPTAINER_TMP="${APPTAINER_TMPDIR:-$BOX/home/.apptainer}"
                APPTAINER_CACHE="${APPTAINER_CACHEDIR:-$APPTAINER_TMP/cache}"
                mkdir -p "$APPTAINER_TMP" "$APPTAINER_CACHE"
                export APPTAINER_TMPDIR="$APPTAINER_TMP"
                export APPTAINER_CACHEDIR="$APPTAINER_CACHE"

                apptainer pull --force \
                    "$SIF" \
                    "docker://$OCI_IMAGE"
                ;;
            build|publish)
                echo "Local '$1' requires Docker; on Apptainer run: $0 sync" >&2
                exit 1
                ;;
            *)
                echo "Usage: $0 [sync]" >&2
                exit 1
                ;;
        esac
        ;;
esac
