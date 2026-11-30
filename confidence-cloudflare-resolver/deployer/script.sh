#!/bin/bash
set -euo pipefail
# set e,u,o pipefail so that the script will fail if any command fails
# -e: exit immediately if a command fails
# -u: treat unset variables as an error and exit immediately
# -o pipefail: the return value of a pipeline is the status of the last command to exit with a non-zero status, or zero if no command exited with a non-zero status

CLOUDFLARE_API_TOKEN=${CLOUDFLARE_API_TOKEN:=}
CLOUDFLARE_ACCOUNT_ID=${CLOUDFLARE_ACCOUNT_ID:=}
RESOLVE_TOKEN_ENCRYPTION_KEY=${RESOLVE_TOKEN_ENCRYPTION_KEY:=}
STATE_ENCRYPTION_KEY=${STATE_ENCRYPTION_KEY:=}
CONFIDENCE_RESOLVER_ALLOWED_ORIGIN=${CONFIDENCE_RESOLVER_ALLOWED_ORIGIN:=}
CONFIDENCE_RESOLVER_STATE_URL=${CONFIDENCE_RESOLVER_STATE_URL:=}
CONFIDENCE_CLIENT_SECRET=${CONFIDENCE_CLIENT_SECRET:=}
NO_DEPLOY=${NO_DEPLOY:=}
FORCE_DEPLOY=${FORCE_DEPLOY:=}
# Only an operator-supplied FORCE_DEPLOY may override the memory gate. A version
# change below also forces a state refresh, but must not bypass memory checks.
MEMORY_PREFLIGHT_FORCE_DEPLOY=$FORCE_DEPLOY
WORKER_NAME_PREFIX=${WORKER_NAME_PREFIX:=}
WRANGLER_CONFIG_APPEND_FILE=${WRANGLER_CONFIG_APPEND_FILE:=}
WRANGLER_DEPLOY_ARGS=${WRANGLER_DEPLOY_ARGS:=}
WRANGLER_DEPLOY_ARGS_FILE=${WRANGLER_DEPLOY_ARGS_FILE:=}
WRANGLER_DEPLOY_TAG=${WRANGLER_DEPLOY_TAG:=}
WRANGLER_DEPLOY_MESSAGE=${WRANGLER_DEPLOY_MESSAGE:=}
ENABLE_STICKY_ASSIGNMENTS=${ENABLE_STICKY_ASSIGNMENTS:=}
FORCE_APPLY=${FORCE_APPLY:=}
ENABLE_APPLY_DEDUP=${ENABLE_APPLY_DEDUP:=}
INITIAL_WORKDIR="$(pwd)"

# CDN base URL for fetching resolver state
CDN_BASE_URL="https://confidence-resolver-state-cdn.spotifycdn.com"

if test -z "$CLOUDFLARE_API_TOKEN"; then
    echo "CLOUDFLARE_API_TOKEN must be set"
    exit 1
fi

# RESOLVE_TOKEN_ENCRYPTION_KEY is resolved after the worker name and account ID
# are determined (see the auto-generation block below).

if test -z "$CONFIDENCE_CLIENT_SECRET"; then
    echo "CONFIDENCE_CLIENT_SECRET must be set"
    exit 1
fi
# The client secret is deployed as a Cloudflare Worker secret — uploaded with
# the version via `wrangler deploy --secrets-file`, and re-checked on
# ETag-skip runs. It must never be written into the wrangler.toml [vars]
# table: wrangler prints var values in its deploy log, and Cloudflare stores
# them as plaintext readable by anyone with dashboard or API read access to
# the Worker.

# Fingerprint of everything this run would put into the worker besides the
# resolver state: secrets, [vars] inputs, queue settings and wrangler
# overrides. Stored on the worker as DEPLOY_CONFIG_HASH and compared on the
# next run, so a rotated secret or changed setting redeploys even when the
# state is unchanged — without the caller having to know to set FORCE_DEPLOY.
# It is an HMAC keyed with the client secret, so the stored value cannot be
# brute-forced back into the secrets it covers. Computed before the
# resolve-token key is auto-generated: only an operator-supplied key counts.
# Values are passed through the environment, never argv.
deploy_config_hash() {
    HASH_KEY="$CONFIDENCE_CLIENT_SECRET" \
    HASH_WORKDIR="$INITIAL_WORKDIR" \
    RESOLVE_TOKEN_ENCRYPTION_KEY="$RESOLVE_TOKEN_ENCRYPTION_KEY" \
    CONFIDENCE_RESOLVER_ALLOWED_ORIGIN="$CONFIDENCE_RESOLVER_ALLOWED_ORIGIN" \
    FORCE_APPLY="$FORCE_APPLY" \
    ENABLE_APPLY_DEDUP="$ENABLE_APPLY_DEDUP" \
    FLAG_LOG_SINK="${FLAG_LOG_SINK:-}" \
    FLAG_LOGS_QUEUE_COUNT="${FLAG_LOGS_QUEUE_COUNT:-}" \
    FLAG_LOGS_CONSUMER_CONCURRENCY="${FLAG_LOGS_CONSUMER_CONCURRENCY:-}" \
    ENABLE_STICKY_ASSIGNMENTS="$ENABLE_STICKY_ASSIGNMENTS" \
    ENABLE_METRICS="${ENABLE_METRICS:-}" \
    WRANGLER_DEPLOY_ARGS="$WRANGLER_DEPLOY_ARGS" \
    WRANGLER_CONFIG_APPEND_FILE="$WRANGLER_CONFIG_APPEND_FILE" \
    WRANGLER_DEPLOY_ARGS_FILE="$WRANGLER_DEPLOY_ARGS_FILE" \
    node -e '
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const env = process.env;
const file = (p) => {
  if (!p) return "";
  try { return fs.readFileSync(path.resolve(env.HASH_WORKDIR, p), "utf8"); } catch { return "<unreadable>"; }
};
const parts = [
  "RESOLVE_TOKEN_ENCRYPTION_KEY", "CONFIDENCE_RESOLVER_ALLOWED_ORIGIN", "FORCE_APPLY",
  "ENABLE_APPLY_DEDUP", "FLAG_LOG_SINK", "FLAG_LOGS_QUEUE_COUNT",
  "FLAG_LOGS_CONSUMER_CONCURRENCY", "ENABLE_STICKY_ASSIGNMENTS", "ENABLE_METRICS",
  "WRANGLER_DEPLOY_ARGS",
].map((n) => [n, env[n] || ""]);
parts.push(["WRANGLER_CONFIG_APPEND_FILE", file(env.WRANGLER_CONFIG_APPEND_FILE)]);
parts.push(["WRANGLER_DEPLOY_ARGS_FILE", file(env.WRANGLER_DEPLOY_ARGS_FILE)]);
console.log(crypto.createHmac("sha256", env.HASH_KEY).update(JSON.stringify(parts)).digest("hex"));
'
}
DEPLOY_CONFIG_HASH=$(deploy_config_hash)

