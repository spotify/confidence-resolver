# Rust resolver: confidence-resolver-core and the confidence-resolver binary. Targets follow the
# component Makefile contract (see the root CLAUDE.md).

.PHONY: build test test-e2e lint clean

# The release binary: target/release/confidence-resolver.
build:
	cargo build --release --locked -p confidence-resolver

# Unit and integration tests (no credentials needed). The e2e tests are named e2e_*.
test:
	cargo test --locked -- --skip e2e_

# End-to-end tests of `serve` against the module CDN and ingestion.
test-e2e:
	@test -n "$$CONFIDENCE_CLIENT_SECRET" -a -n "$$CONFIDENCE_CLIENT_ENCRYPTION_KEY" || \
		(echo "CONFIDENCE_CLIENT_SECRET and CONFIDENCE_CLIENT_ENCRYPTION_KEY must be set" && exit 1)
	cargo test --locked -p confidence-resolver --test e2e -- e2e_

lint:
	cargo fmt --check
	cargo clippy --locked --all-targets -- -D warnings

clean:
	cargo clean

.DEFAULT_GOAL := build
