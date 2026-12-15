# syntax=docker/dockerfile:1

# The CI pipeline. Two stages collect everything that must pass:
#
# - `all` (the default target): build, unit tests and lint. It needs no secrets, so it passes for
#   pull requests from forks.
# - `e2e`: the end-to-end tests against the Confidence backend, which need secrets. CI runs it
#   where the secrets are available.
#
# Each provider adds stages named <component>.<action>, e.g. openfeature-provider-go.test, where
# action is one of build, test, test_e2e, lint, artifact or publish, and wires the ones CI runs
# into `all` (or `e2e`, for test_e2e) by copying a file from each:
#
#   COPY --from=openfeature-provider-go.test /app/go.mod /markers/test-openfeature-go
#
# Shared inputs live in openfeature-provider/proto (state-to-wasm protos) and are copied in by the
# stages that need them.
#
# Secrets are mounted, never written to a layer:
#
#   RUN --mount=type=secret,id=confidence_client_secret \
#       CONFIDENCE_CLIENT_SECRET=$(cat /run/secrets/confidence_client_secret) make test-e2e
#
# CI provides confidence_client_secret and confidence_client_encryption_key to `e2e` only.

# ==============================================================================
# OpenFeature Provider (Go)
# ==============================================================================
FROM golang:1.25-alpine AS openfeature-provider-go.base

RUN apk add --no-cache make

# The repository layout: the tests read openfeature-provider/testdata by relative path.
WORKDIR /src/openfeature-provider/go

COPY openfeature-provider/go/go.mod openfeature-provider/go/go.sum ./
RUN go mod download

COPY openfeature-provider/testdata/ /src/openfeature-provider/testdata/
COPY openfeature-provider/go/Makefile ./
COPY openfeature-provider/go/confidence/ ./confidence/

FROM openfeature-provider-go.base AS openfeature-provider-go.build
RUN make build

FROM openfeature-provider-go.build AS openfeature-provider-go.test
RUN make test

FROM openfeature-provider-go.build AS openfeature-provider-go.lint
RUN make lint

FROM openfeature-provider-go.build AS openfeature-provider-go.test_e2e
RUN --mount=type=secret,id=confidence_client_secret \
    --mount=type=secret,id=confidence_client_encryption_key \
    CONFIDENCE_CLIENT_SECRET=$(cat /run/secrets/confidence_client_secret) \
    CONFIDENCE_CLIENT_ENCRYPTION_KEY=$(cat /run/secrets/confidence_client_encryption_key) \
    make test-e2e

# ==============================================================================
# OpenFeature Provider (Java)
# ==============================================================================
FROM maven:3.9-eclipse-temurin-17 AS openfeature-provider-java.base