# Auto-detect Cloudflare account ID from token if not provided
if test -z "$CLOUDFLARE_ACCOUNT_ID"; then
    echo "🔍 Auto-detecting Cloudflare account ID from API token..."
    ACCOUNTS_RESP=$(curl -sS -w "%{http_code}" \
        -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
        "https://api.cloudflare.com/client/v4/accounts")
    ACCOUNTS_STATUS="${ACCOUNTS_RESP: -3}"
    ACCOUNTS_BODY="${ACCOUNTS_RESP%???}"

    if [ "$ACCOUNTS_STATUS" = "200" ] && command -v jq >/dev/null 2>&1; then
        ACCOUNT_COUNT=$(printf "%s" "$ACCOUNTS_BODY" | jq -r '.result | length')
        if [ "$ACCOUNT_COUNT" = "1" ]; then
            CLOUDFLARE_ACCOUNT_ID=$(printf "%s" "$ACCOUNTS_BODY" | jq -r '.result[0].id')
            ACCOUNT_NAME=$(printf "%s" "$ACCOUNTS_BODY" | jq -r '.result[0].name')
            echo "✅ Auto-detected account: $ACCOUNT_NAME ($CLOUDFLARE_ACCOUNT_ID)"
        elif [ "$ACCOUNT_COUNT" = "0" ]; then
            echo "❌ No Cloudflare accounts found for this API token"
            exit 1
        else
            echo "❌ Multiple Cloudflare accounts found. Please set CLOUDFLARE_ACCOUNT_ID explicitly:"
            printf "%s" "$ACCOUNTS_BODY" | jq -r '.result[] | "  - \(.name): \(.id)"'
            exit 1
        fi
    else
        echo "❌ Could not fetch Cloudflare accounts (HTTP $ACCOUNTS_STATUS)"
        exit 1
    fi
fi

# Build CDN URL from SHA256 hash of client secret (if not explicitly provided)
if test -z "$CONFIDENCE_RESOLVER_STATE_URL"; then
    SECRET_HASH=$(printf '%s' "$CONFIDENCE_CLIENT_SECRET" | sha256sum | cut -d' ' -f1)
    if [ -n "$STATE_ENCRYPTION_KEY" ]; then
        CONFIDENCE_RESOLVER_STATE_URL="${CDN_BASE_URL}/${SECRET_HASH}.enc"
        echo "🔐 Using encrypted CDN URL for state"
    else
        CONFIDENCE_RESOLVER_STATE_URL="${CDN_BASE_URL}/${SECRET_HASH}"
        echo "⚠️ No STATE_ENCRYPTION_KEY provided. Falling back to unencrypted state. An encryption key will be required in an upcoming version."
    fi
fi

# Worker name - prepend prefix if provided
if [ -n "$WORKER_NAME_PREFIX" ]; then
    WORKER_NAME="${WORKER_NAME_PREFIX}-confidence-cloudflare-resolver"
    echo "🏷️ Using prefixed worker name: $WORKER_NAME"
else
    WORKER_NAME="confidence-cloudflare-resolver"
fi

# Auto-detect Cloudflare resolver URL from workers subdomain
CLOUDFLARE_RESOLVER_URL=""
if test -n "$CLOUDFLARE_ACCOUNT_ID"; then
    echo "🔍 Auto-detecting Cloudflare Workers subdomain..."
    SUBDOMAIN_RESP=$(curl -sS -w "%{http_code}" \
        -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
        "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/subdomain")
    SUBDOMAIN_STATUS="${SUBDOMAIN_RESP: -3}"
    SUBDOMAIN_BODY="${SUBDOMAIN_RESP%???}"

    if [ "$SUBDOMAIN_STATUS" = "200" ] && command -v jq >/dev/null 2>&1; then
        WORKERS_SUBDOMAIN=$(printf "%s" "$SUBDOMAIN_BODY" | jq -r '.result.subdomain // empty')
        if [ -n "$WORKERS_SUBDOMAIN" ]; then
            CLOUDFLARE_RESOLVER_URL="https://${WORKER_NAME}.${WORKERS_SUBDOMAIN}.workers.dev"
            echo "✅ Auto-detected resolver URL: $CLOUDFLARE_RESOLVER_URL"
        else
            echo "⚠️ Could not extract subdomain from API response"
        fi
    else
        echo "⚠️ Could not fetch workers subdomain (HTTP $SUBDOMAIN_STATUS). Skipping etag check."
    fi
fi

mkdir -p data

# Cached read of the worker's settings, which list secret and var bindings
# alike. The resolve-token key check, the deploy config fingerprint and the
# skip-path client-secret repair all read the same endpoint, so the response
# is fetched at most once per run. The readers run inside command
# substitutions and cannot write a cache variable back, so call this in the
# main shell first; the readers parse the WORKER_SETTINGS they inherit.
worker_settings() {
    if [ -z "${WORKER_SETTINGS:-}" ]; then
        WORKER_SETTINGS=$(curl -sS -w "%{http_code}" --connect-timeout 10 --max-time 30 \
            -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
            "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${WORKER_NAME}/settings" 2>/dev/null) || WORKER_SETTINGS="000"
    fi
}

# Print a field ("type" or "text") of the named binding on the worker, read
# from the cached worker settings. Each caller decides its own policy for an
# inconclusive answer. Prints one of:
#   <field value> | absent  — the binding's state on the worker
#   no_worker  — Cloudflare confirms the worker does not exist yet (10007)
#   unknown    — could not be determined (API error, timeout, bad response,
#                jq missing); details go to stderr
# A jq failure or an empty field reads as "unknown" in both modes, never as
# a value: an unparseable response must stay inconclusive, or the deploy
# config fingerprint would see a phantom change and force a redeploy.
worker_binding_field() {
    local binding_name="$1"
    local field="$2"
    local settings_resp
    local settings_status
    local settings_body
    local binding_value
    if ! command -v jq >/dev/null 2>&1; then
        echo "⚠️ jq unavailable; cannot read worker bindings" >&2
        echo "unknown"
        return 0
    fi
    settings_resp="${WORKER_SETTINGS:-}"
    settings_status="${settings_resp: -3}"
    settings_body="${settings_resp%???}"
    case "$settings_status" in
        200)
            binding_value=$(printf "%s" "$settings_body" | jq -r --arg n "$binding_name" --arg f "$field" \
                '[.result.bindings[]? | select(.name == $n) | .[$f]][0] // "absent"' 2>/dev/null) || binding_value="error"
            if [ -n "$binding_value" ] && [ "$binding_value" != "error" ]; then
                echo "$binding_value"
            else
                echo "⚠️ Could not parse the worker settings response" >&2
                echo "unknown"
            fi
            ;;
        404)
            # Only Cloudflare's worker-not-found codes mean the worker is
            # missing; any other 404 (wrong account, path) is not proof.
            # Same codes wrangler's isWorkerNotFoundError checks: 10007
            # (worker not found), 10090 (legacy environment not found).
            if [ "$(printf "%s" "$settings_body" | jq -r '[.errors[]?.code] | any(. == 10007 or . == 10090)' 2>/dev/null)" = "true" ]; then
                echo "no_worker"
            else
                echo "⚠️ Could not read worker settings (HTTP 404, not a missing-worker error)" >&2
                echo "unknown"
            fi
            ;;
        *)
            echo "⚠️ Could not read worker settings (HTTP $settings_status)" >&2
            echo "unknown"
            ;;
    esac
}

# Type of the named binding: secret_text | plain_text | absent, or the
# inconclusive sentinels above.
worker_binding_type() {
    worker_binding_field "$1" "type"
}

# Value of a plaintext var binding on the worker, "absent" when the worker
# has no such binding. A secret binding carries no readable text and also
# reads as "absent" — callers that must tell the two apart use
# worker_binding_type.
worker_var_value() {
    worker_binding_field "$1" "text"
}

# --- Resolve Token Encryption Key ---
# Auto-generate only when the worker is confirmed to have no key. The key is
# stored as a Cloudflare Worker secret so it persists across deploys.
#
# An inconclusive check fails the deploy here, unlike the skip-path repair
# (which only warns): generating a key we didn't need would replace the
# existing one and invalidate every outstanding resolve token, whereas a
# failed run just leaves the current worker serving until the next run.
SET_SECRET_AFTER_DEPLOY=""
if test -n "$RESOLVE_TOKEN_ENCRYPTION_KEY"; then
    echo "🔐 RESOLVE_TOKEN_ENCRYPTION_KEY provided"
    SET_SECRET_AFTER_DEPLOY="true"
