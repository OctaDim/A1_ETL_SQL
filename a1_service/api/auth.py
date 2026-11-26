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


def local_tokens(path):
    if path.is_symlink() or path.stat().st_mode & 0o077:
        raise ValueError
    values = json.loads(path.read_text(encoding="utf-8"))
    return [
        {"partner_id": "local-demo", "token_sha256": hashlib.sha256(values[key].encode()).hexdigest(),
         "permissions": [permission]}
        for key, permission in (("partner_upload_token", "upload"), ("partner_read_token", "read"))
    ]


def load_credentials():
    prepared = os.environ.get("A1_API_TOKENS_FILE")
    location = prepared or os.environ.get("A1_API_AUTH_FILE")
    if not location:
        return {}
    path = Path(location)
    try:
        if path.stat().st_mode & 0o077:
            raise ValueError
        data = local_tokens(path) if prepared else json.loads(path.read_text(encoding="utf-8"))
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
    except (OSError, AttributeError, TypeError, KeyError, ValueError):
        raise RuntimeError("Invalid private API token configuration") from None


def partner_for(request, permission):
    scheme, token = get_authorization_scheme_param(request.headers.get("authorization"))
    if scheme.lower() == "bearer" and token and len(token) <= 256:
        candidate = hashlib.sha256(token.encode()).hexdigest()
        for digest, (partner, permissions) in request.app.state.credentials.items():
            if hmac.compare_digest(digest, candidate):
                if permission not in permissions:
                    raise HTTPException(403, "Permission required")
                expected = request.headers.get("x-a1-expected-partner")
                if expected is not None:
                    if expected != partner:
                        raise HTTPException(403, "Partner scope mismatch")
                    request.state.verified_partner = partner
                return partner
    raise HTTPException(401, "Partner credential required", headers={"WWW-Authenticate": "Bearer"})
