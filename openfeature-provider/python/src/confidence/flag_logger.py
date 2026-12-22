"""Flag logger implementations for Confidence OpenFeature provider.

This module provides flag logging functionality to send flag assignment events
to the Confidence backend via gRPC or HTTP.
"""

import json
import logging
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from typing import List, Optional, Protocol, runtime_checkable

import grpc
import httpx

from confidence.proto.confidence.flags.resolver.v1 import (
    internal_api_pb2,
    internal_api_pb2_grpc,
)
from confidence.proto.confidence.flags.admin.v1.resolver_pb2 import (
    LOG_DESTINATION_CLOUDFLARE,
    LOG_DESTINATION_SPOTIFY_EDGE,
)

logger = logging.getLogger(__name__)

# gRPC target for the Confidence edge service
GRPC_TARGET = "edge-grpc.spotify.com:443"

# HTTP endpoint for the Cloudflare flag log ingestor
CLOUDFLARE_INGEST_URL = (
    "https://epx-flags-logs.experimentation-platform.workers.dev/v1/flagLogs:ingest"
)

# The Cloudflare ingest gets the same retry budget as the gRPC edge path.
INGEST_MAX_ATTEMPTS = 3
INGEST_BASE_BACKOFF_SECONDS = 0.2
INGEST_ATTEMPT_TIMEOUT = 5.0


class _RetryableIngestError(Exception):
    """Marks an ingest failure a retry might fix: transport problems and 429/5xx answers."""


_RETRY_SERVICE_CONFIG = json.dumps(
    {
        "methodConfig": [
            {
                "name": [
                    {
                        "service": "confidence.flags.resolver.v1.InternalFlagLoggerService"
                    }
                ],
                "retryPolicy": {
                    "maxAttempts": 3,
                    "initialBackoff": "1s",
                    "maxBackoff": "10s",
                    "backoffMultiplier": 2.0,
                    "retryableStatusCodes": ["UNAVAILABLE"],
                },
            }
        ]
    }
)


def _has_payload(request: internal_api_pb2.WriteFlagLogsRequest) -> bool:
    """Whether a request carries anything worth sending.

    Beyond the flag/resolve record lists this also considers ``telemetry_data``:
    a full WASM flush can legitimately contain only telemetry, and the provider
    drains its flush/event counters into that field before writing. Ignoring it
    silently discards those counters whenever there are no flag or resolve
    records.

    An all-default ``telemetry_data`` is treated as empty, so merely touching
    the submessage does not keep an otherwise-empty request alive.
    """
    if (
        len(request.flag_assigned) > 0
        or len(request.client_resolve_info) > 0
        or len(request.flag_resolve_info) > 0
    ):
        return True
    return request.HasField("telemetry_data") and request.telemetry_data.ByteSize() > 0


@runtime_checkable
class FlagLogger(Protocol):
    """Protocol for flag logging."""

    def write(self, request_bytes: bytes) -> Optional["Future[bool]"]:
        """Write flag logs asynchronously.

        Args:
            request_bytes: Serialized WriteFlagLogsRequest proto bytes.

        Returns:
            A future resolving to ``True`` when the request was delivered and
            ``False`` when delivery failed, or ``None`` when no delivery was
            attempted (empty/skipped request, or a logger that drops writes).
            Callers use this to attribute flush success to the actual delivery
            rather than to the enqueue.
        """
        ...

    def shutdown(self) -> None:
        """Shutdown the logger and wait for pending writes to complete."""
        ...


