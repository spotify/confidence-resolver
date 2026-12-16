# Root Makefile
# Local development commands - delegates to the providers' Makefiles.

# Providers rewritten on state-to-wasm modules. The others are API reference and don't build.
PROVIDERS := go java python js
# Every directory make walks: the providers and the Cloudflare resolver.
COMPONENTS := $(PROVIDERS:%=openfeature-provider/%) confidence-cloudflare-resolver

.PHONY: build test test-module-profiles test-e2e lint clean all

test: test-module-profiles

test-module-profiles:
	python3 test_module_profiles.py

# Each provider's Makefile has these targets (see CLAUDE.md).
build test test-e2e lint clean:
	@for c in $(COMPONENTS); do $(MAKE) -C $$c $@ || exit 1; done

# Everything that needs no credentials, like CI's default Docker target.
all: lint test build
	@echo "✅ All checks passed!"

.DEFAULT_GOAL := all