RUN apt-get update \
    && apt-get install -y --no-install-recommends make \
    && rm -rf /var/lib/apt/lists/*

# The repository layout: the pom reads ../proto, and the tests read ../testdata.
WORKDIR /src/openfeature-provider/java

COPY openfeature-provider/java/pom.xml ./
RUN --mount=type=cache,target=/root/.m2 mvn -q dependency:go-offline

COPY openfeature-provider/proto/ /src/openfeature-provider/proto/
COPY openfeature-provider/testdata/ /src/openfeature-provider/testdata/
COPY openfeature-provider/java/ ./

FROM openfeature-provider-java.base AS openfeature-provider-java.build
RUN make build

FROM openfeature-provider-java.base AS openfeature-provider-java.test
RUN make test

FROM openfeature-provider-java.base AS openfeature-provider-java.lint
RUN make lint

FROM openfeature-provider-java.base AS openfeature-provider-java.test_e2e
RUN --mount=type=secret,id=confidence_client_secret \
    --mount=type=secret,id=confidence_client_encryption_key \
    CONFIDENCE_CLIENT_SECRET=$(cat /run/secrets/confidence_client_secret) \
    CONFIDENCE_CLIENT_ENCRYPTION_KEY=$(cat /run/secrets/confidence_client_encryption_key) \
    make test-e2e

# Deploys to Maven Central (signed). Built only by the release workflow, from the release tag,
# with the Maven settings and the GPG key and passphrase mounted as secrets.
FROM openfeature-provider-java.base AS openfeature-provider-java.publish
RUN --mount=type=secret,id=gpg_private_key \
    gpg --batch --import /run/secrets/gpg_private_key
RUN --mount=type=secret,id=maven_settings \
    --mount=type=secret,id=gpg_pass,env=MAVEN_GPG_PASSPHRASE \
    mvn -s /run/secrets/maven_settings --batch-mode -DskipTests deploy

# ==============================================================================
# OpenFeature Provider (Python)
# ==============================================================================
FROM python:3.11-slim AS openfeature-provider-python.base

RUN apt-get update \
    && apt-get install -y --no-install-recommends make \
    && rm -rf /var/lib/apt/lists/*

# The repository layout: the Makefile reads ../proto, and the tests read ../testdata.
WORKDIR /src/openfeature-provider/python

COPY openfeature-provider/proto/ /src/openfeature-provider/proto/
COPY openfeature-provider/testdata/ /src/openfeature-provider/testdata/
COPY openfeature-provider/python/pyproject.toml openfeature-provider/python/README.md openfeature-provider/python/Makefile ./
COPY openfeature-provider/python/src/ ./src/
COPY openfeature-provider/python/tests/ ./tests/

RUN make install
# Regenerate the committed protos, so CI runs against what ../proto produces.
RUN make proto

FROM openfeature-provider-python.base AS openfeature-provider-python.build
RUN make build

FROM openfeature-provider-python.base AS openfeature-provider-python.test
RUN make test

FROM openfeature-provider-python.base AS openfeature-provider-python.lint
RUN make lint

FROM openfeature-provider-python.base AS openfeature-provider-python.test_e2e
RUN --mount=type=secret,id=confidence_client_secret \
    --mount=type=secret,id=confidence_client_encryption_key \
    CONFIDENCE_CLIENT_SECRET=$(cat /run/secrets/confidence_client_secret) \
    CONFIDENCE_CLIENT_ENCRYPTION_KEY=$(cat /run/secrets/confidence_client_encryption_key) \
    make test-e2e

# The wheel and sdist, for the release workflow to publish.
FROM scratch AS openfeature-provider-python.artifact
COPY --from=openfeature-provider-python.build /src/openfeature-provider/python/dist/*.whl /
COPY --from=openfeature-provider-python.build /src/openfeature-provider/python/dist/*.tar.gz /

# ==============================================================================
# OpenFeature Provider (TypeScript)
# ==============================================================================
FROM node:22-bookworm-slim AS openfeature-provider-js.base

RUN apt-get update \
    && apt-get install -y --no-install-recommends make protobuf-compiler libprotobuf-dev \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable

# The repository layout: proto:gen reads ../proto, and the tests read ../testdata.
WORKDIR /src/openfeature-provider/js

COPY openfeature-provider/js/package.json openfeature-provider/js/yarn.lock openfeature-provider/js/.yarnrc.yml ./
RUN yarn install --immutable

COPY openfeature-provider/proto/ /src/openfeature-provider/proto/
COPY openfeature-provider/testdata/ /src/openfeature-provider/testdata/
COPY openfeature-provider/js/Makefile openfeature-provider/js/tsconfig.json openfeature-provider/js/tsdown.config.ts \
     openfeature-provider/js/vitest.config.ts openfeature-provider/js/prettier.config.cjs \
     openfeature-provider/js/.prettierignore openfeature-provider/js/README.md openfeature-provider/js/README-REACT.md \
     openfeature-provider/js/CHANGELOG.md openfeature-provider/js/LICENSE ./
COPY openfeature-provider/js/src/ ./src/
RUN make install

FROM openfeature-provider-js.base AS openfeature-provider-js.build
RUN make build
# Each public entry must be one self-contained bundle: an auto-split chunk (<name>-<hash>.js) would
# give a second copy of shared modules, such as the React context.
RUN split=$(find dist -type f -name '*.js' | grep -E -- '-[A-Za-z0-9]{8,}\.js$' || true); \
    if [ -n "$split" ]; then echo "Bundle splitting detected; check tsdown.config.ts:"; echo "$split"; exit 1; fi

FROM openfeature-provider-js.base AS openfeature-provider-js.test
RUN make test

FROM openfeature-provider-js.base AS openfeature-provider-js.lint
RUN make lint

FROM openfeature-provider-js.base AS openfeature-provider-js.test_e2e
RUN --mount=type=secret,id=confidence_client_secret \
    --mount=type=secret,id=confidence_client_encryption_key \
    CONFIDENCE_CLIENT_SECRET=$(cat /run/secrets/confidence_client_secret) \
    CONFIDENCE_CLIENT_ENCRYPTION_KEY=$(cat /run/secrets/confidence_client_encryption_key) \
    make test-e2e

# The npm tarball, for the release workflow to publish.
FROM openfeature-provider-js.build AS openfeature-provider-js.pack
RUN yarn pack --out package.tgz

FROM scratch AS openfeature-provider-js.artifact
COPY --from=openfeature-provider-js.pack /src/openfeature-provider/js/package.tgz /package.tgz

# ==============================================================================
# Cloudflare resolver (Worker and deployer)
# ==============================================================================
# Debian, not Alpine: wrangler's workerd is built for glibc.
FROM node:22-bookworm-slim AS confidence-cloudflare-resolver.base

RUN apt-get update && apt-get install -y --no-install-recommends make ca-certificates && rm -rf /var/lib/apt/lists/* \
    && corepack enable

# The repository layout: the tests read openfeature-provider/testdata by relative path.
WORKDIR /src/confidence-cloudflare-resolver

COPY confidence-cloudflare-resolver/package.json confidence-cloudflare-resolver/yarn.lock confidence-cloudflare-resolver/.yarnrc.yml ./
RUN yarn install --immutable

COPY openfeature-provider/testdata/ /src/openfeature-provider/testdata/
COPY confidence-cloudflare-resolver/Makefile confidence-cloudflare-resolver/tsconfig.json \
     confidence-cloudflare-resolver/vitest.config.ts confidence-cloudflare-resolver/vitest.e2e.config.ts \
     confidence-cloudflare-resolver/prettier.config.cjs confidence-cloudflare-resolver/.prettierignore ./
COPY confidence-cloudflare-resolver/worker/ ./worker/
COPY confidence-cloudflare-resolver/deploy/ ./deploy/
COPY confidence-cloudflare-resolver/e2e/ ./e2e/

FROM confidence-cloudflare-resolver.base AS confidence-cloudflare-resolver.build
RUN make build

FROM confidence-cloudflare-resolver.build AS confidence-cloudflare-resolver.test
RUN make test

FROM confidence-cloudflare-resolver.build AS confidence-cloudflare-resolver.lint
RUN make lint

# The customer-facing image: one deployer run per container. See deploy/ and the README.
# Production dependencies only (wrangler, which bundles worker/ at deploy time), as the node user:
# the deployer writes its output into build/.
FROM node:22-bookworm-slim AS confidence-cloudflare-resolver.deployer
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/* \
    && corepack enable
WORKDIR /src/confidence-cloudflare-resolver
RUN chown node:node /src/confidence-cloudflare-resolver
USER node
COPY --chown=node:node confidence-cloudflare-resolver/package.json confidence-cloudflare-resolver/yarn.lock confidence-cloudflare-resolver/.yarnrc.yml ./
RUN yarn workspaces focus --production && yarn cache clean --all
COPY --chown=node:node confidence-cloudflare-resolver/worker/ ./worker/
COPY --chown=node:node --from=confidence-cloudflare-resolver.build /src/confidence-cloudflare-resolver/build/deployer.mjs ./build/
ARG DEPLOYER_VERSION=dev
ENV DEPLOYER_VERSION=${DEPLOYER_VERSION}
CMD ["node", "build/deployer.mjs"]

# Checks that the deployer image can bundle the Worker: a wrangler dry run, on a fixture module.
FROM confidence-cloudflare-resolver.deployer AS confidence-cloudflare-resolver.deployer_check
COPY openfeature-provider/testdata/modules/basic-st.wasm ./build/module.wasm
RUN printf 'name = "check"\nmain = "../worker/index.ts"\ncompatibility_date = "2025-01-28"\n' > build/check.toml \
    && WRANGLER_SEND_METRICS=false yarn wrangler deploy --dry-run --outdir build/check -c build/check.toml

# Runs the deployer's offline build and the resulting Worker under wrangler dev (with the dev
# dependencies the tests need; deployer_check covers the production image). The built module embeds
# the client secret: wrangler's state and temp files live on tmpfs, and the build's output is
# removed in the same step, so none of it reaches a layer.
FROM confidence-cloudflare-resolver.build AS confidence-cloudflare-resolver.test_e2e
RUN --mount=type=secret,id=confidence_client_secret \
    --mount=type=secret,id=confidence_client_encryption_key \
    --mount=type=tmpfs,target=/tmp \
    --mount=type=tmpfs,target=/root/.config/.wrangler \
    --mount=type=tmpfs,target=/src/confidence-cloudflare-resolver/build/.wrangler \
    CONFIDENCE_CLIENT_SECRET=$(cat /run/secrets/confidence_client_secret) \
    CONFIDENCE_CLIENT_ENCRYPTION_KEY=$(cat /run/secrets/confidence_client_encryption_key) \
    make test-e2e; status=$?; rm -f build/module.wasm build/deploy.wrangler.toml; exit $status

# ==============================================================================
# E2E - end-to-end tests against the Confidence backend (needs secrets)
# ==============================================================================
FROM scratch AS e2e
COPY --from=openfeature-provider-go.test_e2e /src/openfeature-provider/go/go.mod /markers/test-e2e-openfeature-go
COPY --from=openfeature-provider-java.test_e2e /src/openfeature-provider/java/pom.xml /markers/test-e2e-openfeature-java
COPY --from=openfeature-provider-python.test_e2e /src/openfeature-provider/python/pyproject.toml /markers/test-e2e-openfeature-python
COPY --from=openfeature-provider-js.test_e2e /src/openfeature-provider/js/package.json /markers/test-e2e-openfeature-js
COPY --from=confidence-cloudflare-resolver.test_e2e /src/confidence-cloudflare-resolver/package.json /markers/test-e2e-cloudflare-resolver

# ==============================================================================
# Check the CLI manifest against all providers
# ==============================================================================
FROM python:3.11-slim AS module-profiles.test
WORKDIR /src
RUN --mount=type=bind,target=/src python3 test_module_profiles.py && touch /passed

# ==============================================================================
# All - Build and validate everything (default target)
# ==============================================================================
FROM scratch AS all
COPY --from=module-profiles.test /passed /markers/test-module-profiles
COPY --from=openfeature-provider-go.test /src/openfeature-provider/go/go.mod /markers/test-openfeature-go
COPY --from=openfeature-provider-go.lint /src/openfeature-provider/go/go.mod /markers/lint-openfeature-go
COPY --from=openfeature-provider-java.build /src/openfeature-provider/java/pom.xml /markers/build-openfeature-java
COPY --from=openfeature-provider-java.test /src/openfeature-provider/java/pom.xml /markers/test-openfeature-java
COPY --from=openfeature-provider-java.lint /src/openfeature-provider/java/pom.xml /markers/lint-openfeature-java
COPY --from=openfeature-provider-python.build /src/openfeature-provider/python/pyproject.toml /markers/build-openfeature-python
COPY --from=openfeature-provider-python.test /src/openfeature-provider/python/pyproject.toml /markers/test-openfeature-python
COPY --from=openfeature-provider-python.lint /src/openfeature-provider/python/pyproject.toml /markers/lint-openfeature-python
COPY --from=openfeature-provider-js.build /src/openfeature-provider/js/package.json /markers/build-openfeature-js
COPY --from=openfeature-provider-js.test /src/openfeature-provider/js/package.json /markers/test-openfeature-js
COPY --from=openfeature-provider-js.lint /src/openfeature-provider/js/package.json /markers/lint-openfeature-js
COPY --from=confidence-cloudflare-resolver.test /src/confidence-cloudflare-resolver/package.json /markers/test-cloudflare-resolver
COPY --from=confidence-cloudflare-resolver.lint /src/confidence-cloudflare-resolver/package.json /markers/lint-cloudflare-resolver
COPY --from=confidence-cloudflare-resolver.deployer_check /src/confidence-cloudflare-resolver/package.json /markers/deployer-check-cloudflare-resolver
