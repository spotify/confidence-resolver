"""Provider configuration."""

import enum
import logging
from dataclasses import dataclass
from typing import Optional

import httpx

from confidence.materialization import MaterializationStore


class ExposureMode(enum.Enum):
    """How flag exposure (the apply event) is reported."""

    DEDUPLICATED = "deduplicated"
    ALL = "all"
    NONE = "none"


@dataclass(frozen=True)
class ProviderConfig:
    """Options for ConfidenceProvider. Durations are in seconds."""

    # Stores sticky assignments and materialized segments. Optional: flags that need
    # materializations then resolve with a general error.
    materialization_store: Optional[MaterializationStore] = None
    # Uses Confidence's hosted store. Mutually exclusive with materialization_store.
    use_remote_materialization_store: bool = False
    # Caps the module's linear memory.
    max_memory_bytes: int = 64 * 1024 * 1024
    state_poll_interval: float = 10.0
    initialization_timeout: float = 60.0
    exposure_mode: ExposureMode = ExposureMode.DEDUPLICATED
    # Shared by every request to Confidence. Defaults to an httpx.Client the provider owns.
    http_client: Optional[httpx.Client] = None
    # Defaults to logging.getLogger("confidence").
    logger: Optional[logging.Logger] = None

    # Test-only overrides.
    _cdn_url: Optional[str] = None
    _register_url: Optional[str] = None
    _ingest_url: Optional[str] = None
    _remote_store_url: Optional[str] = None
    _flush_interval: Optional[float] = None
    _retry_interval: Optional[float] = None
