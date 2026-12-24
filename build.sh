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

if [[ -n "${PC_RUNTIME:-}" ]]; then
    case "$PC_RUNTIME" in
        docker|apptainer|native) RUNTIME="$PC_RUNTIME" ;;
        *) echo "Unsupported PC_RUNTIME: $PC_RUNTIME (expected docker, apptainer, or native)" >&2; exit 1 ;;
    esac
elif command -v docker >/dev/null 2>&1; then
    RUNTIME=docker
elif command -v apptainer >/dev/null 2>&1; then
    RUNTIME=apptainer
else
    echo "Neither a Docker runtime nor Apptainer is available (set PC_RUNTIME=native to run without a container)" >&2
    exit 1
fi

has_node22() {
    local ver major
    command -v node >/dev/null 2>&1 || return 1
    ver="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)"
    major="${ver%%[^0-9]*}"
    [[ -n "$major" ]] && ((major >= 22))
}

resolve_native_arch() {
    case "$(uname -m)" in
        x86_64|amd64) echo amd64 ;;
        aarch64|arm64) echo arm64 ;;
        *) echo "Unsupported architecture: $(uname -m)" >&2; return 1 ;;
    esac
}

resolve_native_base_repo() {
    local base_image base_sha base_repo head_sha
    base_image="$(sed -n 's/^ARG BASE=//p' "$BOX/Dockerfile" 2>/dev/null | head -n 1)"
    case "$base_image" in
        ghcr.io/vadmbertr/paseo-container:sha-*)
            base_sha="${base_image##*:sha-}"
            base_repo="${PC_BASE_REPO:-$BOX/../paseo-container}"
            if [[ ! -d "$base_repo" ]]; then
                printf 'Overlay native sync needs a local paseo-container checkout at %s:\n' "$base_repo" >&2
                printf '  git clone https://github.com/vadmbertr/paseo-container.git %q && git -C %q checkout %s\n' \
                    "$base_repo" "$base_repo" "$base_sha" >&2
                printf 'Or set PC_BASE_REPO=/path/to/paseo-container.\n' >&2
                return 1
            fi
            if [[ "${PC_BASE_ALLOW_DIRTY:-0}" != 1 ]] && git -C "$base_repo" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
                head_sha="$(git -C "$base_repo" rev-parse HEAD 2>/dev/null || true)"
                if [[ -n "$head_sha" && "$head_sha" != "$base_sha" ]]; then
                    printf 'Base repo %s is at %s, expected pinned %s.\n' "$base_repo" "$head_sha" "$base_sha" >&2
                    printf 'Run: git -C %q checkout %s (or set PC_BASE_ALLOW_DIRTY=1 to override).\n' "$base_repo" "$base_sha" >&2
                    return 1
                fi
            fi
            printf '%s\n' "$(cd "$base_repo" && pwd -P)"
            ;;
        *)
            printf '%s\n' "$BOX"
            ;;
    esac
}

