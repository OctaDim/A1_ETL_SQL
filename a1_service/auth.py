"""Resolve a server-owned partner ID from private upload or reader credentials."""

import hashlib
import hmac
import json
import os
import re
from pathlib import Path

from fastapi import HTTPException
from fastapi.security.utils import get_authorization_scheme_param

PARTNER = re.compile(r"[a-zA-Z0-9_-]{1,64}")
DIGEST = re.compile(r"[a-f0-9]{64}")


def load_credentials():
    location = os.environ.get("A1_API_AUTH_FILE")
    if not location:
        return {}
    path = Path(location)
    try:
        if path.stat().st_mode & 0o077:
            raise ValueError
        data = json.loads(path.read_text(encoding="utf-8"))
        credentials = {}
        for entry in data:
            partner = entry["partner_id"]
            digest = entry["token_sha256"]
            permissions = frozenset(entry["permissions"])
            if (not PARTNER.fullmatch(partner) or not DIGEST.fullmatch(digest)
                    or not permissions or permissions - {"upload", "read"} or digest in credentials):
                raise ValueError
            credentials[digest] = (partner, permissions)
        return credentials
    except (OSError, TypeError, KeyError, ValueError):
        raise RuntimeError("Invalid private API token configuration") from None


def partner_for(request, permission):
    scheme, token = get_authorization_scheme_param(request.headers.get("authorization"))
    if scheme.lower() == "bearer" and token and len(token) <= 256:
        candidate = hashlib.sha256(token.encode()).hexdigest()
        for digest, (partner, permissions) in request.app.state.credentials.items():
            if hmac.compare_digest(digest, candidate):
                if permission not in permissions:
                    raise HTTPException(403, "Permission required")
                return partner
    raise HTTPException(401, "Partner credential required", headers={"WWW-Authenticate": "Bearer"})