else
    echo "🔍 Checking for existing RESOLVE_TOKEN_ENCRYPTION_KEY on worker '$WORKER_NAME'..."
    worker_settings
    KEY_BINDING=$(worker_binding_type "RESOLVE_TOKEN_ENCRYPTION_KEY")
    case "$KEY_BINDING" in
        secret_text|plain_text)
            echo "✅ Existing RESOLVE_TOKEN_ENCRYPTION_KEY found on worker"
            ;;
        absent|no_worker)
            echo "🔑 Auto-generating RESOLVE_TOKEN_ENCRYPTION_KEY..."
            RESOLVE_TOKEN_ENCRYPTION_KEY=$(node -e "console.log(require('crypto').randomBytes(16).toString('base64'))")
            SET_SECRET_AFTER_DEPLOY="true"
            echo "✅ Generated encryption key for resolve tokens"
            ;;
        *)
            echo "❌ Could not verify whether worker '$WORKER_NAME' already has RESOLVE_TOKEN_ENCRYPTION_KEY; refusing to generate a new one." >&2
            echo "   Set RESOLVE_TOKEN_ENCRYPTION_KEY explicitly to skip this check." >&2
            exit 1
            ;;
    esac
fi

# Store a value as a Cloudflare Worker secret via the API. Used for secrets
# this deployer manages outside `wrangler deploy --secrets-file` (today:
# the auto-generated resolve-token key and the skip-path repair below).
store_worker_secret() {
    local secret_name="$1"
    local secret_text="$2"
    local secret_body
    local put_resp
    local put_status
    echo "🔐 Storing ${secret_name} as worker secret..."
    secret_body=$(jq -n --arg name "$secret_name" --arg text "$secret_text" \
        '{"name": $name, "text": $text, "type": "secret_text"}')
    put_resp=$(curl -sS -w "%{http_code}" --connect-timeout 10 --max-time 30 -X PUT \
        -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
        -H "Content-Type: application/json" \
        -d "$secret_body" \
        "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${WORKER_NAME}/secrets") || put_resp="000"
    put_status="${put_resp: -3}"
    if [ "$put_status" = "200" ] || [ "$put_status" = "201" ]; then
        echo "✅ ${secret_name} stored as worker secret"
        return 0
    fi
    echo "❌ Could not store ${secret_name} as worker secret (HTTP $put_status)" >&2
    return 1
}

# Verify the client secret is present on the worker as a secret, storing it
# if missing. Used on the ETag-skip path: a worker can be missing its client
# secret without any state change — for example a secret deleted by hand, or
# a store that failed mid-run. Without this repair the skip path would exit
# successfully and never fix the worker.
#
# The check reads the worker's settings, not the secrets list: settings show
# both secret and var bindings, which matters because a secret PUT over an
# existing plaintext var is rejected by Cloudflare with "binding name
# already in use" — such a worker needs a deploy, not a PUT.
#
# Exit codes:
#   0 — the secret is present, or was missing and has been repaired
#   1 — the secret is confirmed missing and storing it failed, or the
#       worker still carries it as a plaintext var (a deploy is required)
#   2 — presence could not be determined (API unreachable or response
#       unparseable); the caller should treat this as inconclusive rather
#       than failed, so a Cloudflare API blip cannot turn quiet no-op runs
#       into alert storms
ensure_worker_secret() {
    local secret_name="$1"
    local secret_text="$2"
    local binding_type
    worker_settings
    binding_type=$(worker_binding_type "$secret_name")
    case "$binding_type" in
        secret_text)
            echo "✅ ${secret_name} already present as worker secret"
            return 0
            ;;
        plain_text)
            echo "❌ ${secret_name} is still a plaintext var on worker '$WORKER_NAME'; storing it as a secret needs a deploy (re-run with FORCE_DEPLOY=1)." >&2
            return 1
            ;;
        absent)
            store_worker_secret "$secret_name" "$secret_text"
            ;;
        *)
            echo "⚠️ ${secret_name} repair check inconclusive" >&2
            return 2
            ;;
    esac
}

RESPONSE_FILE="data/resolver_state_current.pb"
ETAG_TOML=""
ALLOWED_ORIGIN_TOML=""

EXTRA_HEADER=()

# Try to fetch previous etag from deployed resolver endpoint if provided
PREV_ETAG=""
PREV_DEPLOYER_VERSION=""
if [ -n "$CLOUDFLARE_RESOLVER_URL" ]; then
    RESOLVER_STATE_ETAG_URL="${CLOUDFLARE_RESOLVER_URL}/v1/state:etag"
    echo "🌐 Fetching etag and git version from $RESOLVER_STATE_ETAG_URL"
    ETAG_BODY_TMP=$(mktemp)
    ETAG_STATUS=$(curl -sS -w "%{http_code}" -o "$ETAG_BODY_TMP" "$RESOLVER_STATE_ETAG_URL") || ETAG_STATUS="000"
    if [ "$ETAG_STATUS" = "200" ]; then
        if command -v jq >/dev/null 2>&1 && grep -q '^[[:space:]]*{' "$ETAG_BODY_TMP"; then
            PREV_ETAG=$(jq -r '.etag // empty' "$ETAG_BODY_TMP") || PREV_ETAG=""
            PREV_DEPLOYER_VERSION=$(jq -r '.version // empty' "$ETAG_BODY_TMP") || PREV_DEPLOYER_VERSION=""
            if [ -n "$PREV_ETAG" ]; then
                echo "⤵️ Previous etag from resolver: $PREV_ETAG"
            else
                echo "⚠️ Resolver returned empty ETag"
            fi
            if [ -n "$PREV_DEPLOYER_VERSION" ]; then
                echo "⤵️ Previous Resolver Version from resolver: $PREV_DEPLOYER_VERSION"
            else
                echo "⚠️ Previous Resolver Version empty from resolver"
            fi
        else
            PREV_ETAG=$(tr -d '\r' < "$ETAG_BODY_TMP")
            PREV_ETAG=$(echo -n "$PREV_ETAG" | tr -d '\n')
            if [ -n "$PREV_ETAG" ]; then
                echo "⤵️ Previous etag from resolver: $PREV_ETAG"
            else
                echo "⚠️ Resolver returned empty ETag"
            fi
        fi
    else
        echo "❌ Could not fetch etag from resolver (HTTP $ETAG_STATUS)"
    fi
    rm -f "$ETAG_BODY_TMP"
fi


DEPLOYER_VERSION=""
if command -v git >/dev/null 2>&1 && [ -d .git ]; then
    # Prefer tags that match the deployer release format confidence-cloudflare-resolver: vX.Y.Z
    if DEPLOYER_VERSION=$(git describe --tags 2>/dev/null); then
        echo "🏷️ Deployer version (tag): ${DEPLOYER_VERSION}"
    else
        echo "ℹ️ Unable to resolve deployer tag"
    fi
else
    if [ -s "/workspace/.release_tag" ]; then
        if DEPLOYER_VERSION=$(cat /workspace/.release_tag | tr -d '\n'); then
            echo "🏷️ Deployer version (baked tag): ${DEPLOYER_VERSION}"
        fi
    elif [ -n "${COMMIT_SHA:-}" ]; then
        # The deployer image sets ENV COMMIT_SHA at build time (the root
        # Makefile passes it). Without this fallback, Docker deploys resolve
        # no version at all and the version-based redeploy below never fires.
        DEPLOYER_VERSION="$COMMIT_SHA"
        echo "🏷️ Deployer version (image commit): ${DEPLOYER_VERSION}"
    else
        echo "ℹ️ Baked deployer tag not found"
    fi
