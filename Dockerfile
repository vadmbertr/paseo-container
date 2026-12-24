# Child image of the official Paseo daemon: adds the harness CLIs
# (OpenCode and Mistral Vibe) and the toolchain (XERJ, uv, zsh, ...).
#
# Base is pinned; override with --build-arg BASE=... when chasing a release.
ARG BASE=ghcr.io/getpaseo/paseo:0.17.4
FROM ${BASE}

# The stock entrypoint runs root setup, then drops the daemon and agents to
# the non-root paseo user (uid/gid 1000). Child images must stay USER root.
USER root

# Container dependencies (ocbox set, minus what the paseo base already ships:
# bash ca-certificates curl git gosu lbzip2 openssh-client procps tini).
# Base is node:22-bookworm-slim, so the contrib repo line from ocbox ports as-is.
RUN echo 'deb http://deb.debian.org/debian bookworm main contrib' \
      > /etc/apt/sources.list.d/contrib.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
       gh ripgrep \
       less \
       zsh htop nvtop vim \
       rsync parallel \
       jq pigz zstd lz4 xz-utils bzip2 \
       ncdu tree pv progress \
       file lsof strace zip unzip \
    && rm -rf /var/lib/apt/lists/*

RUN git clone --depth 1 https://github.com/ohmyzsh/ohmyzsh.git /usr/local/share/oh-my-zsh \
    && printf '%s\n' \
        'export ZSH=/usr/local/share/oh-my-zsh' \
        'DISABLE_AUTO_UPDATE="true"' \
        'ZSH_THEME="bureau"' \
        'plugins=(git common-aliases)' \
        'source "$ZSH/oh-my-zsh.sh"' \
        >> /etc/zsh/zshrc

# Harness CLIs. OpenCode pinned to 2.3.0 (matches the plugin interface).
RUN npm install -g @opencode/cli@2.3.0 bun@1.5.0

COPY --from=ghcr.io/astral-sh/uv:0.13.8 /uv /uvx /usr/local/bin/

# Vibe 3.2.0 ships vibe-acp; install outside root's home for the paseo user.
RUN set -eu; \
    export UV_TOOL_DIR=/usr/local/share/uv/tools UV_TOOL_BIN_DIR=/usr/local/bin \
        UV_PYTHON_INSTALL_DIR=/usr/local/share/uv/python; \
    uv python install 3.14; \
    for attempt in 1 2 3; do \
        uv tool install --python 3.14 mistral-vibe@3.2.0 && break; \
        test "$attempt" -lt 3 || exit 1; \
    done

RUN opencode --version \
    && vibe-acp --version

# XERJ is pinned so revision-addressable image tags are reproducible: the
# data-dir format is tied to the binary version, and an older binary refuses to
# open a volume written by a newer one (format 4 needs rc.105 or later).
ARG XERJ_VERSION=v1.0.0-rc.105
RUN curl -fsSL https://xerj.org/get \
    | XERJ_INSTALL_DIR=/usr/local/bin XERJ_VERSION="${XERJ_VERSION}" sh \
    && xerj --version

ARG PASEO_ECOLOGITS_VERSION=v0.1.1
ARG PASEO_ECOLOGITS_REPO=vadmbertr/paseo-ecologits
RUN git clone --depth 1 --branch "${PASEO_ECOLOGITS_VERSION}" \
        "https://github.com/${PASEO_ECOLOGITS_REPO}.git" /opt/paseo-ecologits \
    && rm -rf /opt/paseo-ecologits/.git \
    && npm ci --prefix /opt/paseo-ecologits --omit=dev --ignore-scripts \
    && chmod 755 /opt/paseo-ecologits/bin/report.mjs /opt/paseo-ecologits/bin/backfill.mjs \
    && ln -s /opt/paseo-ecologits/bin/report.mjs /usr/local/bin/paseo-ecologits-report \
    && ln -s /opt/paseo-ecologits/bin/backfill.mjs /usr/local/bin/paseo-ecologits-backfill

COPY config/ /opt/paseo-box-config/
COPY router-plugin/ /opt/paseo-box/router-plugin/
COPY router/ /opt/paseo-box/router/
# Local build contexts can carry owner-only modes on source files.
RUN chmod -R a+rX /opt/paseo-box/router-plugin /opt/paseo-box/router \
    && chmod 755 /opt/paseo-box/router/paseo-role.mjs /opt/paseo-box/router/paseo-router.mjs \
    && ln -s /opt/paseo-box/router-plugin /opt/paseo-box-router \
    && ln -s /opt/paseo-box/router/paseo-role.mjs /usr/local/bin/paseo-role \
    && ln -s /opt/paseo-box/router/paseo-router.mjs /usr/local/bin/paseo-router
COPY --chmod=755 config/pc-xerj /usr/local/bin/pc-xerj
COPY config/opencode-xerj.json /etc/opencode/opencode.json
# Resolve one release for the binary and its checksums. The optional GitHub
# token is a build secret.
ARG TARGETARCH
ARG PASEO_TUI_VERSION=latest
ARG PASEO_TUI_REPO=vadmbertr/paseo-tui
RUN --mount=type=secret,id=gh_token \
    set -eu; \
    token="$(cat /run/secrets/gh_token 2>/dev/null || true)"; \
    case "${TARGETARCH}" in \
        amd64) arch=x64 ;; \
        arm64) arch=arm64 ;; \
        *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    case "$PASEO_TUI_VERSION" in \
        latest) release_path=latest ;; \
        *) release_path="tags/$PASEO_TUI_VERSION" ;; \
    esac; \
    set --; \
    asset_field=browser_download_url; \
    if [ -n "$token" ]; then \
        set -- -H "Authorization: Bearer $token"; \
        asset_field=url; \
    fi; \
    release_json="$(curl -fsSL "$@" -H 'Accept: application/vnd.github+json' \
        "https://api.github.com/repos/${PASEO_TUI_REPO}/releases/$release_path")"; \
    release_tag="$(printf '%s\n' "$release_json" | jq -er '.tag_name')"; \
    tarball="paseo-tui-linux-${arch}.tar.gz"; \
    mkdir -p /tmp/paseo-tui; \
    cd /tmp/paseo-tui; \
    for asset in "$tarball" checksums.txt; do \
        url="$(printf '%s\n' "$release_json" | jq -er --arg name "$asset" --arg field "$asset_field" \
            '.assets[] | select(.name == $name) | .[$field]')"; \
        curl -fsSL "$@" -H 'Accept: application/octet-stream' -o "$asset" "$url"; \
    done; \
    grep "  ${tarball}$" checksums.txt | sha256sum -c -; \
    tar -xzf "$tarball"; \
    install -m 0755 paseo-tui /usr/local/bin/paseo-tui; \
    docs=/usr/local/share/doc/paseo-tui; \
    mkdir -p "$docs"; \
    printf 'installed from github.com/%s@%s\n' "$PASEO_TUI_REPO" "$release_tag" > "$docs/BUILD"; \
    test "$(paseo-tui --version)" = "paseo-tui ${release_tag#v}"; \
    cd /; \
    rm -rf /tmp/paseo-tui

COPY --chmod=755 paseo-box-tui /usr/local/bin/paseo-box-tui
COPY paseo-box-entry /usr/local/bin/paseo-box-entry
RUN chmod +x /usr/local/bin/paseo-box-entry

ENV LANG=C.UTF-8
# Harness terminals resolve their shell from $SHELL only.
ENV SHELL=/bin/zsh

WORKDIR /workspace

# Stock entrypoint is /usr/bin/tini -- /usr/local/bin/paseo-docker-entrypoint;
# our wrapper starts XERJ first, then execs the stock one.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/paseo-box-entry"]
