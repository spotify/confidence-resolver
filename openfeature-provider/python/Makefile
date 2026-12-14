# Python OpenFeature provider. Targets follow the provider Makefile contract (see the root CLAUDE.md).

INSTALL_STAMP := .install.stamp
BUILD_STAMP := .build.stamp
VENV := .venv
PYTHON := $(VENV)/bin/python
PIP := $(VENV)/bin/pip
SRC := $(shell find src -name '*.py' -o -name '*.wasm' 2>/dev/null)

.PHONY: install build test test-e2e lint format proto clean venv

$(VENV)/bin/activate:
	python3 -m venv $(VENV)
	$(PIP) install --upgrade pip

venv: $(VENV)/bin/activate

# Reinstall only when pyproject.toml changes.
$(INSTALL_STAMP): $(VENV)/bin/activate pyproject.toml
	$(PIP) install -e ".[dev]"
	@touch $@

install: $(INSTALL_STAMP)

$(BUILD_STAMP): pyproject.toml $(INSTALL_STAMP) $(SRC)
	$(PIP) install build
	$(PYTHON) -m build
	@touch $@

build: $(BUILD_STAMP)

# Unit tests (no credentials needed).
test: $(INSTALL_STAMP)
	$(PYTHON) -m pytest tests/ -v --ignore-glob='*e2e_test.py'

# End-to-end tests against the module CDN and ingestion.
test-e2e: $(INSTALL_STAMP)
	@test -n "$$CONFIDENCE_CLIENT_SECRET" -a -n "$$CONFIDENCE_CLIENT_ENCRYPTION_KEY" || \
		(echo "CONFIDENCE_CLIENT_SECRET and CONFIDENCE_CLIENT_ENCRYPTION_KEY must be set" && exit 1)
	$(PYTHON) -m pytest tests/*e2e_test.py -v

lint: $(INSTALL_STAMP)
	$(PYTHON) -m ruff check src/ tests/
	$(PYTHON) -m ruff format --check src/ tests/
	$(PYTHON) -m mypy src/

format: $(INSTALL_STAMP)
	$(PYTHON) -m ruff check --fix src/ tests/
	$(PYTHON) -m ruff format src/ tests/

# Regenerate src/confidence/proto from ../proto. protoc emits absolute imports
# (from confidence.flags...), so the sed pass rewrites them to the
# confidence.proto package prefix.
PROTO_FILES := \
	confidence/flags/wasm/v1/api.proto \
	confidence/flags/wasm/v1/client_module.proto \
	confidence/flags/wasm/v1/telemetry.proto \
	confidence/flags/resolver/v1/api.proto \
	confidence/flags/resolver/v1/types.proto \
	confidence/flags/resolver/v1/internal_api.proto \
	confidence/flags/resolver/v1/events/events.proto \
	confidence/flags/types/v1/types.proto \
	confidence/flags/types/v1/target.proto \
	confidence/flags/admin/v1/types.proto

proto: $(INSTALL_STAMP)
	rm -rf src/confidence/proto && mkdir -p src/confidence/proto
	cd ../proto && $(abspath $(PYTHON)) -m grpc_tools.protoc -I. \
		--python_out=$(CURDIR)/src/confidence/proto $(PROTO_FILES)
	find src/confidence/proto -type d -exec touch {}/__init__.py \;
	find src/confidence/proto -name '*_pb2.py' -exec sed -i.bak -E \
		's/^from confidence\.flags/from confidence.proto.confidence.flags/' {} +
	find src/confidence/proto -name '*.bak' -delete

clean:
	rm -rf build/ dist/ *.egg-info .pytest_cache .mypy_cache
	rm -f $(INSTALL_STAMP) $(BUILD_STAMP)
	find . -type d -name __pycache__ -exec rm -rf {} +

.DEFAULT_GOAL := build