class GrpcFlagLogger:
    """gRPC-based flag logger that sends flag logs to the Confidence backend.

    Writes are performed asynchronously using a thread pool. The logger
    skips empty requests (no flag_assigned, client_resolve_info, or flag_resolve_info).
    """

    def __init__(
        self,
        client_secret: str,
        channel: Optional[grpc.Channel] = None,
    ) -> None:
        """Initialize the gRPC flag logger.

        Args:
            client_secret: The Confidence client secret for authentication.
            channel: Optional gRPC channel for testing. If not provided,
                    a secure channel to GRPC_TARGET will be created.
        """
        self._client_secret = client_secret
        self._executor = ThreadPoolExecutor(max_workers=2)
        self._stats_lock = threading.Lock()
        self._attempts = 0
        self._failures = 0

        if channel is not None:
            self._channel = channel
            self._owns_channel = False
        else:
            self._channel = grpc.secure_channel(
                GRPC_TARGET,
                grpc.ssl_channel_credentials(),
                options=[("grpc.service_config", _RETRY_SERVICE_CONFIG)],
            )
            self._owns_channel = True

        self._stub = internal_api_pb2_grpc.InternalFlagLoggerServiceStub(self._channel)

    def write(self, request_bytes: bytes) -> Optional["Future[bool]"]:
        """Write flag logs asynchronously.

        Skips empty requests (no data).

        Args:
            request_bytes: Serialized WriteFlagLogsRequest proto bytes.

        Returns:
            A future resolving to the delivery outcome, or ``None`` if nothing
            was submitted.
        """
        # Skip empty bytes
        if not request_bytes:
            logger.debug("Skipping empty flag log request (empty bytes)")
            return None

        # Parse the request to check if it has any data
        try:
            request = internal_api_pb2.WriteFlagLogsRequest()
            request.ParseFromString(request_bytes)
        except Exception as e:
            logger.error("Failed to parse WriteFlagLogsRequest: %s", e)
            return None

        if not _has_payload(request):
            logger.debug("Skipping empty flag log request (no data)")
            return None

        # Submit async write; the future carries the delivery outcome
        return self._executor.submit(self._send_request, request)

    def _send_request(self, request: internal_api_pb2.WriteFlagLogsRequest) -> bool:
        """Send the request to the backend (runs in thread pool).

        Args:
            request: The WriteFlagLogsRequest to send.

        Returns:
            ``True`` when the request was delivered, ``False`` on failure.
        """
        failed = False
        try:
            metadata = [("authorization", f"ClientSecret {self._client_secret}")]
            self._stub.ClientWriteFlagLogs(request, metadata=metadata, timeout=30.0)
            logger.debug(
                "Successfully sent flag log with %d assigned, "
                "%d client_resolve_info, %d flag_resolve_info",
                len(request.flag_assigned),
                len(request.client_resolve_info),
                len(request.flag_resolve_info),
            )
        except Exception:
            failed = True

        with self._stats_lock:
            if failed:
                self._failures += 1
            self._attempts += 1
            if self._attempts % 10 == 0:
                if self._failures > 0:
                    logger.warning("Flag log write failures: %d/10", self._failures)
                self._failures = 0

        return not failed

    def shutdown(self) -> None:
        """Shutdown the logger and wait for pending writes to complete."""
        self._executor.shutdown(wait=True)
        if self._owns_channel:
            self._channel.close()