ensure_native_toolchain() {
    local prefix="$1" cache_dir="$2"
    local missing=() nix_profile nix_bin pkg
    local want_all="${PC_USE_NIX:-0}"
    nix_profile="${PC_NIX_PROFILE:-}"
    if [[ -z "$nix_profile" && -f "$prefix/etc/nix-bin" ]]; then
        nix_bin="$(<"$prefix/etc/nix-bin")"
        if [[ -d "$nix_bin" ]]; then
            export PATH="$nix_bin:$PATH"
        fi
    fi

    has_runtime_cmd() {
        local found
        found="$(command -v "$1" 2>/dev/null || true)"
        [[ -n "$found" ]] || return 1
        if [[ -n "${HOME:-}" && "$found" == "$HOME/"* ]]; then
            [[ "$found" == "$prefix/"* || ( -n "$nix_profile" && "$found" == "$nix_profile/"* ) ]] || return 1
        fi
        return 0
    }

    collect_missing() {
        missing=()
        if [[ "$want_all" == 1 ]] || ! has_runtime_cmd node || ! has_node22; then missing+=(nodejs_22); fi
        if [[ "$want_all" == 1 ]] || ! has_runtime_cmd gh; then missing+=(gh); fi
        if [[ "$want_all" == 1 ]] || ! has_runtime_cmd rg; then missing+=(ripgrep); fi
        if [[ "$want_all" == 1 ]] || ! has_runtime_cmd zsh; then missing+=(zsh); fi
    }
    collect_missing

    if ((${#missing[@]} > 0)) && { command -v nix >/dev/null 2>&1 || [[ -r /applis/site/nix.sh ]]; }; then
        if ! command -v nix >/dev/null 2>&1 && [[ -r /applis/site/nix.sh ]]; then
            set +u
            # shellcheck source=/dev/null
            source /applis/site/nix.sh >/dev/null 2>&1 || source /applis/site/nix.sh
            set -u
        fi
        if [[ -z "$nix_profile" ]]; then
            if [[ -n "${NIX_USER_PROFILE_DIR:-}" && -w "$NIX_USER_PROFILE_DIR" ]]; then
                nix_profile="$NIX_USER_PROFILE_DIR/paseo-box"
            else
                nix_profile="$prefix/nix-profile"
            fi
        fi
        if [[ -d "$nix_profile/bin" ]]; then
            export PATH="$nix_profile/bin:$PATH"
            want_all=0
            collect_missing
        fi
        if ((${#missing[@]} > 0)) && command -v nix >/dev/null 2>&1; then
            local installables=()
            for pkg in "${missing[@]}"; do
                installables+=("github:NixOS/nixpkgs/${NIXPKGS_REV}#${pkg}")
            done
            mkdir -p "$(dirname "$nix_profile")" "$cache_dir/nix"
            XDG_CACHE_HOME="$cache_dir" nix profile install --profile "$nix_profile" "${installables[@]}"
        fi
        if [[ -d "$nix_profile/bin" ]]; then
            export PATH="$nix_profile/bin:$PATH"
            printf '%s\n' "$nix_profile/bin" >"$prefix/etc/nix-bin"
        fi
    fi

    if ! has_node22 || ! command -v npm >/dev/null 2>&1; then
        echo "Node.js >= 22 and npm are required for native mode (install via Nix or host PATH)." >&2
        return 1
    fi
}

install_native_uv() {
    local prefix="$1" target_arch="$2" uv_arch tarball url tmp_uv
    if [[ -x "$prefix/bin/uv" ]] && "$prefix/bin/uv" --version 2>/dev/null | grep -Fq "uv ${UV_VERSION}"; then
        return 0
    fi
    case "$target_arch" in
        amd64) uv_arch=x86_64 ;;
        arm64) uv_arch=aarch64 ;;
    esac
    tarball="uv-${uv_arch}-unknown-linux-musl.tar.gz"
    url="https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${tarball}"
    tmp_uv="$(mktemp -d "${TMPDIR:-/tmp}/pc-uv.XXXXXX")"
    (
        cd "$tmp_uv"
        curl --retry 3 --retry-delay 2 -fsSL -o "$tarball" "$url"
        curl --retry 3 --retry-delay 2 -fsSL -o "${tarball}.sha256" "${url}.sha256"
        sha256sum -c "${tarball}.sha256"
        tar -xzf "$tarball" --strip-components=1
        install -m 0755 uv "$prefix/bin/uv"
        install -m 0755 uvx "$prefix/bin/uvx"
    )
    rm -rf "$tmp_uv"
}

install_native_paseo_tui() {
    local prefix="$1" target_arch="$2" token arch release_path asset_field
    local curl_auth=() release_json release_tag tarball tmp_tui asset url docs
    case "$target_arch" in
        amd64) arch=x64 ;;
        arm64) arch=arm64 ;;
    esac
    case "$PASEO_TUI_VERSION" in
        latest) release_path=latest ;;
        *) release_path="tags/$PASEO_TUI_VERSION" ;;
    esac
    token="$(resolve_gh_token || true)"
    asset_field=browser_download_url
    if [[ -n "$token" ]]; then
        curl_auth=(-H "Authorization: Bearer $token")
        asset_field=url
    fi
    release_json="$(curl --retry 3 --retry-delay 2 -fsSL ${curl_auth[@]+"${curl_auth[@]}"} \
        -H 'Accept: application/vnd.github+json' \
        "https://api.github.com/repos/${PASEO_TUI_REPO}/releases/${release_path}")"
    release_tag="$(printf '%s\n' "$release_json" | jq -er '.tag_name')"
    if [[ -x "$prefix/bin/paseo-tui" ]] && [[ "$("$prefix/bin/paseo-tui" --version 2>/dev/null || true)" == "paseo-tui ${release_tag#v}" ]]; then
        return 0
    fi
    tarball="paseo-tui-linux-${arch}.tar.gz"
    tmp_tui="$(mktemp -d "${TMPDIR:-/tmp}/pc-tui-dl.XXXXXX")"
    (
        cd "$tmp_tui"
        for asset in "$tarball" checksums.txt; do
            url="$(printf '%s\n' "$release_json" | jq -er --arg name "$asset" --arg field "$asset_field" \
                '.assets[] | select(.name == $name) | .[$field]')"
            curl --retry 3 --retry-delay 2 -fsSL ${curl_auth[@]+"${curl_auth[@]}"} -H 'Accept: application/octet-stream' -o "$asset" "$url"
        done
        grep "  ${tarball}$" checksums.txt | sha256sum -c -
        tar -xzf "$tarball"
        install -m 0755 paseo-tui "$prefix/bin/paseo-tui"
    )
    rm -rf "$tmp_tui"
    docs="$prefix/share/doc/paseo-tui"
    mkdir -p "$docs"
    printf 'installed from github.com/%s@%s\n' "$PASEO_TUI_REPO" "$release_tag" >"$docs/BUILD"
    test "$("$prefix/bin/paseo-tui" --version)" = "paseo-tui ${release_tag#v}"
}

