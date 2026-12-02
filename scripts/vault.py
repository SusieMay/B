#!/usr/bin/env python3
"""Szyfrowanie plików danych hasłem (AES-256-GCM, klucz z PBKDF2-HMAC-SHA256).

Format „koperty” jest zgodny z WebCrypto – identycznie szyfruje i odszyfrowuje app.js.

Użycie z linii poleceń (hasło z PORTFOLIO_PASSWORD lub pytanie interaktywne):
  python scripts/vault.py decrypt data/deposits.enc.json            # wypisz JSON
  python scripts/vault.py decrypt data/deposits.enc.json -o dep.json
  python scripts/vault.py encrypt dep.json --kind deposits -o data/deposits.enc.json
"""

from __future__ import annotations

import argparse
import base64
import getpass
import hashlib
import json
import os
import sys
from pathlib import Path
from typing import Any

from Crypto.Cipher import AES

FORMAT = "btc95-vault"
VERSION = 1
ITERATIONS = 600_000
TAG_BYTES = 16


class VaultError(ValueError):
    pass


def _aad(kind: str) -> bytes:
    # Wiąże szyfrogram z rodzajem pliku – nie da się podmienić np. portfolio na deposits.
    return f"{FORMAT}:v{VERSION}:{kind}".encode("utf-8")


def _key(password: str, salt: bytes, iterations: int) -> bytes:
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations, dklen=32)


def is_envelope(obj: Any) -> bool:
    return isinstance(obj, dict) and obj.get("format") == FORMAT


def encrypt(data: Any, password: str, kind: str, meta: dict | None = None) -> dict:
    if not password:
        raise VaultError("Puste hasło szyfrowania.")
    plaintext = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    salt, iv = os.urandom(16), os.urandom(12)
    cipher = AES.new(_key(password, salt, ITERATIONS), AES.MODE_GCM, nonce=iv)
    cipher.update(_aad(kind))
    ciphertext, tag = cipher.encrypt_and_digest(plaintext)
    envelope = {
        "format": FORMAT,
        "version": VERSION,
        "kind": kind,
        "kdf": {"name": "PBKDF2", "hash": "SHA-256", "iterations": ITERATIONS,
                "salt": base64.b64encode(salt).decode("ascii")},
        "cipher": {"name": "AES-GCM", "iv": base64.b64encode(iv).decode("ascii")},
        "ciphertext": base64.b64encode(ciphertext + tag).decode("ascii"),
    }
    if meta:
        envelope["meta"] = meta
    return envelope


def decrypt(envelope: Any, password: str, kind: str | None = None) -> Any:
    if not is_envelope(envelope):
        raise VaultError("To nie jest zaszyfrowany plik btc95-vault.")
    if kind and envelope.get("kind") != kind:
        raise VaultError(f"Oczekiwano pliku typu '{kind}', a jest '{envelope.get('kind')}'.")
    try:
        kdf, params = envelope["kdf"], envelope["cipher"]
        salt = base64.b64decode(kdf["salt"])
        iv = base64.b64decode(params["iv"])
        raw = base64.b64decode(envelope["ciphertext"])
        cipher = AES.new(_key(password, salt, int(kdf["iterations"])), AES.MODE_GCM, nonce=iv)
        cipher.update(_aad(envelope["kind"]))
        plaintext = cipher.decrypt_and_verify(raw[:-TAG_BYTES], raw[-TAG_BYTES:])
    except (KeyError, TypeError, ValueError):
        plaintext = None
    if plaintext is None:
        raise VaultError("Nieprawidłowe hasło lub uszkodzony plik zaszyfrowany.")
    return json.loads(plaintext.decode("utf-8"))


def _password() -> str:
    return os.environ.get("PORTFOLIO_PASSWORD") or getpass.getpass("Hasło portfela: ")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Szyfrowanie plików danych BTC Portfolio Manager 95.")
    sub = parser.add_subparsers(dest="command", required=True)
    dec = sub.add_parser("decrypt", help="odszyfruj plik .enc.json")
    dec.add_argument("file", type=Path)
    dec.add_argument("-o", "--output", type=Path)
    enc = sub.add_parser("encrypt", help="zaszyfruj plik JSON")
    enc.add_argument("file", type=Path)
    enc.add_argument("--kind", required=True, choices=["deposits", "portfolio", "price_cache"])
    enc.add_argument("-o", "--output", type=Path, required=True)
    args = parser.parse_args(argv)

    try:
        source = json.loads(args.file.read_text(encoding="utf-8"))
        if args.command == "decrypt":
            text = json.dumps(decrypt(source, _password()), ensure_ascii=False, indent=2) + "\n"
        else:
            text = json.dumps(encrypt(source, _password(), args.kind), indent=2) + "\n"
    except (OSError, json.JSONDecodeError, VaultError) as exc:
        print(f"BŁĄD: {exc}", file=sys.stderr)
        return 1
    if args.output:
        args.output.write_text(text, encoding="utf-8", newline="\n")
    else:
        sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