class HttpFlagLogger:
    """HTTP-based flag logger that sends flag logs to the Cloudflare ingestor.

    Wraps WriteFlagLogsRequest in an IngestFlagLogsRequest with the account ID,
    serializes as protobuf, and POSTs to the Cloudflare endpoint.

    Writes are performed asynchronously using a thread pool.
    """

    def __init__(
        self,
        client_secret: str,
        account_id: str,
        http_client: Optional[httpx.Client] = None,
    ) -> None:
        """Initialize the HTTP flag logger.

        Args:
            client_secret: The Confidence client secret for authentication.
            account_id: The account ID to include in IngestFlagLogsRequest.
            http_client: Optional httpx.Client for custom HTTP configuration or testing.
        """
        self._client_secret = client_secret
        self._account_id = account_id
        self._executor = ThreadPoolExecutor(max_workers=2)
        self._stats_lock = threading.Lock()
        self._attempts = 0
        self._failures = 0

        if http_client is not None:
            self._http_client = http_client
            self._owns_client = False
        else:
            self._http_client = httpx.Client(timeout=30.0)
            self._owns_client = True

    def set_account_id(self, account_id: str) -> None:
        """Update the account ID used in IngestFlagLogsRequest.

        Args:
            account_id: The new account ID.
        """
        self._account_id = account_id

    def write(self, request_bytes: bytes) -> Optional["Future[bool]"]:
        """Write flag logs asynchronously via HTTP.

        Skips empty requests (no data).

        Args:
            request_bytes: Serialized WriteFlagLogsRequest proto bytes.

        Returns:
            A future resolving to the delivery outcome, or ``None`` if nothing
            was submitted.
        """
        if not request_bytes:
            logger.debug("Skipping empty flag log request (empty bytes)")
            return None

        try:
            request = internal_api_pb2.WriteFlagLogsRequest()
            request.ParseFromString(request_bytes)
        except Exception as e:
            logger.error("Failed to parse WriteFlagLogsRequest: %s", e)
            return None

        if not _has_payload(request):
            logger.debug("Skipping empty flag log request (no data)")
            return None

        return self._executor.submit(self._send_request, request)

    def _send_request(self, request: internal_api_pb2.WriteFlagLogsRequest) -> bool:
        """Send the request via HTTP POST (runs in thread pool).

        Args:
            request: The WriteFlagLogsRequest to send.

        Returns:
            ``True`` when the request was delivered, ``False`` on failure.
        """
        failed = False
        try:
            ingest_request = internal_api_pb2.IngestFlagLogsRequest()
            ingest_request.account_id = self._account_id
            ingest_request.batch.CopyFrom(request)

            body = ingest_request.SerializeToString()
            headers = {
                "Authorization": f"ClientSecret {self._client_secret}",
                "Content-Type": "application/protobuf",
            }
            response = self._http_client.post(
                CLOUDFLARE_INGEST_URL,
                content=body,
                headers=headers,
            )
            if response.status_code >= 400:
                logger.warning(
                    "Cloudflare flag log ingest returned HTTP %d",
                    response.status_code,
                )
                failed = True
            else:
                logger.debug(
                    "Successfully sent flag log via HTTP with %d assigned, "
                    "%d client_resolve_info, %d flag_resolve_info",
                    len(request.flag_assigned),
                    len(request.client_resolve_info),
                    len(request.flag_resolve_info),
                )
        except Exception:
            failed = True

        with self._stats_lock:
            if failed:
                self._failures += 1
            self._attempts += 1
            if self._attempts % 10 == 0:
                if self._failures > 0:
                    logger.warning(
                        "HTTP flag log write failures: %d/10", self._failures
                    )
                self._failures = 0

        return not failed

    def shutdown(self) -> None:
        """Shutdown the logger and wait for pending writes to complete."""
        self._executor.shutdown(wait=True)
        if self._owns_client:
            self._http_client.close()


