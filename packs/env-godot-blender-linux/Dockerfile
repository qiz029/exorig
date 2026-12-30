# ExoRig L4 Environment Pack: Godot 4.8 + Blender 5.2.1 on Linux GPU (Modal / Cloud)
# Layering rule: L4 is the ONLY layer allowed to know about Godot, Blender, or example-game.
# Base image `exorig/worker-linux:latest` (L1/L3) stays strictly domain-agnostic.

ARG BASE_IMAGE=exorig/worker-linux:latest
FROM ${BASE_IMAGE}

ARG GODOT_VERSION=4.8-stable
ARG GODOT_TEMPLATE_DIR=4.8.stable
ARG GODOT_URL=https://github.com/godotengine/godot/releases/download/4.8-stable/Godot_v4.8-stable_linux.x86_64.zip
ARG GODOT_TEMPLATES_URL=https://github.com/godotengine/godot/releases/download/4.8-stable/Godot_v4.8-stable_export_templates.tpz

# download.blender.org currently blocks automated curl with HTTP 403; use verified official Blender mirrors.
ARG BLENDER_VERSION=5.2.1
ARG BLENDER_URL=https://mirrors.ocf.berkeley.edu/blender/release/Blender5.2/blender-5.2.1-linux-x64.tar.xz
ARG BLENDER_FALLBACK_URL_1=https://ftp.nluug.nl/pub/graphics/blender/release/Blender5.2/blender-5.2.1-linux-x64.tar.xz
ARG BLENDER_FALLBACK_URL_2=https://mirror.clarkson.edu/blender/release/Blender5.2/blender-5.2.1-linux-x64.tar.xz

# example-game/backend/go.mod targets go 1.26 (>= 1.24); override with --build-arg GO_VERSION=1.24.11 if desired.
ARG GO_VERSION=1.26.2
ARG GO_URL=https://go.dev/dl/go1.26.2.linux-amd64.tar.gz

USER root

# 1. Headless GPU / Virtual Display / Media / PostgreSQL / CGo build deps (for `go test -race`)
RUN set -eux; \
    apt-get update; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      xvfb \
      xauth \
      libvulkan1 \
      mesa-vulkan-drivers \
      vulkan-tools \
      libgl1 \
      libegl1 \
      libglu1-mesa \
      libxi6 \
      libxcursor1 \
      libxinerama1 \
      libxrandr2 \
      libxrender1 \
      libxfixes3 \
      libxxf86vm1 \
      libxkbcommon0 \
      libsm6 \
      libice6 \
      libasound2 \
      libfontconfig1 \
      libdbus-1-3 \
      ffmpeg \
      postgresql \
      gcc \
      libc6-dev \
      unzip \
      xz-utils; \
    rm -rf /var/lib/apt/lists/*; \
    pg_bin="$(echo /usr/lib/postgresql/*/bin | awk '{print $1}')"; \
    test -x "${pg_bin}/initdb" && test -x "${pg_bin}/pg_ctl"; \
    ln -sfn "${pg_bin}" /opt/postgresql-bin

# 2. Go toolchain (for example-game/scripts/test_backend.sh: gofmt, go vet, go test -race)
RUN set -eux; \
    curl -fsSL "${GO_URL}" -o /tmp/go.tar.gz; \
    rm -rf /usr/local/go; \
    tar -C /usr/local -xzf /tmp/go.tar.gz; \
    rm -f /tmp/go.tar.gz; \
    /usr/local/go/bin/go version

# 3. Python test packages (numpy + pillow) in a dedicated venv on PATH
RUN set -eux; \
    python3 -m venv /opt/studio-venv; \
    /opt/studio-venv/bin/pip install --no-cache-dir --upgrade pip; \
    /opt/studio-venv/bin/pip install --no-cache-dir "numpy>=2.0.0" "pillow>=10.0.0"; \
    /opt/studio-venv/bin/python -c "import numpy, PIL; print('python-deps-ok', numpy.__version__, PIL.__version__)"

# 4. Godot 4.8-stable Linux x86_64 binary + official export templates
RUN set -eux; \
    mkdir -p /tmp/godot-dl "/opt/godot/export_templates/${GODOT_TEMPLATE_DIR}" /root/.local/share/godot/export_templates; \
    curl -fsSL "${GODOT_URL}" -o /tmp/godot-dl/godot.zip; \
    unzip -q /tmp/godot-dl/godot.zip -d /tmp/godot-dl/bin; \
    godot_bin="$(find /tmp/godot-dl/bin -maxdepth 2 -type f -name 'Godot_*linux.x86_64' | head -n 1)"; \
    test -n "${godot_bin}"; \
    install -m 0755 "${godot_bin}" /usr/local/bin/godot; \
    curl -fsSL "${GODOT_TEMPLATES_URL}" -o /tmp/godot-dl/templates.tpz; \
    unzip -q /tmp/godot-dl/templates.tpz -d /tmp/godot-dl/tpl; \
    if [ -d /tmp/godot-dl/tpl/templates ]; then \
      cp -a /tmp/godot-dl/tpl/templates/. "/opt/godot/export_templates/${GODOT_TEMPLATE_DIR}/"; \
    else \
      cp -a /tmp/godot-dl/tpl/. "/opt/godot/export_templates/${GODOT_TEMPLATE_DIR}/"; \
    fi; \
    ln -sfn "/opt/godot/export_templates/${GODOT_TEMPLATE_DIR}" "/root/.local/share/godot/export_templates/${GODOT_TEMPLATE_DIR}"; \
    rm -rf /tmp/godot-dl; \
    /usr/local/bin/godot --headless --version

