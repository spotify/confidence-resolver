# confidence-cloudflare-resolver Makefile
# The Worker (worker/) and its deployer (deploy/), a yarn 4 project. The Rust worker in src/ is
# reference only until it is removed.

.PHONY: build test lint clean

build:
	yarn deployer:build

test:
	yarn test

lint:
	yarn typecheck
	yarn format:check

clean:
	rm -rf build