class MultiDestinationFlagLogger:
    """Flag logger that routes logs with primary/fallback destinations.

    Sends inline (not via child loggers' thread pools) so that failures
    propagate and the fallback path actually triggers.
    """

    def __init__(
        self,
        client_secret: str,
        account_id: str,
        log_destinations: List[int],
        grpc_channel: Optional[grpc.Channel] = None,
        http_client: Optional[httpx.Client] = None,
    ) -> None:
        self._client_secret = client_secret
        self._account_id = account_id
        self._destinations = list(log_destinations)
        self._executor = ThreadPoolExecutor(max_workers=2)
        self._stats_lock = threading.Lock()
        self._attempts = 0
        self._failures = 0

        if grpc_channel is not None:
            self._grpc_channel = grpc_channel
            self._owns_channel = False
        else:
            self._grpc_channel = grpc.secure_channel(
                GRPC_TARGET,
                grpc.ssl_channel_credentials(),
                options=[("grpc.service_config", _RETRY_SERVICE_CONFIG)],
            )
            self._owns_channel = True
        self._grpc_stub = internal_api_pb2_grpc.InternalFlagLoggerServiceStub(
            self._grpc_channel
        )

        if http_client is not None:
            self._http_client = http_client
            self._owns_http_client = False
        else:
            self._http_client = httpx.Client(timeout=30.0)
            self._owns_http_client = True

    def write(self, request_bytes: bytes) -> Optional["Future[bool]"]:
        if not request_bytes:
            return None
        try:
            request = internal_api_pb2.WriteFlagLogsRequest()
            request.ParseFromString(request_bytes)
        except Exception as e:
            logger.error("Failed to parse WriteFlagLogsRequest: %s", e)
            return None
        if not _has_payload(request):
            return None
        return self._executor.submit(self._send_with_failover, request)

    def _send_with_failover(
        self, request: internal_api_pb2.WriteFlagLogsRequest
    ) -> bool:
        """Send with a fixed delivery policy: Spotify Edge first, then Cloudflare.

        The CDN state's log destinations do not change this order. Returns
        ``True`` when some destination accepted the request, ``False`` when
        every attempt failed.
        """
        delivered = False
        try:
            self._send_to_destination(LOG_DESTINATION_SPOTIFY_EDGE, request)
            delivered = True
        except Exception as e:
            logger.warning(
                "Primary flag log destination failed (%s), trying fallback", e
            )
            try:
                self._send_to_destination(LOG_DESTINATION_CLOUDFLARE, request)
                delivered = True
            except Exception as fallback_error:
                logger.warning(
                    "Fallback flag log destination also failed: %s",
                    fallback_error,
                )
                self._record_failure()
        finally:
            self._record_attempt()
        return delivered

    def _send_to_destination(
        self, dest: int, request: internal_api_pb2.WriteFlagLogsRequest
    ) -> None:
        if dest == LOG_DESTINATION_CLOUDFLARE:
            self._send_to_cloudflare(request)
        else:
            self._send_to_edge(request)

    def _send_to_edge(self, request: internal_api_pb2.WriteFlagLogsRequest) -> None:
        metadata = [("authorization", f"ClientSecret {self._client_secret}")]
        self._grpc_stub.ClientWriteFlagLogs(request, metadata=metadata, timeout=30.0)

    def _send_to_cloudflare(
        self, request: internal_api_pb2.WriteFlagLogsRequest
    ) -> None:
        ingest = internal_api_pb2.IngestFlagLogsRequest()
        ingest.account_id = self._account_id
        ingest.batch.CopyFrom(request)
        body = ingest.SerializeToString()
        last: Exception | None = None
        for attempt in range(INGEST_MAX_ATTEMPTS):
            if attempt:
                time.sleep(INGEST_BASE_BACKOFF_SECONDS * (2 ** (attempt - 1)))
            try:
                self._post_to_cloudflare(body)
                return
            except _RetryableIngestError as e:
                last = e
        raise RuntimeError(
            f"Cloudflare ingest failed after {INGEST_MAX_ATTEMPTS} attempts"
        ) from last

    def _post_to_cloudflare(self, body: bytes) -> None:
        try:
            response = self._http_client.post(
                CLOUDFLARE_INGEST_URL,
                content=body,
                headers={
                    "Authorization": f"ClientSecret {self._client_secret}",
                    "Content-Type": "application/protobuf",
                },
                timeout=INGEST_ATTEMPT_TIMEOUT,
            )
        except httpx.HTTPError as e:
            # Transport problems (DNS, connect, TLS) may succeed on a retry.
            raise _RetryableIngestError(
                f"Cloudflare ingest transport error: {type(e).__name__}"
            ) from e
        if response.status_code == 429 or response.status_code >= 500:
            raise _RetryableIngestError(
                f"Cloudflare ingest returned HTTP {response.status_code}"
            )
        if not response.is_success:
            # 3xx included: the default client does not follow redirects, so a
            # redirect answer means the batch was not accepted.
            raise RuntimeError(
                f"Cloudflare ingest returned HTTP {response.status_code}"
            )

    def _record_failure(self) -> None:
        with self._stats_lock:
            self._failures += 1

    def _record_attempt(self) -> None:
        with self._stats_lock:
            self._attempts += 1
            if self._attempts % 10 == 0 and self._failures > 0:
                logger.warning("Flag log write failures: %d/10", self._failures)
                self._failures = 0

    def update_destinations(self, destinations: List[int]) -> None:
        self._destinations = list(destinations)

    def set_account_id(self, account_id: str) -> None:
        self._account_id = account_id

    def shutdown(self) -> None:
        self._executor.shutdown(wait=True)
        if self._owns_channel:
            self._grpc_channel.close()
        if self._owns_http_client:
            self._http_client.close()


class NoOpFlagLogger:
    """A no-op flag logger that drops all requests.

    Useful for testing or when flag logging should be disabled.
    """

    def write(self, request_bytes: bytes) -> Optional["Future[bool]"]:
        """Drop the request (do nothing).

        Args:
            request_bytes: Ignored.

        Returns:
            ``None`` — no delivery is attempted, so there is no outcome to
            report.
        """
        return None

    def shutdown(self) -> None:
        """Do nothing (no resources to clean up)."""
        pass
