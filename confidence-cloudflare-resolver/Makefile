# confidence-cloudflare-resolver Makefile
# The Worker (worker/) and its deployer (deploy/), a yarn 4 project. The Rust worker in src/ is
# reference only until it is removed.

.PHONY: build test test-e2e lint clean

build:
	yarn deployer:build

test:
	yarn test

# The Worker as the deployer image builds it, under wrangler dev, against the module CDN and
# ingestion.
test-e2e: build
	@test -n "$$CONFIDENCE_CLIENT_SECRET" -a -n "$$CONFIDENCE_CLIENT_ENCRYPTION_KEY" || \
		(echo "CONFIDENCE_CLIENT_SECRET and CONFIDENCE_CLIENT_ENCRYPTION_KEY must be set" && exit 1)
	yarn test:e2e

lint:
	yarn typecheck
	yarn format:check

clean:
	rm -rf build
