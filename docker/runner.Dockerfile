# Template: the Taskcell CONTROLLER image. It runs `taskcell watch` and starts sibling sandbox
# containers via the host docker socket (docker-out-of-docker). This is NOT the sandbox image
# (that is docker/Dockerfile -> taskcell-sandbox). Validate on your host/arch before relying on it.
# Pinned by digest for a reproducible, tamper-evident base (the tag is kept for readability).
# Bump: `docker buildx imagetools inspect node:24-bookworm-slim` and copy the index Digest.
FROM node:24-bookworm-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9

# docker CLI (control sibling sandboxes), git, gh (GitHub source + PRs), glab (GitLab source + MRs),
# xz (linear-cli install). glab: same pinned release and checksums as docker/hub.Dockerfile.
ARG GH_VERSION=2.106.0
ARG GH_SHA256_AMD64=d76d387b8fe7619b9b7bfdf40883fa2b38f6e80cf773a3f4b1fcd5e8070ab346
ARG GH_SHA256_ARM64=8951c515bd53f48b5b98803441d88673651beac96cebbc07a04c3311867148e5
ARG GLAB_VERSION=1.50.0
ARG GLAB_SHA256_AMD64=15bd7b19ea416091dae4adc6578ef39df88020044136c0de23fc2315d3b0e9ee
ARG GLAB_SHA256_ARM64=0caa82900bb0719a6dfe8f40a4060a02b68ed88ba689e7b0a4c811f91ed16f5a
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl gnupg xz-utils docker.io \
 && arch="$(dpkg --print-architecture)" \
 && case "$arch" in amd64) gh_sha="$GH_SHA256_AMD64"; glab_sha="$GLAB_SHA256_AMD64" ;; arm64) gh_sha="$GH_SHA256_ARM64"; glab_sha="$GLAB_SHA256_ARM64" ;; *) echo "unsupported architecture: $arch" >&2; exit 1 ;; esac \
 && curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${arch}.deb" -o /tmp/gh.deb \
 && echo "$gh_sha  /tmp/gh.deb" | sha256sum -c - \
 && curl -fsSL "https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/glab_${GLAB_VERSION}_linux_${arch}.deb" -o /tmp/glab.deb \
 && echo "$glab_sha  /tmp/glab.deb" | sha256sum -c - \
 && dpkg -i /tmp/gh.deb && dpkg -i /tmp/glab.deb \
 && rm /tmp/gh.deb /tmp/glab.deb \
 && rm -rf /var/lib/apt/lists/*

# The same committed manifests + lockfiles as docker/Dockerfile (hash-checked by `npm ci`), so the pins
# cannot drift (dockerfile-pins.test.ts). pnpm stays on 10.x: pnpm 12 rejects the root pnpm-lock.yaml
# under --frozen-lockfile ("overrides" mismatch).
COPY docker/cli/pnpm /opt/cli/pnpm
COPY docker/cli/linear /opt/cli/linear
RUN npm ci --prefix /opt/cli/pnpm && npm ci --prefix /opt/cli/linear \
 && ln -s /opt/cli/pnpm/node_modules/.bin/* /opt/cli/linear/node_modules/.bin/* /usr/local/bin/

WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build

# Assemble the skills the factory injects into every sandbox: linear-cli (read Linear) + this repo's
# code-review and simplify skills (so the review/simplify stages are skill-driven out of the box).
# The skill is pinned to a commit (tag v3.1.0, matching docker/cli/linear/package.json), not HEAD.
# Bump: `git ls-remote https://github.com/schpet/linear-cli refs/tags/vX.Y.Z` and copy the sha.
ARG LINEAR_CLI_SKILL_SHA=02571d34be662e5487204841fb80bf23ed79b4f0
RUN git init -q /opt/linear-cli \
 && git -C /opt/linear-cli fetch -q --depth 1 https://github.com/schpet/linear-cli "${LINEAR_CLI_SKILL_SHA}" \
 && git -C /opt/linear-cli checkout -q FETCH_HEAD \
 && mkdir -p /opt/skills \
 && cp -r /opt/linear-cli/skills/. /opt/skills/ \
 && cp -r /app/skills/. /opt/skills/
ENV SKILLS_DIR=/opt/skills

ENTRYPOINT ["node", "dist/cli/index.js"]