fi


# If the deployer version changed, force download to bypass etag and ensure a
# fresh deploy. A worker reporting no version at all (deployed by a deployer
# that could not resolve one) is also force-redeployed once: that is what
# migrates workers deployed by older deployers — for example ones still
# carrying the client secret as a plaintext var, which a repair PUT cannot
# fix (Cloudflare rejects a secret over an existing var binding).
if [ -n "$DEPLOYER_VERSION" ] && { [ -z "$PREV_DEPLOYER_VERSION" ] || [ "$PREV_DEPLOYER_VERSION" != "$DEPLOYER_VERSION" ]; }; then
    echo "☑️ Deployer version changed ($PREV_DEPLOYER_VERSION -> $DEPLOYER_VERSION); forcing state download and redeploy"
    FORCE_DEPLOY=1
fi

# If the deploy config changed (a rotated secret, a changed setting), force a
# redeploy even though the resolver state may be unchanged. A worker with no
# stored fingerprint (deployed by an older deployer) is redeployed once. An
# inconclusive read does not force: the next scheduled run retries, and a
# Cloudflare API blip must not turn every run into a deploy.
if [ -z "$FORCE_DEPLOY" ] && [ -n "$PREV_ETAG" ]; then
    worker_settings
    PREV_DEPLOY_CONFIG_HASH=$(worker_var_value "DEPLOY_CONFIG_HASH")
    case "$PREV_DEPLOY_CONFIG_HASH" in
        "$DEPLOY_CONFIG_HASH")
            echo "✅ Deploy config unchanged"
            ;;
        unknown|no_worker)
            echo "⚠️ Could not read the deployed config fingerprint; not forcing a redeploy on this run" >&2
            ;;
        absent)
            echo "☑️ No config fingerprint stored on the worker yet; forcing redeploy"
            FORCE_DEPLOY=1
            ;;
        *)
            echo "☑️ Deploy config changed since the last deploy; forcing redeploy"
            FORCE_DEPLOY=1
            ;;
    esac
fi

# The etag tests in script.test.cjs slice this If-None-Match block and the
# state fetch below (up to the HTTP 200 elif) out of the script by matching
# their exact text, indentation included; reformatting these lines breaks
# the tests.
if [ -n "$PREV_ETAG" ]; then
    if [ -z "$FORCE_DEPLOY" ]; then
        # The etag must be sent in its quoted entity-tag form (RFC 9110): the
        # state CDN answers 200 to a bare value, which re-downloads and
        # redeploys on every scheduled run instead of skipping unchanged
        # state.
        EXTRA_HEADER+=("-H" "If-None-Match: \"$PREV_ETAG\"")
        echo "Using If-None-Match: \"$PREV_ETAG\""
    else
        echo "⚠️ FORCE_DEPLOY is set; ignoring existing ETag"
    fi
fi

TMP_HEADER=$(mktemp)
HTTP_STATUS=$(curl -sS -w "%{http_code}" -D "$TMP_HEADER" -o "$RESPONSE_FILE" ${EXTRA_HEADER[@]+"${EXTRA_HEADER[@]}"} "$CONFIDENCE_RESOLVER_STATE_URL")

if [ "$HTTP_STATUS" = "304" ] && [ -z "${FORCE_DEPLOY:-}" ]; then
    echo "✅ Resolver state not modified (HTTP 304). Skipping the deployment"
    echo "   Set FORCE_DEPLOY=1 to deploy anyway (e.g. to change FLAG_LOG_SINK)."
    # Repair a worker that is missing its client secret even though no
    # deploy is needed — e.g. one still carrying the plaintext var from an
    # older deployer. Without this, the skip path would report success and
    # the worker would stay broken until the next state change. An
    # inconclusive check only warns: the next scheduled run retries, and a
    # Cloudflare API blip must not turn quiet no-op runs into alert storms.
    if [ -z "$NO_DEPLOY" ]; then
        REPAIR_STATUS=0
        ensure_worker_secret "CONFIDENCE_CLIENT_SECRET" "$CONFIDENCE_CLIENT_SECRET" || REPAIR_STATUS=$?
        if [ "$REPAIR_STATUS" = "1" ]; then
            echo "❌ Worker '$WORKER_NAME' is missing CONFIDENCE_CLIENT_SECRET and the repair failed." >&2
            exit 1
        elif [ "$REPAIR_STATUS" != "0" ]; then
            echo "⚠️ Could not verify CONFIDENCE_CLIENT_SECRET on this run; the next run will retry." >&2
        fi
    fi
    rm -f "$TMP_HEADER"
    exit 0
elif [ "$HTTP_STATUS" = "200" ]; then
    echo "✅ Download of resolver state successful"
    # Extract etag and normalize
    ETAG_RAW=$(awk -F': ' 'tolower($1)=="etag"{print $2}' "$TMP_HEADER" | tr -d '\r')
    rm -f "$TMP_HEADER"
    if [ -n "$ETAG_RAW" ]; then
        ETAG_STRIPPED=$(printf '%s' "$ETAG_RAW" | sed -e 's/^W\///' -e 's/^"//' -e 's/"$//')
        ETAG_TOML=$(printf '%s' "$ETAG_STRIPPED" | sed 's/\\/\\\\/g; s/\"/\\\"/g')
    fi

    # Decrypt if using encrypted state
    if [ -n "$STATE_ENCRYPTION_KEY" ]; then
        echo "🔐 Decrypting resolver state..."
        SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
        node "$SCRIPT_DIR/decrypt_state.js" "$RESPONSE_FILE" "$STATE_ENCRYPTION_KEY"
        echo "✅ Resolver state decrypted"
    fi
else
    echo "❌ Error downloading resolver state: HTTP status code $HTTP_STATUS"
    # Print response body if the file is not empty
    if [ -s "$RESPONSE_FILE" ]; then
        echo "Server response:"
        cat "$RESPONSE_FILE"
    else
        echo "No response body received"
    fi
    rm -f "$TMP_HEADER"
    exit 1
fi

# Function to check if a file exists and is not empty
check_file() {
    if [ ! -s "$1" ]; then
        echo "❌ Error: $1 was not created or is empty!" >&2
        exit 1
    else
        echo "✅ $1 exists and is not empty"
    fi
}

