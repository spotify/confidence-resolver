# TypeScript OpenFeature provider. Targets follow the provider Makefile contract (see the root CLAUDE.md).

INSTALL_STAMP := .install.stamp
BUILD_STAMP := .build.stamp
GEN_STAMP := src/proto/.stamp
PROTO_SRC := $(shell find ../proto -name '*.proto')
SRC := $(shell find src -name '*.ts' -o -name '*.tsx' -o -name '*.wasm' | grep -v '^src/proto/')
CONFIG := package.json yarn.lock tsconfig.json tsdown.config.ts vitest.config.ts

.PHONY: install build test test-e2e lint clean

# Install dependencies only when the manifests change.
$(INSTALL_STAMP): package.json yarn.lock
	yarn install --immutable
	@touch $@

# Generate the TypeScript protos (git-ignored) from ../proto.
$(GEN_STAMP): $(PROTO_SRC) $(INSTALL_STAMP)
	yarn proto:gen
	@touch $@

install: $(INSTALL_STAMP) $(GEN_STAMP)

$(BUILD_STAMP): $(INSTALL_STAMP) $(GEN_STAMP) $(SRC) $(CONFIG)
	yarn build
	@touch $@

build: $(BUILD_STAMP)

# Unit tests (no credentials needed).
test: $(INSTALL_STAMP) $(GEN_STAMP)
	yarn test --run --exclude='**/*.e2e.test.ts'

# End-to-end tests against the module CDN, ingestion and the hosted materialization store.
test-e2e: $(INSTALL_STAMP) $(GEN_STAMP)
	@test -n "$$CONFIDENCE_CLIENT_SECRET" -a -n "$$CONFIDENCE_CLIENT_ENCRYPTION_KEY" || \
		(echo "CONFIDENCE_CLIENT_SECRET and CONFIDENCE_CLIENT_ENCRYPTION_KEY must be set" && exit 1)
	yarn test --run e2e.test

lint: $(INSTALL_STAMP) $(GEN_STAMP)
	yarn format:check
	yarn typecheck

clean:
	rm -rf dist src/proto $(INSTALL_STAMP) $(BUILD_STAMP)

.DEFAULT_GOAL := build
