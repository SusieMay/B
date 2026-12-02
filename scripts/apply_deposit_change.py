#!/usr/bin/env python3
"""Stosuje zaszyfrowaną zmianę rejestru wpłat przesłaną ze strony jako zgłoszenie (GitHub Issue).

Treść zgłoszenia (ISSUE_BODY) zawiera kopertę btc95-vault typu "deposit-change",
zaszyfrowaną w przeglądarce hasłem portfela. Odszyfrowanie hasłem z sekretu
PORTFOLIO_PASSWORD jest jednocześnie dowodem, że zmianę przygotował właściciel hasła.

W razie błędu komunikat (bez kwot i dat) trafia do pliku APPLY_ERROR_FILE,
skąd workflow publikuje go jako komentarz w zgłoszeniu.
"""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path
from typing import Any

import update_portfolio as up
import vault

KIND = "deposit-change"
OPERATIONS = ("add", "edit", "delete")
BLOCK_RE = re.compile(r"```(?:json)?\s*(\{.*?\})\s*```", re.S)


def extract_envelope(body: str) -> dict:
    for match in BLOCK_RE.finditer(body or ""):
        try:
            obj = json.loads(match.group(1))
        except ValueError:
            continue
        if vault.is_envelope(obj):
            return obj
    raise ValueError("Zgłoszenie nie zawiera zaszyfrowanej zmiany rejestru wpłat.")


def to_deposit(item: Any, label: str) -> up.Deposit:
    try:
        return up.parse_deposits([item])[0]
    except (ValueError, TypeError, IndexError):
        raise ValueError(f"Nieprawidłowy wpis w zmianie ({label}).") from None


def key(d: up.Deposit) -> tuple:
    return d.date, round(d.eur, 2), round(d.pln, 2), d.note


def apply_change(deposits: list[up.Deposit], change: Any) -> list[up.Deposit]:
    op = change.get("op") if isinstance(change, dict) else None
    if op not in OPERATIONS:
        raise ValueError("Nieznany rodzaj zmiany rejestru wpłat.")
    result = list(deposits)
    if op != "add":
        original = key(to_deposit(change.get("original"), "oryginał"))
        index = next((i for i, d in enumerate(result) if key(d) == original), None)
        if index is None:
            raise ValueError("Nie znaleziono wpisu do zmiany – rejestr mógł zostać zmieniony w międzyczasie.")
        del result[index]
    if op != "delete":
        result.append(to_deposit(change.get("entry"), "nowy wpis"))
    return sorted(result, key=lambda d: d.date)


def main() -> int:
    error_file = os.environ.get("APPLY_ERROR_FILE")
    try:
        store = up.DataStore(os.environ.get("PORTFOLIO_PASSWORD", ""))
        if not store.encrypted:
            raise RuntimeError("Brak sekretu PORTFOLIO_PASSWORD – zmiany ze strony wymagają trybu szyfrowanego.")
        change = vault.decrypt(extract_envelope(os.environ.get("ISSUE_BODY", "")), store.password, KIND)
        raw = store.load(up.DEPOSITS_FILE, up.DEPOSITS_ENC_FILE, "deposits")
        deposits = apply_change(up.parse_deposits(raw), change)
        store.save(up.serialize_deposits(deposits), up.DEPOSITS_FILE, up.DEPOSITS_ENC_FILE, "deposits")
        up.log(f"Rejestr wpłat: zastosowano zmianę ({change['op']}), liczba wpisów: {len(deposits)}")
        return 0
    except Exception as exc:  # noqa: BLE001 – każdy błąd ma trafić do zgłoszenia
        message = up.scrub(str(exc)) or type(exc).__name__
        up.log(f"BŁĄD: {message}")
        if error_file:
            Path(error_file).write_text(message, encoding="utf-8")
        return 1


if __name__ == "__main__":
    sys.exit(main())
