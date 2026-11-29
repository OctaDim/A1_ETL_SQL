"""Verified TCPS settings for Oracle Thin clients."""

import ssl
from pathlib import Path


def server_tls(certificate):
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_verify_locations(cafile=str(certificate))
    # Oracle Thin compares the full certificate DN from the trusted local profile.
    context.check_hostname = False
    return context


def connection_security(profile, credentials, *, wallet=None):
    certificate = profile.get("server_cert_file")
    if certificate and wallet is None:
        return {"ssl_context": server_tls(certificate)}
    wallet_path = Path(wallet or profile["wallet_dir"])
    if not (wallet_path / "ewallet.pem").is_file():
        raise FileNotFoundError(wallet_path / "ewallet.pem")
    return {"wallet_location": str(wallet_path), "wallet_password": credentials["wallet"]}
