"""Single import seam to the scanner platform's safety primitives.

The runner never re-implements SSRF classification, process-tree isolation or redaction:
it imports them from ``backend/`` (copied verbatim into the image). Only light modules are
imported (ssrf -> config -> pydantic-settings/httpx; process_safety -> psutil;
dash_push -> httpx; tls_health -> cryptography); no database or ORM is loaded.
"""

from __future__ import annotations

import sys
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[2]
if (_ROOT / "backend").is_dir() and str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from backend.app.core.ssrf import SSRFProtector, SSRFValidationError  # noqa: E402
from backend.app.core.process_safety import ProcessSafetyManager, process_safety  # noqa: E402
from backend.app.integrations.dash_push import redact  # noqa: E402
from backend.app.engines import tls_health  # noqa: E402

__all__ = ["SSRFProtector", "SSRFValidationError", "ProcessSafetyManager", "process_safety",
           "redact", "tls_health"]