native_sync() {
    local prefix base_repo versions_file cache_dir target_arch server_entry tmp_eco
    prefix="${PC_NATIVE_PREFIX:-$BOX/native}"
    mkdir -p "$prefix/bin" "$prefix/etc" "$prefix/opt" "$prefix/share"
    chmod 700 "$prefix"

    base_repo="$(resolve_native_base_repo)"
    if [[ -f "$BOX/versions.env" ]]; then
        versions_file="$BOX/versions.env"
    elif [[ -f "$base_repo/versions.env" ]]; then
        versions_file="$base_repo/versions.env"
    else
        echo "versions.env not found in $BOX or $base_repo" >&2
        return 1
    fi
    # shellcheck source=/dev/null
    source "$versions_file"

    if [[ -n "${PC_CACHE_DIR:-}" ]]; then
        cache_dir="$PC_CACHE_DIR"
    elif [[ -d /scratch && -w /scratch ]]; then
        local scratch_user="/scratch/${USER:-$(id -un)}"
        mkdir -p "$scratch_user"
        chmod 700 "$scratch_user" 2>/dev/null || true
        cache_dir="$scratch_user/.cache/paseo-box"
    else
        cache_dir="$prefix/.cache"
    fi
    mkdir -p "$cache_dir/nix" "$cache_dir/npm" "$cache_dir/uv" "$cache_dir/config" "$cache_dir/share"
    export XDG_CACHE_HOME="$cache_dir"
    export npm_config_cache="$cache_dir/npm"
    export UV_CACHE_DIR="$cache_dir/uv"

    ensure_native_toolchain "$prefix" "$cache_dir"
    target_arch="$(resolve_native_arch)"
    export PATH="$prefix/bin:$PATH"

    # Install @getpaseo/server and @getpaseo/client explicitly alongside cli so they land
    # flat under $prefix/lib/node_modules/@getpaseo/, matching the container image layout.
    XDG_CONFIG_HOME="$cache_dir/config" XDG_DATA_HOME="$cache_dir/share" \
    npm install -g --prefix "$prefix" \
        "@getpaseo/cli@${PASEO_VERSION}" \
        "@getpaseo/server@${PASEO_VERSION}" \
        "@getpaseo/client@${PASEO_VERSION}" \
        "@opencode/cli@${OPENCODE_VERSION}" \
        "bun@${BUN_VERSION}"

    server_entry="$prefix/lib/node_modules/@getpaseo/server/dist/scripts/supervisor-entrypoint.js"
    printf '%s\n' "$server_entry" >"$prefix/etc/paseo-server-entry"
    test -f "$server_entry"
    node -e '
        const { createRequire } = require("node:module");
        const req = createRequire(process.argv[1]);
        req.resolve("@getpaseo/server/daemon-control");
        req.resolve("@getpaseo/client/node");
        req("node-pty");
    ' "$server_entry"

    install_native_uv "$prefix" "$target_arch"
    export UV_TOOL_DIR="$prefix/share/uv/tools"
    export UV_TOOL_BIN_DIR="$prefix/bin"
    export UV_PYTHON_INSTALL_DIR="$prefix/share/uv/python"
    "$prefix/bin/uv" python install 3.14
    for attempt in 1 2 3; do
        "$prefix/bin/uv" tool install --python 3.14 "mistral-vibe@${MISTRAL_VIBE_VERSION}" && break
        test "$attempt" -lt 3 || return 1
    done

    # Upstream xerj.org/get has no checksum verification (matches Dockerfile).
    if [[ ! -x "$prefix/bin/xerj" ]] || ! "$prefix/bin/xerj" --version 2>/dev/null | grep -Fq "${XERJ_VERSION#v}"; then
        curl --retry 3 --retry-delay 2 -fsSL https://xerj.org/get | XERJ_INSTALL_DIR="$prefix/bin" XERJ_VERSION="$XERJ_VERSION" sh
    fi

    tmp_eco="$(mktemp -d "${TMPDIR:-/tmp}/pc-eco.XXXXXX")"
    git clone --depth 1 --branch "$PASEO_ECOLOGITS_VERSION" \
        "https://github.com/${PASEO_ECOLOGITS_REPO}.git" "$tmp_eco/paseo-ecologits"
    rm -rf "$tmp_eco/paseo-ecologits/.git"
    npm ci --prefix "$tmp_eco/paseo-ecologits" --omit=dev --ignore-scripts
    chmod 755 "$tmp_eco/paseo-ecologits/bin/report.mjs" "$tmp_eco/paseo-ecologits/bin/backfill.mjs"
    rm -rf "$prefix/opt/paseo-ecologits"
    mv "$tmp_eco/paseo-ecologits" "$prefix/opt/paseo-ecologits"
    rm -rf "$tmp_eco"
    ln -sfn "$prefix/opt/paseo-ecologits/bin/report.mjs" "$prefix/bin/paseo-ecologits-report"
    ln -sfn "$prefix/opt/paseo-ecologits/bin/backfill.mjs" "$prefix/bin/paseo-ecologits-backfill"

    install_native_paseo_tui "$prefix" "$target_arch"

    # Stage base config/router/scripts first, then layer overlay delta if different.
    rm -rf "$prefix/opt/paseo-box-config" "$prefix/opt/paseo-box"
    mkdir -p "$prefix/opt/paseo-box-config" "$prefix/opt/paseo-box/router" "$prefix/opt/paseo-box/router-plugin"
    cp -a "$base_repo/config/." "$prefix/opt/paseo-box-config/"
    cp -a "$base_repo/router/." "$prefix/opt/paseo-box/router/"
    cp -a "$base_repo/router-plugin/." "$prefix/opt/paseo-box/router-plugin/"
    if [[ "$BOX" != "$base_repo" ]]; then
        [[ -d "$BOX/config" ]] && cp -a "$BOX/config/." "$prefix/opt/paseo-box-config/"
        [[ -d "$BOX/router" ]] && cp -a "$BOX/router/." "$prefix/opt/paseo-box/router/"
        [[ -d "$BOX/router-plugin" ]] && cp -a "$BOX/router-plugin/." "$prefix/opt/paseo-box/router-plugin/"
    fi
    chmod 755 "$prefix/opt/paseo-box/router/paseo-role.mjs" "$prefix/opt/paseo-box/router/paseo-router.mjs"
    ln -sfn "$prefix/opt/paseo-box/router-plugin" "$prefix/opt/paseo-box-router"
    ln -sfn "$prefix/opt/paseo-box/router/paseo-role.mjs" "$prefix/bin/paseo-role"
    ln -sfn "$prefix/opt/paseo-box/router/paseo-router.mjs" "$prefix/bin/paseo-router"
    install -m 0755 "$prefix/opt/paseo-box-config/pc-xerj" "$prefix/bin/pc-xerj"
    install -m 0755 "$base_repo/paseo-box-entry" "$prefix/bin/paseo-box-entry"
    install -m 0755 "$base_repo/paseo-box-tui" "$prefix/bin/paseo-box-tui"

    if [[ -f "$BOX/config/native-install.local" ]]; then
        PREFIX="$prefix" TARGETARCH="$target_arch" BOX="$BOX" BASE_REPO="$base_repo" \
            bash "$BOX/config/native-install.local"
    fi
}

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
    native)
        case "${1:-sync}" in
            sync)
                native_sync
                ;;
            build|publish)
                echo "Local '$1' requires Docker; in native mode run: $0 sync" >&2
                exit 1
                ;;
            *)
                echo "Usage: $0 [sync]" >&2
                exit 1
                ;;
        esac
        ;;
esac