resolve_input_path() {
    local input_path="$1"

    case "$input_path" in
        /*) printf '%s\n' "$input_path" ;;
        *) printf '%s/%s\n' "$INITIAL_WORKDIR" "$input_path" ;;
    esac
}

validate_wrangler_config_append() {
    local source_name="$1"
    local content="$2"

    while IFS= read -r line; do
        line="${line#"${line%%[![:space:]]*}"}"
        line="${line%"${line##*[![:space:]]}"}"
        if [ -z "$line" ] || [[ "$line" == \#* ]]; then
            continue
        fi
        if [[ "$line" == \[* ]]; then
            return
        fi
        echo "❌ ${source_name} must start with a TOML table header such as [[tail_consumers]] or [observability.logs]" >&2
        echo "   Top-level keys cannot be appended safely after existing tables in wrangler.toml." >&2
        exit 1
    done <<< "$content"
}

append_wrangler_config() {
    local source_name="$1"
    local content="$2"

    if [ -z "$content" ]; then
        return
    fi

    validate_wrangler_config_append "$source_name" "$content"

    {
        printf '\n'
        printf '# Appended by confidence-cloudflare-deployer from %s\n' "$source_name"
        printf '%s\n' "$content"
    } >> wrangler.toml

    echo "✅ Appended Wrangler config from ${source_name}"
}

add_wrangler_deploy_args_from_lines() {
    local source_name="$1"
    local content="$2"

    if [ -z "$content" ]; then
        return
    fi

    local count=0
    while IFS= read -r arg; do
        if [ -n "$arg" ]; then
            WRANGLER_DEPLOY_ARGS_ARRAY+=("$arg")
            count=$((count + 1))
        fi
    done <<< "$content"

    if [ "$count" -gt 0 ]; then
        echo "✅ Added ${count} Wrangler deploy arg(s) from ${source_name}"
    fi
}

# Verify all required files
check_file "data/resolver_state_current.pb"
echo "🚀 All files successfully created and verified"

cd confidence-cloudflare-resolver

echo "🏁 Starting CloudFlare deployment"
echo "☁️ CloudFlare API token set (value not logged)"
echo "☁️ CloudFlare account ID: $CLOUDFLARE_ACCOUNT_ID"

# ---------------------------------------------------------------------------
# Flag-log sink: "queue" (default) or "buffer".
#
# queue  — flag logs publish to the flag-logs queue shards created above and
#          the worker's queue consumer batches them. Durable once published,
#          billed per message, and each queue caps around 5k messages/sec.
# buffer — flag logs accumulate in isolate memory and are aggregated and
#          POSTed straight to Confidence. Nothing to provision, nothing
#          billed per record, and throughput scales with the isolate count.
#          There is no durable hand-off: an evicted isolate loses its buffer.
#
# Queue bindings are created under either sink, so switching FLAG_LOG_SINK
# back to "queue" is an immediate rollback that also drains whatever is still
# queued.
# ---------------------------------------------------------------------------
FLAG_LOG_SINK=${FLAG_LOG_SINK:-queue}
FLAG_LOG_SINK=$(printf '%s' "$FLAG_LOG_SINK" | tr '[:upper:]' '[:lower:]')
case "$FLAG_LOG_SINK" in
    queue | buffer) ;;
    *)
        echo "❌ FLAG_LOG_SINK must be \"queue\" or \"buffer\", got: $FLAG_LOG_SINK" >&2
        exit 1
        ;;
esac

# ---------------------------------------------------------------------------
# Optional ceiling on concurrent flag-log queue consumers (1-250).
#
# Cloudflare autoscales queue consumers on its own; setting max_concurrency
# *caps* that rather than requesting it. Leave unset unless the backend needs
# protecting from a burst: each consumer aggregates up to max_batch_size (100)
# messages into one delivery, so 250 concurrent consumers is up to 250
# in-flight requests to Confidence.
# ---------------------------------------------------------------------------
FLAG_LOGS_CONSUMER_CONCURRENCY=${FLAG_LOGS_CONSUMER_CONCURRENCY:-}
if [ -n "$FLAG_LOGS_CONSUMER_CONCURRENCY" ]; then
    if [[ ! "$FLAG_LOGS_CONSUMER_CONCURRENCY" =~ ^[1-9][0-9]*$ ]] \
        || [ "$FLAG_LOGS_CONSUMER_CONCURRENCY" -gt 250 ]; then
        echo "❌ FLAG_LOGS_CONSUMER_CONCURRENCY must be between 1 and 250" >&2
        exit 1
    fi
    CONSUMER_CONCURRENCY_TOML="max_concurrency = $FLAG_LOGS_CONSUMER_CONCURRENCY"
fi

# Fails fast if CLOUDFLARE_API_TOKEN cannot do what this deploy needs.
#
# Every capability is probed with a cheap read against the same endpoint the
# deploy will later write to, and against the resolved account. A permission
# gap then surfaces here, naming the scope to add, instead of half-way through
# after some resources already exist.
#
# Probing the account explicitly matters: a token valid for one account
# returns an indistinguishable authentication error for another, so "the
# account has this feature" and "this token can see it" are different
# questions and only the
# second one is answered here.
preflight_api_permissions() {
    local missing=0
    local base="https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}"
    local label perm url code

    echo "🔐 Verifying API token permissions on account ${CLOUDFLARE_ACCOUNT_ID}..."

    check_perm() {
        label="$1"; perm="$2"; url="$3"
        code=$(curl -sS -o /dev/null -w "%{http_code}" \
            -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" "$url")
        if [ "$code" = "200" ]; then
            echo "   ✅ ${label}"
        else
            echo "   ❌ ${label} (HTTP ${code}) — token needs: ${perm}" >&2
            missing=1
        fi
    }

    check_perm "Workers Scripts" "Account > Workers Scripts > Edit" "${base}/workers/scripts"
    check_perm "Workers Queues"  "Account > Workers Queues > Edit"  "${base}/queues"

    if [ -n "${ENABLE_METRICS:-}" ] || [ -n "${ENABLE_STICKY_ASSIGNMENTS:-}" ]; then
        check_perm "Workers KV" "Account > Workers KV Storage > Edit" \
            "${base}/storage/kv/namespaces"
    fi

    if [ "$missing" -ne 0 ]; then
        {
            echo ""
            echo "❌ CLOUDFLARE_API_TOKEN lacks permissions required for this deploy."
            echo "   Create or edit a token at https://dash.cloudflare.com/profile/api-tokens"
            echo "   and make sure it is scoped to account ${CLOUDFLARE_ACCOUNT_ID}."
        } >&2
        exit 1
    fi
    echo "✅ API token has every permission this deploy needs"
}

preflight_api_permissions


if [ -n "$CLOUDFLARE_ACCOUNT_ID" ]; then
    # Remove existing account_id line if present
    sed -i.tmp '/^account_id *= *.*$/d' wrangler.toml
    tmpfile=$(mktemp)
    echo "account_id = \"$CLOUDFLARE_ACCOUNT_ID\"" > "$tmpfile"
    cat wrangler.toml >> "$tmpfile"
    mv "$tmpfile" wrangler.toml
else
    echo "⚠️ CLOUDFLARE_ACCOUNT_ID environment variable is not set. This is required if the CloudFlare API token is of type Account, while User tokens with the correct permissions don't need this env variable set"
fi

# Number of flag-log queue shards (default 1 for backward compat).
# Each shard adds ~5K msg/sec write capacity.
FLAG_LOGS_QUEUE_COUNT=${FLAG_LOGS_QUEUE_COUNT:-1}
if [[ ! "$FLAG_LOGS_QUEUE_COUNT" =~ ^[1-9][0-9]*$ ]] || [ "$FLAG_LOGS_QUEUE_COUNT" -gt 9999 ]; then
    echo "FLAG_LOGS_QUEUE_COUNT must be a positive integer between 1 and 9999" >&2
    exit 1
fi

ensure_queue() {
    local Q_NAME="$1"
    echo "🔍 Checking if queue '$Q_NAME' exists..."
    local Q_CHECK
    Q_CHECK=$(curl -sS -w "%{http_code}" \
        -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
        "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/queues?name=${Q_NAME}")
    local Q_STATUS="${Q_CHECK: -3}"
    local Q_BODY="${Q_CHECK%???}"

    if [ "$Q_STATUS" = "200" ]; then
        local Q_COUNT
        Q_COUNT=$(printf "%s" "$Q_BODY" | jq -r '.result | length')
        if [ "$Q_COUNT" = "0" ]; then
            echo "📦 Queue '$Q_NAME' not found, creating..."
            local Q_CREATE
            Q_CREATE=$(curl -sS -w "%{http_code}" -X POST \
                -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
                -H "Content-Type: application/json" \
                -d "{\"queue_name\": \"${Q_NAME}\"}" \
                "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/queues")
            local Q_CREATE_STATUS="${Q_CREATE: -3}"
            if [ "$Q_CREATE_STATUS" = "200" ] || [ "$Q_CREATE_STATUS" = "201" ]; then
                echo "✅ Queue '$Q_NAME' created successfully"
            else
                echo "❌ Failed to create queue '$Q_NAME' (HTTP $Q_CREATE_STATUS)"
                echo "$Q_CREATE"
                return 1
            fi
        else
            echo "✅ Queue '$Q_NAME' already exists"
        fi
    else
        echo "⚠️ Could not check queue '$Q_NAME' status (HTTP $Q_STATUS)"
    fi
}

# Create flag-log queue shards.
# Shard 0: "flag-logs-queue" (backward compatible name)
# Shard 1+: "flag-logs-queue-1", "flag-logs-queue-2", ...
BASE_QUEUE_NAME="flag-logs-queue"
if [ -n "$WORKER_NAME_PREFIX" ]; then
    BASE_QUEUE_NAME="${WORKER_NAME_PREFIX}-flag-logs-queue"
fi

for ((queue_index = 1; queue_index <= FLAG_LOGS_QUEUE_COUNT; queue_index++)); do
    if [ "$queue_index" -eq 1 ]; then
        SHARD_NAME="$BASE_QUEUE_NAME"
    else
        SHARD_NAME="${BASE_QUEUE_NAME}-${queue_index}"
    fi
    ensure_queue "$SHARD_NAME" || exit 1
done

# Append extra shard bindings (shard 2+) to wrangler.toml.
# Shard 1 is already in the checked-in wrangler.toml as "flag-logs-queue".
for ((queue_index = 2; queue_index <= FLAG_LOGS_QUEUE_COUNT; queue_index++)); do
    if [ -n "$WORKER_NAME_PREFIX" ]; then
        SHARD_NAME="${WORKER_NAME_PREFIX}-flag-logs-queue-${queue_index}"
    else
        SHARD_NAME="flag-logs-queue-${queue_index}"
    fi
    cat >> wrangler.toml <<EOF

[[queues.consumers]]
queue = "${SHARD_NAME}"
max_batch_size = 100
max_batch_timeout = 10

[[queues.producers]]
queue = "${SHARD_NAME}"
binding = "flag_logs_queue_${queue_index}"
EOF
done

if [ "$FLAG_LOGS_QUEUE_COUNT" -gt 1 ]; then
    echo "✅ Created ${FLAG_LOGS_QUEUE_COUNT} flag-log queue shards"
fi

# Create events queue
if [ -n "$WORKER_NAME_PREFIX" ]; then
    EVENTS_QUEUE_NAME="${WORKER_NAME_PREFIX}-events-queue"
else
    EVENTS_QUEUE_NAME="events-queue"
fi
ensure_queue "$EVENTS_QUEUE_NAME" || exit 1






if [ "$FLAG_LOG_SINK" = "buffer" ]; then
    # Nothing to provision. Logs accumulate in isolate memory and are POSTed
    # straight to Confidence, so there is no queue to create and nothing
    # billed per record. Queue bindings are still created above, so switching
    # back to "queue" is an immediate rollback.
    echo "✅ Flag-log sink: buffer (in-isolate, delivered direct)"
else
    echo "✅ Flag-log sink: queue"
fi


# Create KV namespace for /metrics endpoint if it doesn't exist
if [ -n "$WORKER_NAME_PREFIX" ]; then
    KV_NAMESPACE_TITLE="${WORKER_NAME_PREFIX}-resolver-metrics"
else
    KV_NAMESPACE_TITLE="resolver-metrics"
fi

ENABLE_METRICS=${ENABLE_METRICS:=}
if [ -z "$ENABLE_METRICS" ]; then
    echo "ℹ️ ENABLE_METRICS not set; skipping KV namespace creation (/metrics endpoint disabled)"
    KV_NAMESPACE_ID=""
else

echo "🔍 Checking if KV namespace '$KV_NAMESPACE_TITLE' exists..."
KV_LIST=$(curl -sS -w "%{http_code}" \
    -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
    "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/storage/kv/namespaces?per_page=100")
KV_LIST_STATUS="${KV_LIST: -3}"
KV_LIST_BODY="${KV_LIST%???}"

KV_NAMESPACE_ID=""
if [ "$KV_LIST_STATUS" = "200" ]; then
    KV_NAMESPACE_ID=$(printf "%s" "$KV_LIST_BODY" | jq -r ".result[] | select(.title == \"${KV_NAMESPACE_TITLE}\") | .id" 2>/dev/null || true)
fi

if [ -z "$KV_NAMESPACE_ID" ]; then
    echo "📦 KV namespace '$KV_NAMESPACE_TITLE' not found, creating..."
    KV_CREATE_RESP=$(curl -sS -w "%{http_code}" -X POST \
        -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
        -H "Content-Type: application/json" \
        -d "{\"title\": \"${KV_NAMESPACE_TITLE}\"}" \
        "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/storage/kv/namespaces")
    KV_CREATE_STATUS="${KV_CREATE_RESP: -3}"
    KV_CREATE_BODY="${KV_CREATE_RESP%???}"
    if [ "$KV_CREATE_STATUS" = "200" ] || [ "$KV_CREATE_STATUS" = "201" ]; then
        KV_NAMESPACE_ID=$(printf "%s" "$KV_CREATE_BODY" | jq -r '.result.id')
        echo "✅ KV namespace '$KV_NAMESPACE_TITLE' created (id: $KV_NAMESPACE_ID)"
    else
        echo "⚠️ Failed to create KV namespace (HTTP $KV_CREATE_STATUS), /metrics will be unavailable"
    fi
else
    echo "✅ KV namespace '$KV_NAMESPACE_TITLE' already exists (id: $KV_NAMESPACE_ID)"
fi

# Append KV binding to wrangler.toml if namespace was created
if [ -n "$KV_NAMESPACE_ID" ]; then
    cat >> wrangler.toml <<EOF

[[kv_namespaces]]
binding = "CONFIDENCE_METRICS_KV"
id = "$KV_NAMESPACE_ID"
EOF
    echo "✅ Added CONFIDENCE_METRICS_KV binding to wrangler.toml"
fi

fi  # end ENABLE_METRICS check

# Create KV namespace for sticky assignments if enabled
if [ -n "$ENABLE_STICKY_ASSIGNMENTS" ]; then
    if [ -n "$WORKER_NAME_PREFIX" ]; then
        MAT_KV_TITLE="${WORKER_NAME_PREFIX}-resolver-materializations"
    else
        MAT_KV_TITLE="resolver-materializations"
    fi

    echo "🔍 Checking if KV namespace '$MAT_KV_TITLE' exists..."
    MAT_KV_NAMESPACE_ID=""
    MAT_KV_PAGE=1
    while true; do
        MAT_KV_LIST=$(curl -sS -w "%{http_code}" \
            -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
            "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/storage/kv/namespaces?per_page=100&page=${MAT_KV_PAGE}")
        MAT_KV_LIST_STATUS="${MAT_KV_LIST: -3}"
        MAT_KV_LIST_BODY="${MAT_KV_LIST%???}"

        if [ "$MAT_KV_LIST_STATUS" != "200" ]; then
            break
        fi

        MAT_KV_NAMESPACE_ID=$(printf "%s" "$MAT_KV_LIST_BODY" | jq -r ".result[] | select(.title == \"${MAT_KV_TITLE}\") | .id" 2>/dev/null || true)
        if [ -n "$MAT_KV_NAMESPACE_ID" ]; then
            break
        fi

        MAT_KV_COUNT=$(printf "%s" "$MAT_KV_LIST_BODY" | jq -r '.result | length' 2>/dev/null || echo "0")
        if [ "$MAT_KV_COUNT" -lt 100 ]; then
            break
        fi
        MAT_KV_PAGE=$((MAT_KV_PAGE + 1))
    done

    if [ -z "$MAT_KV_NAMESPACE_ID" ]; then
        echo "📦 KV namespace '$MAT_KV_TITLE' not found, creating..."
        MAT_KV_CREATE_RESP=$(curl -sS -w "%{http_code}" -X POST \
            -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN}" \
            -H "Content-Type: application/json" \
            -d "{\"title\": \"${MAT_KV_TITLE}\"}" \
            "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/storage/kv/namespaces")
        MAT_KV_CREATE_STATUS="${MAT_KV_CREATE_RESP: -3}"
        MAT_KV_CREATE_BODY="${MAT_KV_CREATE_RESP%???}"
        if [ "$MAT_KV_CREATE_STATUS" = "200" ] || [ "$MAT_KV_CREATE_STATUS" = "201" ]; then
            MAT_KV_NAMESPACE_ID=$(printf "%s" "$MAT_KV_CREATE_BODY" | jq -r '.result.id')
            echo "✅ KV namespace '$MAT_KV_TITLE' created (id: $MAT_KV_NAMESPACE_ID)"
        else
            echo "❌ Failed to create KV namespace for materializations (HTTP $MAT_KV_CREATE_STATUS)"
            exit 1
        fi
    else
        echo "✅ KV namespace '$MAT_KV_TITLE' already exists (id: $MAT_KV_NAMESPACE_ID)"
    fi

    cat >> wrangler.toml <<EOF

[[kv_namespaces]]
binding = "CONFIDENCE_MATERIALIZATIONS_KV"
id = "$MAT_KV_NAMESPACE_ID"
EOF
    echo "✅ Added CONFIDENCE_MATERIALIZATIONS_KV binding to wrangler.toml"
else
    echo "ℹ️ Sticky assignments not enabled (set ENABLE_STICKY_ASSIGNMENTS to enable)"
fi

# Update worker name and queue names in wrangler.toml if using prefix
if [ -n "$WORKER_NAME_PREFIX" ]; then
    sed -i.tmp "s/^name = .*/name = \"$WORKER_NAME\"/" wrangler.toml
    sed -i.tmp "s/queue = \"flag-logs-queue\"/queue = \"$BASE_QUEUE_NAME\"/g" wrangler.toml
    sed -i.tmp "s/queue = \"events-queue\"/queue = \"$EVENTS_QUEUE_NAME\"/g" wrangler.toml
    echo "✅ Updated worker name to \"$WORKER_NAME\" in wrangler.toml"
    echo "✅ Updated queue names in wrangler.toml"
fi

# Prepare ALLOWED_ORIGIN for TOML (escape quotes and backslashes)
if [ -n "$CONFIDENCE_RESOLVER_ALLOWED_ORIGIN" ]; then
    ALLOWED_ORIGIN_TOML=$(printf '%s' "$CONFIDENCE_RESOLVER_ALLOWED_ORIGIN" | sed 's/\\/\\\\/g; s/\"/\\\"/g')
fi

# Validate FORCE_APPLY if provided (worker defaults to true when unset)
if [ -n "$FORCE_APPLY" ]; then
    FORCE_APPLY=$(printf '%s' "$FORCE_APPLY" | tr '[:upper:]' '[:lower:]')
    if [ "$FORCE_APPLY" != "true" ] && [ "$FORCE_APPLY" != "false" ]; then
        echo "❌ FORCE_APPLY must be \"true\" or \"false\", got: $FORCE_APPLY" >&2
        exit 1
    fi
fi

# Validate ENABLE_APPLY_DEDUP if provided (worker defaults to false when unset)
if [ -n "$ENABLE_APPLY_DEDUP" ]; then
    ENABLE_APPLY_DEDUP=$(printf '%s' "$ENABLE_APPLY_DEDUP" | tr '[:upper:]' '[:lower:]')
    if [ "$ENABLE_APPLY_DEDUP" != "true" ] && [ "$ENABLE_APPLY_DEDUP" != "false" ]; then
        echo "❌ ENABLE_APPLY_DEDUP must be \"true\" or \"false\", got: $ENABLE_APPLY_DEDUP" >&2
        exit 1
    fi
fi

# Update [vars] without duplicating the table.
if [ -n "$ALLOWED_ORIGIN_TOML" ] || [ -n "$ETAG_TOML" ] || [ -n "$DEPLOYER_VERSION" ] || [ -n "$DEPLOY_CONFIG_HASH" ] || [ -n "$FORCE_APPLY" ] || [ -n "$ENABLE_APPLY_DEDUP" ] || [ -n "$FLAG_LOG_SINK" ]; then
    # Remove any existing definitions to avoid duplicates
    sed -i.tmp '/^ALLOWED_ORIGIN *= *.*$/d' wrangler.toml || true
    sed -i.tmp '/^RESOLVER_STATE_ETAG *= *.*$/d' wrangler.toml || true
    sed -i.tmp '/^RESOLVER_VERSION *= *.*$/d' wrangler.toml || true
    sed -i.tmp '/^DEPLOYER_VERSION *= *.*$/d' wrangler.toml || true
    sed -i.tmp '/^DEPLOY_CONFIG_HASH *= *.*$/d' wrangler.toml || true
    sed -i.tmp '/^CONFIDENCE_CLIENT_SECRET *= *.*$/d' wrangler.toml || true
    sed -i.tmp '/^FORCE_APPLY *= *.*$/d' wrangler.toml || true
    sed -i.tmp '/^ENABLE_APPLY_DEDUP *= *.*$/d' wrangler.toml || true
    sed -i.tmp '/^FLAG_LOG_SINK *= *.*$/d' wrangler.toml || true
    awk -v allowed="${ALLOWED_ORIGIN_TOML}" -v etag="${ETAG_TOML}" -v version="${DEPLOYER_VERSION}" -v force_apply="${FORCE_APPLY}" -v enable_apply_dedup="${ENABLE_APPLY_DEDUP}" -v flag_log_sink="${FLAG_LOG_SINK}" -v config_hash="${DEPLOY_CONFIG_HASH}" '
        BEGIN{inserted=0}
        {
            print $0
            if (!inserted && $0 ~ /^\[vars\]/) {
                if (allowed != "") print "ALLOWED_ORIGIN = \"" allowed "\""
                if (etag != "") print "RESOLVER_STATE_ETAG = \"" etag "\""
                if (version != "") print "DEPLOYER_VERSION = \"" version "\""
                if (config_hash != "") print "DEPLOY_CONFIG_HASH = \"" config_hash "\""
                if (force_apply != "") print "FORCE_APPLY = \"" force_apply "\""
                if (enable_apply_dedup != "") print "ENABLE_APPLY_DEDUP = \"" enable_apply_dedup "\""
                if (flag_log_sink != "") print "FLAG_LOG_SINK = \"" flag_log_sink "\""
                inserted=1
            }
        }
    ' wrangler.toml > wrangler.toml.new && mv wrangler.toml.new wrangler.toml
    if [ -n "$ALLOWED_ORIGIN_TOML" ]; then
        echo "✅ ALLOWED_ORIGIN set to \"$CONFIDENCE_RESOLVER_ALLOWED_ORIGIN\" in wrangler.toml"
    fi
    if [ -n "$ETAG_TOML" ]; then
        echo "✅ RESOLVER_STATE_ETAG set to \"$ETAG_TOML\" in wrangler.toml"
    fi
    if [ -n "$DEPLOYER_VERSION" ]; then
        echo "✅ DEPLOYER_VERSION set to \"$DEPLOYER_VERSION\" in wrangler.toml"
    fi
    if [ -n "$FORCE_APPLY" ]; then
        echo "✅ FORCE_APPLY set to \"$FORCE_APPLY\" in wrangler.toml"
    fi
    if [ -n "$FLAG_LOG_SINK" ]; then
        echo "✅ FLAG_LOG_SINK set to \"$FLAG_LOG_SINK\" in wrangler.toml"
    fi

    # Inject max_concurrency into every flag-logs *consumer* — the base one
    # from the template and every shard appended above.
    #
    # Tracking the table header matters: a producer block carries the same
    # queue = "…flag-logs-queue" line but has no max_batch_timeout, so
    # matching on the queue name alone leaves the flag set and the next
    # max_batch_timeout it finds belongs to the events consumer.
    if [ -n "${CONSUMER_CONCURRENCY_TOML:-}" ]; then
        awk -v mc="$CONSUMER_CONCURRENCY_TOML" '
            /^\[\[queues\.consumers\]\]/ { in_consumer = 1; is_flag_logs = 0 }
            /^\[\[/ && !/^\[\[queues\.consumers\]\]/ { in_consumer = 0; is_flag_logs = 0 }
            in_consumer && /^queue = .*flag-logs-queue/ { is_flag_logs = 1 }
            { print }
            in_consumer && is_flag_logs && /^max_batch_timeout/ {
                print mc; is_flag_logs = 0; in_consumer = 0
            }
        ' wrangler.toml > wrangler.toml.tmp && mv wrangler.toml.tmp wrangler.toml
        echo "✅ FLAG_LOGS_CONSUMER_CONCURRENCY set to $FLAG_LOGS_CONSUMER_CONCURRENCY"
    fi
fi

if [ -n "$WRANGLER_CONFIG_APPEND_FILE" ]; then
    WRANGLER_CONFIG_APPEND_FILE_PATH=$(resolve_input_path "$WRANGLER_CONFIG_APPEND_FILE")
    if [ ! -f "$WRANGLER_CONFIG_APPEND_FILE_PATH" ]; then
        echo "❌ WRANGLER_CONFIG_APPEND_FILE does not exist: $WRANGLER_CONFIG_APPEND_FILE_PATH" >&2
        exit 1
    fi
    append_wrangler_config "WRANGLER_CONFIG_APPEND_FILE" "$(cat "$WRANGLER_CONFIG_APPEND_FILE_PATH")"
fi

# Build the worker after state is downloaded
export CARGO_TARGET_DIR=/workspace/target
export PATH="/usr/local/cargo/bin:$PATH"

# Debug: verify data files exist before build
echo "📁 Verifying data files before build..."
ls -la ../data/
echo "📁 resolver_state_current.pb size: $(wc -c < ../data/resolver_state_current.pb) bytes"

# Debug: check wasm-bindgen
echo "🔧 Checking wasm-bindgen..."
which wasm-bindgen || echo "wasm-bindgen not in PATH"
wasm-bindgen --version || echo "wasm-bindgen version check failed"
echo "🔧 PATH: $PATH"
echo "🔧 CARGO_HOME: ${CARGO_HOME:-}"
wasm_tools=(/usr/local/cargo/bin/*wasm*)
if [ -e "${wasm_tools[0]}" ]; then
    printf '%s\n' "${wasm_tools[@]}"
else
    echo "no wasm tools in cargo bin"
fi

RUSTFLAGS='--cfg getrandom_backend="wasm_js"' worker-build --release

WRANGLER_DEPLOY_ARGS_ARRAY=()
if [ -n "$WRANGLER_DEPLOY_TAG" ]; then
    WRANGLER_DEPLOY_ARGS_ARRAY+=(--tag "$WRANGLER_DEPLOY_TAG")
    echo "✅ Using Wrangler deploy tag"
fi

if [ -n "$WRANGLER_DEPLOY_MESSAGE" ]; then
    WRANGLER_DEPLOY_ARGS_ARRAY+=(--message "$WRANGLER_DEPLOY_MESSAGE")
    echo "✅ Using Wrangler deploy message"
fi

if [ -n "$WRANGLER_DEPLOY_ARGS_FILE" ]; then
    WRANGLER_DEPLOY_ARGS_FILE_PATH=$(resolve_input_path "$WRANGLER_DEPLOY_ARGS_FILE")
    if [ ! -f "$WRANGLER_DEPLOY_ARGS_FILE_PATH" ]; then
        echo "❌ WRANGLER_DEPLOY_ARGS_FILE does not exist: $WRANGLER_DEPLOY_ARGS_FILE_PATH" >&2
        exit 1
    fi
    add_wrangler_deploy_args_from_lines "WRANGLER_DEPLOY_ARGS_FILE" "$(cat "$WRANGLER_DEPLOY_ARGS_FILE_PATH")"
fi

add_wrangler_deploy_args_from_lines "WRANGLER_DEPLOY_ARGS" "$WRANGLER_DEPLOY_ARGS"

echo "Checking state-loaded memory locally before deployment..."
if FORCE_DEPLOY="$MEMORY_PREFLIGHT_FORCE_DEPLOY" node deployer/memory-preflight.mjs "$PWD" "${WRANGLER_DEPLOY_ARGS_ARRAY[@]}"; then
    :
elif [ -n "$MEMORY_PREFLIGHT_FORCE_DEPLOY" ]; then
    echo "!!! FORCE_DEPLOY OVERRIDE: memory preflight could not complete. Continuing at operator request. !!!" >&2
else
    echo "!!! MEMORY PREFLIGHT: abort_deployment. Worker deployment was not attempted. !!!" >&2
    exit 1
fi

# only deploy if NO_DEPLOY is not set
if test -z "$NO_DEPLOY"; then
     # Upload the client secret with the deploy itself: --secrets-file
     # applies secrets atomically with the new version, and omitted secrets
     # are never deleted. The binding is therefore present from the
     # version's very first request — on first installs and on the
     # var→secret migration alike, with no window where the live worker
     # lacks the secret.
     SECRETS_FILE=$(mktemp)
     # The secrets file holds the cleartext client secret: remove it on every
     # exit path — a failed jq or deploy, an abort, a signal — not just the
     # happy one.
     trap 'rm -f "$SECRETS_FILE"' EXIT
     trap 'exit 130' INT
     trap 'exit 143' TERM
     jq -n --arg v "$CONFIDENCE_CLIENT_SECRET" '{"CONFIDENCE_CLIENT_SECRET": $v}' > "$SECRETS_FILE"
     wrangler deploy "${WRANGLER_DEPLOY_ARGS_ARRAY[@]}" --secrets-file "$SECRETS_FILE" --no-bundle
     rm -f "$SECRETS_FILE"
     trap - EXIT INT TERM

     if [ -n "$SET_SECRET_AFTER_DEPLOY" ] && [ -n "$RESOLVE_TOKEN_ENCRYPTION_KEY" ]; then
         # Best effort: on failure the worker keeps the secret it already
         # has, so warn and continue rather than failing the deploy.
         if ! store_worker_secret "RESOLVE_TOKEN_ENCRYPTION_KEY" "$RESOLVE_TOKEN_ENCRYPTION_KEY"; then
             echo "   The key is embedded in the worker binary for this deployment."
             echo "   To persist across deploys, set RESOLVE_TOKEN_ENCRYPTION_KEY explicitly."
         fi
     fi
else
     echo "NO_DEPLOY is set, skipping deploy"
fi