# 5. Blender 5.2.1 Linux x64 (with automatic official mirror fallback)
RUN set -eux; \
    mkdir -p /tmp/blender-dl /opt/blender; \
    ( curl -fsSL "${BLENDER_URL}" -o /tmp/blender-dl/blender.tar.xz \
      || curl -fsSL "${BLENDER_FALLBACK_URL_1}" -o /tmp/blender-dl/blender.tar.xz \
      || curl -fsSL "${BLENDER_FALLBACK_URL_2}" -o /tmp/blender-dl/blender.tar.xz ); \
    tar -xJf /tmp/blender-dl/blender.tar.xz --strip-components=1 -C /opt/blender; \
    ln -sfn /opt/blender/blender /usr/local/bin/blender; \
    rm -rf /tmp/blender-dl; \
    /usr/local/bin/blender --version

# 6. Virtual-display helper for running graphical Godot tests on headless Linux GPU containers
RUN set -eux; \
    printf '%s\n' \
      '#!/usr/bin/env bash' \
      'set -euo pipefail' \
      'exec xvfb-run -a -s "-screen 0 1280x720x24" "$@"' \
      > /usr/local/bin/studio-xvfb; \
    chmod 0755 /usr/local/bin/studio-xvfb

# 7. Make Go, PostgreSQL (initdb/pg_ctl), and Python (numpy/pillow) work under login shells (`sh -lc`)
#    where Debian /etc/profile resets PATH to /usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin.
RUN set -eux; \
    ln -sfn /usr/local/go/bin/go /usr/local/bin/go; \
    ln -sfn /usr/local/go/bin/gofmt /usr/local/bin/gofmt; \
    for bin in /opt/postgresql-bin/*; do \
      ln -sfn "${bin}" "/usr/local/bin/$(basename "${bin}")"; \
    done; \
    printf '%s\n' '#!/bin/sh' 'exec /opt/studio-venv/bin/python3 "$@"' > /usr/local/bin/python3; \
    printf '%s\n' '#!/bin/sh' 'exec /opt/studio-venv/bin/python "$@"' > /usr/local/bin/python; \
    printf '%s\n' '#!/bin/sh' 'exec /opt/studio-venv/bin/pip3 "$@"' > /usr/local/bin/pip3; \
    printf '%s\n' '#!/bin/sh' 'exec /opt/studio-venv/bin/pip "$@"' > /usr/local/bin/pip; \
    chmod 0755 /usr/local/bin/python3 /usr/local/bin/python /usr/local/bin/pip3 /usr/local/bin/pip; \
    venv_site="$(/opt/studio-venv/bin/python3 -c 'import sysconfig; print(sysconfig.get_path("purelib"))')"; \
    mkdir -p /usr/lib/python3/dist-packages; \
    printf '%s\n' "${venv_site}" > /usr/lib/python3/dist-packages/exorig-studio-venv.pth; \
    printf '%s\n' \
      'export PATH="/opt/studio-venv/bin:/usr/local/go/bin:/opt/postgresql-bin:${PATH}"' \
      'export GODOT_BIN="/usr/local/bin/godot"' \
      'export BLENDER_BIN="/usr/local/bin/blender"' \
      > /etc/profile.d/exorig-pack-path.sh; \
    chmod 0644 /etc/profile.d/exorig-pack-path.sh; \
    sh -lc 'go version && initdb --version && pg_ctl --version && test -n "${GODOT_BIN}" && test -n "${BLENDER_BIN}" && python3 -c "import numpy, PIL; print(\"LOGIN_SHELL_OK\", numpy.__version__, PIL.__version__)"'

# 8. Configure non-root runtime user `exorig` (UID 1000, inherited from exorig/worker-linux:latest)
#    with Godot export templates symlinked under /home/exorig and writable /workspace & /scratch.
RUN set -eux; \
    if ! id -u exorig >/dev/null 2>&1; then \
      groupadd -g 1000 exorig; \
      useradd -u 1000 -g 1000 -m -s /bin/bash exorig; \
    fi; \
    mkdir -p /home/exorig/.local/share/godot/export_templates /workspace /scratch; \
    ln -sfn "/opt/godot/export_templates/${GODOT_TEMPLATE_DIR}" "/home/exorig/.local/share/godot/export_templates/${GODOT_TEMPLATE_DIR}"; \
    chown -R exorig:exorig /home/exorig /workspace /scratch

ENV PATH="/opt/studio-venv/bin:/usr/local/go/bin:/opt/postgresql-bin:${PATH}" \
    HOME="/home/exorig" \
    GODOT_BIN="/usr/local/bin/godot" \
    BLENDER_BIN="/usr/local/bin/blender" \
    GODOT_EXPORT_TEMPLATES_DIR="/opt/godot/export_templates/4.8.stable" \
    EXORIG_PACK_ID="env-godot-blender-linux"

USER exorig
WORKDIR /workspace

# 9. In-build non-root login-shell smoke verification as `exorig` (UID 1000)
RUN set -eux; \
    test "$(id -u)" = "1000"; \
    sh -lc 'test "$(id -u)" = "1000" && initdb --version && pg_ctl --version && go version && godot --version && blender --version && test -L "${HOME}/.local/share/godot/export_templates/4.8.stable" && python3 -c "import numpy, PIL; print(\"PY_OK\", numpy.__version__, PIL.__version__)"'

LABEL org.opencontainers.image.title="ExoRig L4 env-godot-blender-linux" \
      org.opencontainers.image.description="Godot 4.8-stable + Blender 5.2.1 + Go + PostgreSQL + Python(numpy/pillow) + Xvfb/Vulkan Linux GPU pack for example-game" \
      dev.exorig.layer="L4" \
      dev.exorig.pack_id="env-godot-blender-linux" \
      dev.exorig.godot="4.8.stable" \
      dev.exorig.blender="5.2.1"
