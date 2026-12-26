# Every stage uses the same Debian 13 slim Node 26 image, pinned by digest. Dependabot moves the tag and the digest.
# There is no `# syntax=` line: BuildKit's built-in frontend builds this file, so no unpinned frontend image is pulled.
FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS deps
WORKDIR /opt/vespiary
COPY package.json package-lock.json ./
# No dependency needs its install script: Baileys' only checks the Node version, protobufjs' only prints a notice.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
  && npm cache clean --force

# Agent CLIs are optional. Pass an exact version to bake one in, for example
# --build-arg CLAUDE_CODE_VERSION=2.1.346. Left empty, the image has none and `vespiary install agents`
# or a derived image adds them.
# A baked-in Claude Code must not try to update itself in the read-only /opt/agents: the image is rebuilt to move it.
# Vespiary hands agents a filtered environment, so the switch goes in Claude Code's managed settings, which every
# session reads.
FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS agents
ARG CLAUDE_CODE_VERSION=""
ARG CODEX_VERSION=""
ARG OPENCODE_VERSION=""
ARG GROK_VERSION=""
ARG COPILOT_VERSION=""
ARG ACCEPT_AGENT_TERMS="false"
RUN set -eu; \
  mkdir -p /opt/agents/bin /etc/claude-code; \
  set --; \
  if [ -n "$CLAUDE_CODE_VERSION" ]; then \
    set -- "$@" "@anthropic-ai/claude-code@$CLAUDE_CODE_VERSION"; \
    printf '{"env":{"DISABLE_AUTOUPDATER":"1"}}\n' > /etc/claude-code/managed-settings.json; \
  fi; \
  if [ -n "$CODEX_VERSION" ]; then set -- "$@" "@openai/codex@$CODEX_VERSION"; fi; \
  if [ -n "$OPENCODE_VERSION" ]; then set -- "$@" "@opencode/cli@$OPENCODE_VERSION"; fi; \
  if [ -n "$GROK_VERSION" ]; then set -- "$@" "@xai-official/grok@$GROK_VERSION"; fi; \
  if [ -n "$COPILOT_VERSION" ]; then set -- "$@" "@github/copilot@$COPILOT_VERSION"; fi; \
  if [ "$#" -gt 0 ]; then \
    [ "$ACCEPT_AGENT_TERMS" = true ] || { echo "Review agent terms before setting ACCEPT_AGENT_TERMS=true" >&2; exit 1; }; \
    npm install --global --prefix /opt/agents --no-audit --no-fund "$@"; \
    npm cache clean --force; \
  fi

FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap ca-certificates curl git openssh-client tini tmux \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 10001 vespiary \
  && useradd --uid 10001 --gid 10001 --home-dir /var/lib/vespiary --no-create-home --shell /bin/bash vespiary \
  && install -d -o 10001 -g 10001 -m 0700 /var/lib/vespiary

WORKDIR /opt/vespiary
COPY --from=deps /opt/vespiary/node_modules ./node_modules
COPY --from=agents /opt/agents /opt/agents
COPY --from=agents /etc/claude-code /etc/claude-code
COPY package.json LICENSE THIRD_PARTY_NOTICES README.md CHANGELOG.md ./
COPY bin ./bin
COPY src ./src
COPY docs/review-prompt.md ./docs/review-prompt.md
COPY web ./web
COPY docs/markdown.md ./docs/markdown.md
COPY scripts/healthcheck.mjs ./scripts/healthcheck.mjs
RUN chmod 0755 bin/vespiary.mjs scripts/healthcheck.mjs \
  && ln -s /opt/vespiary/bin/vespiary.mjs /usr/local/bin/vespiary

# HOME is the data volume too, so agent CLI logins (`--cli-login` accounts) and agents added later with
# `vespiary install agents` (into ~/.local) survive a new container.
ENV NODE_ENV=production \
    VESPIARY_IMAGE_SUPERVISOR=1 \
  VESPIARY_HOME=/var/lib/vespiary \
  HOME=/var/lib/vespiary \
  VESPIARY_LISTEN_HOST=0.0.0.0 \
  VESPIARY_LISTEN_PORT=7700 \
  PATH=/opt/agents/bin:/var/lib/vespiary/.local/bin:$PATH

USER 10001:10001
VOLUME ["/var/lib/vespiary"]
EXPOSE 7700

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "/opt/vespiary/scripts/healthcheck.mjs"]

# tini is PID 1 so jobs, tmux and the agents they start get reaped when they exit.
ENTRYPOINT ["/usr/bin/tini", "--", "vespiary"]
CMD ["daemon"]
