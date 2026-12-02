#!/usr/bin/env python3
"""BTC Portfolio Manager 95 – dzienny aktualizator portfela watch-only (BIP-84 / zpub).

Przebieg:
  1. wyprowadzenie adresów z klucza BTC_ZPUB (m/84'/0'/0', łańcuch 0 i 1, gap limit 20),
  2. pobranie sald i transakcji z mempool.space,
  3. wycena w EUR/PLN (CoinGecko, fallback: Kraken / Bitstamp + kurs EUR/PLN z NBP),
  4. wyliczenie PnL względem rejestru wpłat (data/deposits.json lub data/deposits.enc.json),
  5. zapis zanonimizowanego wyniku do data/portfolio.json (+ data/portfolio.js).

Prywatność: klucz, adresy i identyfikatory transakcji istnieją wyłącznie w pamięci
procesu. Nie trafiają do plików wynikowych ani do logów – wszystkie komunikaty
przechodzą przez scrub(), a zapis blokuje assert_no_leaks().
Gdy ustawiono PORTFOLIO_PASSWORD, wpłaty, wynik i cache cen są zapisywane wyłącznie
w postaci zaszyfrowanej (scripts/vault.py), a jawne deposits.json jest migrowane i usuwane.

Użycie:
  BTC_ZPUB=zpub... [PORTFOLIO_PASSWORD=...] python scripts/update_portfolio.py
  python scripts/update_portfolio.py --demo     # dane syntetyczne, bez klucza i sieci
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
import re
import sys
import time
import traceback
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

import requests

import vault

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
DEPOSITS_FILE = DATA_DIR / "deposits.json"
DEPOSITS_ENC_FILE = DATA_DIR / "deposits.enc.json"
PORTFOLIO_FILE = DATA_DIR / "portfolio.json"
PORTFOLIO_JS_FILE = DATA_DIR / "portfolio.js"
PRICE_CACHE_FILE = DATA_DIR / "price_cache.json"
PRICE_CACHE_ENC_FILE = DATA_DIR / "price_cache.enc.json"
MIN_PASSWORD_LENGTH = 12

MEMPOOL_API = os.environ.get("MEMPOOL_API", "https://mempool.space/api").rstrip("/")
COINGECKO_API = "https://api.coingecko.com/api/v3"
KRAKEN_API = "https://api.kraken.com/0/public"
BITSTAMP_API = "https://www.bitstamp.net/api/v2"
NBP_API = "https://api.nbp.pl/api"

GAP_LIMIT = 20
MAX_ADDRESSES_PER_CHAIN = 5000
REQUEST_DELAY = 0.35
MEMPOOL_FALLBACK_API = "https://blockstream.info/api"
SATS_PER_BTC = 100_000_000
# Okno dopasowania transakcji przychodzącej do wpłaty z deposits.json:
# transakcja może pojawić się do N dni przed datą wpłaty i do M dni po niej.
DEPOSIT_MATCH_DAYS_BEFORE = 3
DEPOSIT_MATCH_DAYS_AFTER = int(os.environ.get("DEPOSIT_MATCH_DAYS", "31"))
SCHEMA_VERSION = 1
UTC = dt.timezone.utc


# --------------------------------------------------------------------------- #
# Logowanie bez wycieków
# --------------------------------------------------------------------------- #

_PUBKEY_RE = re.compile(r"[xyzXYZtuvUV]pub[1-9A-HJ-NP-Za-km-z]{100,}")
_BECH32_RE = re.compile(r"\b(?:bc|tb)1[02-9ac-hj-np-z]{8,87}\b", re.IGNORECASE)
_LEGACY_ADDR_RE = re.compile(r"\b[13][1-9A-HJ-NP-Za-km-z]{25,34}\b")
_TXID_RE = re.compile(r"\b[0-9a-fA-F]{64}\b")
_FORBIDDEN_IN_OUTPUT = (_PUBKEY_RE, _BECH32_RE, _TXID_RE)


def scrub(text: str) -> str:
    for pattern in (_PUBKEY_RE, _BECH32_RE, _LEGACY_ADDR_RE, _TXID_RE):
        text = pattern.sub("[ukryte]", text)
    return text


def log(message: Any) -> None:
    print(scrub(str(message)), flush=True)


def assert_no_leaks(text: str, sensitive: set[str]) -> None:
    if any(p.search(text) for p in _FORBIDDEN_IN_OUTPUT) or any(s and s in text for s in sensitive):
        raise RuntimeError(
            "Kontrola prywatności: wynik zawiera klucz, adres lub txid – zapis przerwany."
        )


# --------------------------------------------------------------------------- #
# HTTP
# --------------------------------------------------------------------------- #

class ApiError(RuntimeError):
    """Błąd zewnętrznego API. Komunikat nigdy nie zawiera URL-a (URL może zawierać adres)."""


_session = requests.Session()
_session.headers.update({
    "User-Agent": "btc-portfolio-manager-95/1.0 (+github-actions)",
    "Accept": "application/json",
})


def _retry_wait(attempt: int, retry_after: str | None) -> float:
    if retry_after:
        try:
            return min(120.0, max(1.0, float(retry_after)))
        except ValueError:
            pass
    return min(60.0, 5.0 * 2 ** attempt)


def http_json(url: str, label: str, *, params: dict | None = None, headers: dict | None = None,
              retries: int = 5, not_found_ok: bool = False) -> Any:
    error = "nieznany błąd"
    urls = [url]
    if url.startswith(MEMPOOL_API + "/"):
        urls.append(MEMPOOL_FALLBACK_API + url[len(MEMPOOL_API):])
    for attempt in range(retries + 1):
        request_url = urls[attempt % len(urls)]
        retry_after = None
        try:
            resp = _session.get(request_url, params=params, headers=headers, timeout=30)
        except requests.RequestException as exc:
            error = f"błąd sieci ({type(exc).__name__})"
        else:
            if resp.status_code == 200:
                try:
                    return resp.json()
                except ValueError:
                    error = "odpowiedź nie jest poprawnym JSON-em"
            elif resp.status_code == 404 and not_found_ok:
                return None
            else:
                error = f"HTTP {resp.status_code}"
                if resp.status_code != 429 and resp.status_code < 500:
                    break
                retry_after = resp.headers.get("Retry-After")
        if attempt < retries:
            wait = _retry_wait(attempt, retry_after)
            provider = "Blockstream" if request_url.startswith(MEMPOOL_FALLBACK_API) else "mempool.space"
            log(f"  [{label}] {provider}: {error} – ponowienie za {wait:.0f} s")
            time.sleep(wait)
    raise ApiError(f"{label}: {error}")


# --------------------------------------------------------------------------- #
# Klucz i skanowanie portfela
# --------------------------------------------------------------------------- #

_ZPUB_VERSION = bytes.fromhex("04b24746")


def load_account(raw_key: str):
    from bip_utils import Base58Decoder, Base58Encoder, Bip44Levels, Bip84, Bip84Coins

    key = raw_key.strip()
    account = None
    try:
        if key.startswith("xpub"):
            # Część portfeli eksportuje klucz konta BIP-84 z prefiksem xpub – zmieniamy tylko wersję.
            key = Base58Encoder.CheckEncode(_ZPUB_VERSION + Base58Decoder.CheckDecode(key)[4:])
        account = Bip84.FromExtendedKey(key, Bip84Coins.BITCOIN)
    except Exception:
        account = None
    if account is None or account.Level() != Bip44Levels.ACCOUNT:
        raise ValueError(
            "BTC_ZPUB nie jest poprawnym kluczem zpub konta BIP-84 (m/84'/0'/0', mainnet)."
        )
    return account


@dataclass
class ChainScan:
    name: str
    scanned: int = 0
    addresses: list[str] = field(default_factory=list)
    used: list[tuple[str, dict]] = field(default_factory=list)


def scan_chain(account, change, name: str) -> ChainScan:
    chain = account.Change(change)
    result = ChainScan(name)
    gap = index = 0
    while gap < GAP_LIMIT and index < MAX_ADDRESSES_PER_CHAIN:
        address = chain.AddressIndex(index).PublicKey().ToAddress()
        info = http_json(f"{MEMPOOL_API}/address/{address}", "mempool.space /address")
        time.sleep(REQUEST_DELAY)
        result.addresses.append(address)
        tx_count = info["chain_stats"]["tx_count"] + info["mempool_stats"]["tx_count"]
        if tx_count:
            result.used.append((address, info))
            gap = 0
        else:
            gap += 1
        index += 1
    result.scanned = index
    log(f"  łańcuch {name}: przeskanowano {index} adresów, używanych: {len(result.used)}")
    return result


def fetch_address_txs(address: str, info: dict) -> list[dict]:
    txs = http_json(f"{MEMPOOL_API}/address/{address}/txs", "mempool.space /address/txs") or []
    time.sleep(REQUEST_DELAY)
    seen = {t["txid"] for t in txs}
    confirmed = [t for t in txs if t.get("status", {}).get("confirmed")]
    expected = info["chain_stats"]["tx_count"]
    while confirmed and len(confirmed) < expected:
        page = http_json(
            f"{MEMPOOL_API}/address/{address}/txs/chain/{confirmed[-1]['txid']}",
            "mempool.space /address/txs/chain",
        ) or []
        time.sleep(REQUEST_DELAY)
        fresh = [t for t in page if t["txid"] not in seen and t.get("status", {}).get("confirmed")]
        if not fresh:
            break
        seen.update(t["txid"] for t in fresh)
        confirmed.extend(fresh)
        txs.extend(fresh)
    return txs


@dataclass
class WalletTx:
    date: dt.date
    confirmed: bool
    net_sat: int
    direction: str  # "in" | "out" | "self"
    height: int
    txid: str = ""
    deposits: list["Deposit"] = field(default_factory=list)


def summarize_tx(tx: dict, wallet: set[str], today: dt.date) -> WalletTx:
    outputs = tx.get("vout", [])
    received = sum(o.get("value", 0) for o in outputs if o.get("scriptpubkey_address") in wallet)
    sent = sum(
        (vin.get("prevout") or {}).get("value", 0)
        for vin in tx.get("vin", [])
        if (vin.get("prevout") or {}).get("scriptpubkey_address") in wallet
    )
    net = received - sent
    status = tx.get("status", {})
    confirmed = bool(status.get("confirmed"))
    block_time = status.get("block_time")
    date = dt.datetime.fromtimestamp(block_time, UTC).date() if confirmed and block_time else today

    if sent and all(o.get("scriptpubkey_address") in wallet for o in outputs):
        direction = "self"
    elif net > 0:
        direction = "in"
    elif net < 0:
        direction = "out"
    else:
        direction = "self"
    return WalletTx(date, confirmed, net, direction, status.get("block_height") or 10**9, str(tx.get("txid") or ""))


def compute_balance(used: list[tuple[str, dict]]) -> dict:
    confirmed = sum(i["chain_stats"]["funded_txo_sum"] - i["chain_stats"]["spent_txo_sum"] for _, i in used)
    unconfirmed = sum(i["mempool_stats"]["funded_txo_sum"] - i["mempool_stats"]["spent_txo_sum"] for _, i in used)
    return balance_dict(confirmed, unconfirmed)


def balance_dict(confirmed: int, unconfirmed: int) -> dict:
    total = confirmed + unconfirmed
    return {
        "confirmed_sat": confirmed,
        "unconfirmed_sat": unconfirmed,
        "total_sat": total,
        "confirmed_btc": sats_to_btc(confirmed),
        "unconfirmed_btc": sats_to_btc(unconfirmed),
        "total_btc": sats_to_btc(total),
    }


# --------------------------------------------------------------------------- #
# Ceny
# --------------------------------------------------------------------------- #

class PriceService:
    def __init__(self, cache: Any):
        self.cache: dict[str, dict] = dict(cache.get("prices", {})) if isinstance(cache, dict) else {}
        self.dirty = False
        self._coingecko_ok = True
        self._kraken_ohlc: dict[dt.date, float] | None = None
        self._nbp: dict[dt.date, float] = {}
        api_key = os.environ.get("COINGECKO_API_KEY", "").strip()
        self._cg_headers = {"x-cg-demo-api-key": api_key} if api_key else {}
        self._cg_delay = 1.0 if api_key else 3.0

    # ---- kurs bieżący ----

    def current(self, today: dt.date) -> dict:
        try:
            data = http_json(
                f"{COINGECKO_API}/simple/price", "CoinGecko /simple/price",
                params={"ids": "bitcoin", "vs_currencies": "eur,pln"}, headers=self._cg_headers,
            )
            btc = data["bitcoin"]
            return {"eur": float(btc["eur"]), "pln": float(btc["pln"]), "source": "CoinGecko"}
        except (ApiError, KeyError, TypeError, ValueError) as exc:
            log(f"  CoinGecko niedostępne ({exc}) – fallback Kraken/Bitstamp + NBP")

        eur, source = self._current_eur_fallback()
        rate = self.eur_pln(today)
        return {"eur": eur, "pln": eur * rate, "source": f"{source} + NBP (EUR/PLN)"}

    def _current_eur_fallback(self) -> tuple[float, str]:
        try:
            data = http_json(f"{KRAKEN_API}/Ticker", "Kraken /Ticker", params={"pair": "XBTEUR"})
            if not data.get("error"):
                return float(next(iter(data["result"].values()))["c"][0]), "Kraken"
        except (ApiError, KeyError, TypeError, ValueError, StopIteration) as exc:
            log(f"  Kraken niedostępny ({exc})")
        try:
            data = http_json(f"{BITSTAMP_API}/ticker/btceur/", "Bitstamp /ticker")
            return float(data["last"]), "Bitstamp"
        except (ApiError, KeyError, TypeError, ValueError) as exc:
            raise ApiError(f"Nie udało się pobrać kursu BTC z żadnego źródła ({exc})") from None

    def eur_pln(self, day: dt.date) -> float:
        """Średni kurs NBP z danego dnia lub ostatniego dnia roboczego przed nim."""
        if day not in self._nbp:
            # NBP zwraca maks. 93 dni w jednym zapytaniu – pobieramy cały blok wstecz od `day`.
            start = day - dt.timedelta(days=92)
            data = http_json(
                f"{NBP_API}/exchangerates/rates/a/eur/{start.isoformat()}/{day.isoformat()}/",
                "NBP kurs EUR", params={"format": "json"}, not_found_ok=True,
            )
            published = {
                dt.date.fromisoformat(r["effectiveDate"]): float(r["mid"])
                for r in (data or {}).get("rates") or []
            }
            if not published:
                raise ApiError("NBP: brak kursu EUR/PLN dla wskazanego okresu")
            last = None
            for offset in range((day - start).days + 1):
                current = start + dt.timedelta(days=offset)
                last = published.get(current, last)
                if last is not None:
                    self._nbp.setdefault(current, last)
        return self._nbp[day]

    # ---- kurs historyczny (dzień bloku) ----

    def historical(self, day: dt.date) -> dict | None:
        key = day.isoformat()
        if key in self.cache:
            return self.cache[key]
        price = self._historical_coingecko(day) or self._historical_fallback(day)
        if price:
            price = {"eur": r2(price["eur"]), "pln": r2(price["pln"]), "source": price["source"]}
            self.cache[key] = price
            self.dirty = True
        return price

    def _historical_coingecko(self, day: dt.date) -> dict | None:
        # Darmowe/demo API CoinGecko udostępnia historię tylko z ostatnich 365 dni.
        if not self._coingecko_ok or (dt.datetime.now(UTC).date() - day).days > 364:
            return None
        try:
            data = http_json(
                f"{COINGECKO_API}/coins/bitcoin/history", "CoinGecko /history",
                params={"date": day.strftime("%d-%m-%Y"), "localization": "false"},
                headers=self._cg_headers, retries=0,
            )
            current = data["market_data"]["current_price"]
            return {"eur": float(current["eur"]), "pln": float(current["pln"]), "source": "CoinGecko"}
        except ApiError as exc:
            if "429" in str(exc):
                self._coingecko_ok = False
                log("  CoinGecko: limit zapytań – pozostałe ceny historyczne z Kraken/Bitstamp")
            return None
        except (KeyError, TypeError, ValueError):
            return None
        finally:
            time.sleep(self._cg_delay)

    def _historical_fallback(self, day: dt.date) -> dict | None:
        eur, source = self._kraken_close(day), "Kraken"
        if eur is None:
            eur, source = self._bitstamp_close(day), "Bitstamp"
        if eur is None:
            return None
        try:
            rate = self.eur_pln(day)
        except ApiError as exc:
            log(f"  {exc}")
            return None
        return {"eur": eur, "pln": eur * rate, "source": f"{source} + NBP"}

    def _kraken_close(self, day: dt.date) -> float | None:
        if self._kraken_ohlc is None:
            self._kraken_ohlc = {}
            try:
                data = http_json(f"{KRAKEN_API}/OHLC", "Kraken /OHLC",
                                 params={"pair": "XBTEUR", "interval": 1440})
                rows = next(v for k, v in data["result"].items() if k != "last")
                self._kraken_ohlc = {
                    dt.datetime.fromtimestamp(int(r[0]), UTC).date(): float(r[4]) for r in rows
                }
            except (ApiError, KeyError, TypeError, ValueError, StopIteration) as exc:
                log(f"  Kraken OHLC niedostępne ({exc})")
        return self._kraken_ohlc.get(day)

    def _bitstamp_close(self, day: dt.date) -> float | None:
        start = int(dt.datetime(day.year, day.month, day.day, tzinfo=UTC).timestamp())
        try:
            data = http_json(f"{BITSTAMP_API}/ohlc/btceur/", "Bitstamp /ohlc",
                             params={"step": 86400, "limit": 1, "start": start})
            candles = data["data"]["ohlc"]
        except (ApiError, KeyError, TypeError) as exc:
            log(f"  Bitstamp OHLC niedostępne ({exc})")
            return None
        finally:
            time.sleep(0.5)
        for candle in candles:
            if int(candle["timestamp"]) == start:
                return float(candle["close"])
        return None

    def payload(self) -> dict:
        return {
            "_info": "Cache historycznych cen BTC (dzień UTC). Plik generowany automatycznie.",
            "prices": dict(sorted(self.cache.items())),
        }


# --------------------------------------------------------------------------- #
# Pliki danych: jawne albo zaszyfrowane hasłem PORTFOLIO_PASSWORD
# --------------------------------------------------------------------------- #

class DataStore:
    def __init__(self, password: str):
        if password and len(password) < MIN_PASSWORD_LENGTH:
            raise ValueError(
                f"PORTFOLIO_PASSWORD musi mieć co najmniej {MIN_PASSWORD_LENGTH} znaków – "
                "zaszyfrowane pliki są publiczne i można próbować łamać je offline."
            )
        self.password = password

    @property
    def encrypted(self) -> bool:
        return bool(self.password)

    def load(self, plain: Path, enc: Path, kind: str) -> Any | None:
        if self.encrypted:
            if enc.exists():
                if plain.exists():
                    log(f"  UWAGA: {rel(plain)} jest ignorowany – używany jest {rel(enc)}")
                return vault.decrypt(read_json_file(enc), self.password, kind)
            if plain.exists():
                log(f"  Migracja: {rel(plain)} zostanie zaszyfrowany do {rel(enc)}")
                return read_json_file(plain)
            return None
        if enc.exists():
            raise RuntimeError(f"{rel(enc)} jest zaszyfrowany – ustaw sekret PORTFOLIO_PASSWORD.")
        return read_json_file(plain) if plain.exists() else None

    def target(self, plain: Path, enc: Path) -> Path:
        return enc if self.encrypted else plain

    def save(self, data: Any, plain: Path, enc: Path, kind: str) -> None:
        if self.encrypted:
            write_text(enc, json.dumps(vault.encrypt(data, self.password, kind), indent=2) + "\n")
            plain.unlink(missing_ok=True)
        else:
            write_text(plain, json.dumps(data, ensure_ascii=False, indent=2) + "\n")

    def load_portfolio(self) -> dict:
        data = read_json(PORTFOLIO_FILE, {})
        if vault.is_envelope(data):
            if not self.encrypted:
                raise RuntimeError("data/portfolio.json jest zaszyfrowany – ustaw sekret PORTFOLIO_PASSWORD.")
            return vault.decrypt(data, self.password, "portfolio")
        return data if isinstance(data, dict) else {}


# --------------------------------------------------------------------------- #
# Rejestr wpłat
# --------------------------------------------------------------------------- #

@dataclass
class Deposit:
    date: dt.date
    eur: float
    pln: float
    note: str
    matched_date: dt.date | None = None


DEPOSITS_INFO = ("Rejestr wpłat (cost basis). Dopisuj nowy obiekt na końcu listy 'deposits'. "
                 "Format daty: RRRR-MM-DD. Kwoty jako liczby z kropką dziesiętną.")


def parse_deposits(raw: Any) -> list[Deposit]:
    if raw is None:
        log("  UWAGA: brak rejestru wpłat – koszt bazowy liczony wyłącznie szacunkowo")
        return []
    items = raw.get("deposits", []) if isinstance(raw, dict) else raw
    deposits = []
    for number, item in enumerate(items, start=1):
        try:
            deposit = Deposit(
                date=dt.date.fromisoformat(str(item["date"])),
                eur=round(float(item["amount_eur"]), 2),
                pln=round(float(item["amount_pln"]), 2),
                note=str(item.get("note") or "").strip(),
            )
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError(
                f"Rejestr wpłat, wpis #{number}: wymagane pola date (RRRR-MM-DD), "
                f"amount_eur, amount_pln ({type(exc).__name__})"
            ) from None
        if deposit.eur < 0 or deposit.pln < 0:
            raise ValueError(f"Rejestr wpłat, wpis #{number}: kwoty nie mogą być ujemne")
        deposits.append(deposit)
    return sorted(deposits, key=lambda d: d.date)


def serialize_deposits(deposits: list[Deposit]) -> dict:
    return {
        "_info": DEPOSITS_INFO,
        "deposits": [
            {"date": d.date.isoformat(), "amount_eur": d.eur, "amount_pln": d.pln, "note": d.note}
            for d in deposits
        ],
    }


def match_deposits(deposits: list[Deposit], incoming: list[WalletTx]) -> None:
    """Przypisuje wpłaty do transakcji przychodzących (wiele wpłat może trafić do jednej tx).

    Dla każdej wpłaty (chronologicznie) wybierana jest najbliższa jeszcze nieprzypisana
    transakcja w oknie dopasowania; jeśli wszystkie mają już wpłaty, wybierana jest
    najbliższa z nich (np. kilka zakupów wypłaconych z giełdy jednym przelewem).
    """
    before = dt.timedelta(days=DEPOSIT_MATCH_DAYS_BEFORE)
    after = dt.timedelta(days=DEPOSIT_MATCH_DAYS_AFTER)
    for deposit in deposits:
        window = [t for t in incoming if deposit.date - before <= t.date <= deposit.date + after]
        if not window:
            continue
        free = [t for t in window if not t.deposits]
        candidates = free or window
        target = min(candidates, key=lambda tx: (abs((tx.date - deposit.date).days), tx.date))
        target.deposits.append(deposit)
        deposit.matched_date = target.date


# --------------------------------------------------------------------------- #
# Wyliczenia portfela
# --------------------------------------------------------------------------- #

def build_portfolio(*, wallet_txs: list[WalletTx], balance: dict, scan: dict, price_now: dict,
                    price_at: Callable[[dt.date], dict | None], deposits: list[Deposit],
                    previous: dict, now: dt.datetime, demo: bool = False) -> dict:
    today = now.date()
    incoming = [t for t in wallet_txs if t.direction == "in"]
    match_deposits(deposits, incoming)

    tx_rows: list[dict] = []
    unassigned: list[dict] = []
    estimates: list[tuple[dt.date, float, float]] = []
    cost_eur = cost_pln = 0.0
    sats_with_cost = 0
    missing_price = 0

    for tx in wallet_txs:
        price = price_at(tx.date)
        amount = abs(tx.net_sat)
        row = {
            "date": tx.date.isoformat(),
            "txid": tx.txid,
            "type": tx.direction,
            "amount_sat": tx.net_sat,
            "amount_btc": sats_to_btc(tx.net_sat),
            "confirmed": tx.confirmed,
            "price_eur": r2(price["eur"]) if price else None,
            "price_pln": r2(price["pln"]) if price else None,
            "value_eur": r2(amount / SATS_PER_BTC * price["eur"]) if price else None,
            "value_pln": r2(amount / SATS_PER_BTC * price["pln"]) if price else None,
            "cost_eur": None,
            "cost_pln": None,
            "cost_source": None,
            "deposits_matched": len(tx.deposits),
        }
        if tx.direction == "in":
            if tx.deposits:
                tx_eur = sum(d.eur for d in tx.deposits)
                tx_pln = sum(d.pln for d in tx.deposits)
                row.update(cost_eur=r2(tx_eur), cost_pln=r2(tx_pln), cost_source="deposits")
            elif price:
                tx_eur, tx_pln = row["value_eur"], row["value_pln"]
                row.update(cost_eur=tx_eur, cost_pln=tx_pln, cost_source="estimate")
                estimates.append((tx.date, tx_eur, tx_pln))
            else:
                tx_eur = tx_pln = None
                row["cost_source"] = "missing"
                missing_price += 1
            if not tx.deposits:
                unassigned.append({
                    "date": row["date"],
                    "amount_sat": amount,
                    "amount_btc": sats_to_btc(amount),
                    "confirmed": tx.confirmed,
                    "price_eur": row["price_eur"],
                    "price_pln": row["price_pln"],
                    "estimated_eur": tx_eur,
                    "estimated_pln": tx_pln,
                })
            if tx_eur is not None:
                cost_eur += tx_eur
                cost_pln += tx_pln
                sats_with_cost += amount
        tx_rows.append(row)

    recorded_eur = sum(d.eur for d in deposits)
    recorded_pln = sum(d.pln for d in deposits)
    estimated_eur = sum(e[1] for e in estimates)
    estimated_pln = sum(e[2] for e in estimates)
    invested_eur = recorded_eur + estimated_eur
    invested_pln = recorded_pln + estimated_pln
    total_btc = balance["total_sat"] / SATS_PER_BTC
    value_eur = total_btc * price_now["eur"]
    value_pln = total_btc * price_now["pln"]
    pnl_eur = value_eur - invested_eur
    pnl_pln = value_pln - invested_pln
    btc_with_cost = sats_with_cost / SATS_PER_BTC
    avg_eur = cost_eur / btc_with_cost if btc_with_cost else None
    avg_pln = cost_pln / btc_with_cost if btc_with_cost else None

    summary = {
        "total_invested_eur": r2(invested_eur),
        "total_invested_pln": r2(invested_pln),
        "recorded_invested_eur": r2(recorded_eur),
        "recorded_invested_pln": r2(recorded_pln),
        "estimated_invested_eur": r2(estimated_eur),
        "estimated_invested_pln": r2(estimated_pln),
        "current_value_eur": r2(value_eur),
        "current_value_pln": r2(value_pln),
        "pnl_eur": r2(pnl_eur),
        "pnl_pln": r2(pnl_pln),
        "pnl_percent": pct(pnl_eur, invested_eur),
        "pnl_percent_eur": pct(pnl_eur, invested_eur),
        "pnl_percent_pln": pct(pnl_pln, invested_pln),
        "avg_buy_price_eur": r2(avg_eur),
        "avg_buy_price_pln": r2(avg_pln),
        "price_vs_avg_percent_eur": pct(price_now["eur"] - avg_eur, avg_eur) if avg_eur else None,
        "price_vs_avg_percent_pln": pct(price_now["pln"] - avg_pln, avg_pln) if avg_pln else None,
        "total_received_sat": sum(t.net_sat for t in wallet_txs if t.net_sat > 0),
        "total_sent_sat": -sum(t.net_sat for t in wallet_txs if t.net_sat < 0),
        "deposits_count": len(deposits),
        "unassigned_count": len(unassigned),
    }

    def invested_at(day: dt.date) -> tuple[float, float]:
        eur = sum(d.eur for d in deposits if d.date <= day) + sum(e[1] for e in estimates if e[0] <= day)
        pln = sum(d.pln for d in deposits if d.date <= day) + sum(e[2] for e in estimates if e[0] <= day)
        return eur, pln

    history = build_history(wallet_txs, balance, price_now, price_at, previous, today)
    for point in history:
        inv_eur, inv_pln = invested_at(dt.date.fromisoformat(point["date"]))
        point["invested_eur"] = r2(inv_eur)
        point["invested_pln"] = r2(inv_pln)
        point["pnl_eur"] = r2(point["value_eur"] - inv_eur)
        point["pnl_pln"] = r2(point["value_pln"] - inv_pln)

    warnings = []
    if estimates:
        warnings.append(
            f"Transakcje przychodzące bez wpisu w rejestrze wpłat: {len(estimates)} – doliczono "
            f"szacunkowy koszt {estimated_eur:.2f} EUR / {estimated_pln:.2f} PLN. Uzupełnij rejestr wpłat."
        )
    if missing_price:
        warnings.append(
            f"Brak historycznej ceny dla transakcji przychodzących: {missing_price} – nie doliczono kosztu."
        )
    pending = [d for d in deposits if d.matched_date is None]
    if pending:
        warnings.append(
            f"Wpłaty bez odpowiadającej transakcji on-chain: {len(pending)} (np. BTC nadal na giełdzie)."
        )
    if balance["unconfirmed_sat"]:
        warnings.append("Saldo zawiera niepotwierdzone transakcje (mempool).")

    portfolio = {
        "schema_version": SCHEMA_VERSION,
        "status": "ok",
        "demo": demo,
        "app": "BTC Portfolio Manager 95",
        "generated_at": now.isoformat().replace("+00:00", "Z"),
        "wallet": {"type": "watch-only", "standard": "BIP-84 (Native SegWit)", "derivation": "m/84'/0'/0'"},
        "scan": scan,
        "price": {
            "eur": r2(price_now["eur"]),
            "pln": r2(price_now["pln"]),
            "source": price_now["source"],
            "date": today.isoformat(),
        },
        "balance": balance,
        "summary": summary,
        "warnings": warnings,
        "deposits": [
            {
                "date": d.date.isoformat(),
                "amount_eur": d.eur,
                "amount_pln": d.pln,
                "note": d.note,
                "status": "matched" if d.matched_date else "pending",
                "matched_tx_date": d.matched_date.isoformat() if d.matched_date else None,
            }
            for d in deposits
        ],
        "unassigned_deposits": unassigned[::-1],
        "transactions": tx_rows[::-1],
        "history": history,
    }
    return portfolio


def build_history(wallet_txs: list[WalletTx], balance: dict, price_now: dict,
                  price_at: Callable[[dt.date], dict | None], previous: dict,
                  today: dt.date) -> list[dict]:
    """Zachowuje historię i uzupełnia każdy dzień pomiędzy transakcjami a dniem bieżącym."""
    points: dict[str, dict] = {}
    for point in previous.get("history", []) if isinstance(previous, dict) else []:
        if point.get("date") and point.get("value_eur") is not None:
            points[point["date"]] = {k: point.get(k) for k in (
                "date", "balance_sat", "price_eur", "price_pln", "value_eur", "value_pln", "source")}

    points[today.isoformat()] = {
        "date": today.isoformat(),
        "balance_sat": balance["total_sat"],
        "price_eur": r2(price_now["eur"]),
        "price_pln": r2(price_now["pln"]),
        "value_eur": r2(balance["total_sat"] / SATS_PER_BTC * price_now["eur"]),
        "value_pln": r2(balance["total_sat"] / SATS_PER_BTC * price_now["pln"]),
        "source": "daily",
    }

    confirmed = sorted((tx for tx in wallet_txs if tx.confirmed), key=tx_sort_key)
    first_day = min([day for day in (tx.date for tx in confirmed)] or [today])
    if points:
        first_day = min(first_day, dt.date.fromisoformat(min(points)))

    running = 0
    tx_index = 0
    day = first_day
    while day <= today:
        while tx_index < len(confirmed) and confirmed[tx_index].date <= day:
            running += confirmed[tx_index].net_sat
            tx_index += 1
        key = day.isoformat()
        if key not in points:
            price = price_at(day)
            if price:
                points[key] = {
                    "date": key,
                    "balance_sat": running,
                    "price_eur": r2(price["eur"]),
                    "price_pln": r2(price["pln"]),
                    "value_eur": r2(running / SATS_PER_BTC * price["eur"]),
                    "value_pln": r2(running / SATS_PER_BTC * price["pln"]),
                    "source": "backfill",
                }
        day += dt.timedelta(days=1)
    return [points[k] for k in sorted(points)]


# --------------------------------------------------------------------------- #
# Narzędzia
# --------------------------------------------------------------------------- #

def sats_to_btc(sats: int) -> float:
    return round(sats / SATS_PER_BTC, 8)


def r2(value: float | None) -> float | None:
    return None if value is None else round(value, 2)


def pct(numerator: float, denominator: float | None) -> float | None:
    return round(numerator / denominator * 100, 2) if denominator else None


def read_json(path: Path, default: Any) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def read_json_file(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ValueError(f"{rel(path)}: błąd składni JSON w linii {exc.lineno}: {exc.msg}") from None


def rel(path: Path) -> str:
    try:
        return path.resolve().relative_to(ROOT.resolve()).as_posix()
    except ValueError:
        return path.as_posix()


def write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="\n")


def write_outputs(portfolio: dict, sensitive: set[str], store: DataStore) -> None:
    export = dict(portfolio)
    export["transactions"] = [
        {key: value for key, value in row.items() if key != "txid"}
        for row in portfolio.get("transactions", [])
    ]
    text = json.dumps(export, ensure_ascii=False, indent=2) + "\n"
    assert_no_leaks(text, sensitive)
    if store.encrypted:
        envelope = vault.encrypt(portfolio, store.password, "portfolio",
                                 meta={"app": portfolio["app"], "generated_at": portfolio["generated_at"]})
        text = json.dumps(envelope, indent=2) + "\n"
    write_text(PORTFOLIO_FILE, text)
    write_text(
        PORTFOLIO_JS_FILE,
        "/* Plik generowany automatycznie przez scripts/update_portfolio.py – nie edytuj ręcznie.\n"
        "   Kopia data/portfolio.json, pozwala otworzyć index.html bezpośrednio z dysku (file://). */\n"
        f"window.PORTFOLIO_DATA = {text.rstrip()};\n",
    )


def tx_sort_key(tx: WalletTx):
    return (tx.date, not tx.confirmed, tx.height, tx.net_sat)


def log_summary(portfolio: dict, store: DataStore) -> None:
    if store.encrypted:
        # Logi Actions w publicznym repozytorium są publiczne – w trybie szyfrowanym bez kwot.
        log(f"  zapisano (zaszyfrowane): transakcje: {len(portfolio['transactions'])}, "
            f"wpłaty: {len(portfolio['deposits'])}, ostrzeżenia: {len(portfolio['warnings'])}")
        return
    s, b, p = portfolio["summary"], portfolio["balance"], portfolio["price"]
    log(f"  saldo:        {b['total_btc']:.8f} BTC ({b['total_sat']} sat)")
    log(f"  kurs:         {p['eur']:.2f} EUR / {p['pln']:.2f} PLN ({p['source']})")
    log(f"  wartość:      {s['current_value_eur']:.2f} EUR / {s['current_value_pln']:.2f} PLN")
    log(f"  zainwest.:    {s['total_invested_eur']:.2f} EUR / {s['total_invested_pln']:.2f} PLN")
    log(f"  PnL:          {s['pnl_eur']:+.2f} EUR / {s['pnl_pln']:+.2f} PLN ({s['pnl_percent']} %)")
    for warning in portfolio["warnings"]:
        log(f"  UWAGA: {warning}")


# --------------------------------------------------------------------------- #
# Tryby uruchomienia
# --------------------------------------------------------------------------- #

def supabase_configured() -> bool:
    return bool(os.environ.get("SUPABASE_URL") and os.environ.get("SUPABASE_SERVICE_ROLE_KEY"))


def supabase_request(method: str, path: str, payload: Any = None) -> Any:
    url = os.environ.get("SUPABASE_URL", "").rstrip("/")
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")
    headers = {
        "apikey": key,
        "Authorization": "Bearer " + key,
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    response = requests.request(method, url + path, headers=headers, json=payload, timeout=30)
    if not response.ok:
        raise RuntimeError("Supabase HTTP " + str(response.status_code) + ": " + response.text[:300])
    if response.status_code == 204:
        return None
    return response.json()


def supabase_owner_id() -> str:
    explicit = os.environ.get("SUPABASE_OWNER_ID", "").strip()
    if explicit:
        return explicit
    users = supabase_request("GET", "/auth/v1/admin/users?page=1&per_page=10")
    rows = users.get("users", []) if isinstance(users, dict) else []
    if len(rows) != 1:
        raise RuntimeError("Supabase musi mieć dokładnie jedno konto lub ustawiony sekret SUPABASE_OWNER_ID.")
    return rows[0]["id"]


def load_supabase_deposits() -> list[dict]:
    rows = supabase_request("GET", "/rest/v1/btc95_deposits?select=*&order=deposit_date.asc")
    return [{
        "date": row["deposit_date"],
        "amount_eur": float(row["amount_eur"]),
        "amount_pln": float(row["amount_pln"]),
        "note": row.get("note") or "",
        "status": row.get("status") or "pending",
        "matched_tx_date": row.get("matched_tx_date"),
    } for row in rows]


def load_supabase_history() -> dict:
    rows = supabase_request("GET", "/rest/v1/btc95_history?select=*&order=history_date.asc")
    return {"history": [{
        "date": row["history_date"],
        "balance_sat": int(row["balance_sat"]),
        "price_eur": float(row["price_eur"]),
        "price_pln": float(row["price_pln"]),
        "value_eur": float(row["value_eur"]),
        "value_pln": float(row["value_pln"]),
        "source": row.get("source") or "daily",
    } for row in rows]}


def sync_supabase(portfolio: dict) -> None:
    owner_id = supabase_owner_id()
    supabase_url = os.environ.get("SUPABASE_URL", "").rstrip("/")
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")

    def upsert(table: str, rows: list[dict], on_conflict: str) -> None:
        if not rows:
            return
        headers = {
            "apikey": key,
            "Authorization": "Bearer " + key,
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Prefer": "resolution=merge-duplicates",
        }
        response = requests.post(supabase_url + "/rest/v1/" + table + "?on_conflict=" + on_conflict,
                                 headers=headers, json=rows, timeout=30)
        if not response.ok:
            raise RuntimeError("Supabase HTTP " + str(response.status_code) + " for " + table + ": " + response.text[:300])

    deposits = [{"owner_id": owner_id, "deposit_date": row["date"], "amount_eur": row["amount_eur"],
                 "amount_pln": row["amount_pln"], "note": row.get("note") or "", "status": row.get("status") or "pending",
                 "matched_tx_date": row.get("matched_tx_date")} for row in portfolio["deposits"]]
    transactions = [{"owner_id": owner_id, "tx_date": row["date"], "txid": row.get("txid"), "tx_type": row["type"],
                     "amount_sat": row["amount_sat"], "amount_btc": row["amount_btc"], "confirmed": row["confirmed"],
                     "price_eur": row.get("price_eur"), "price_pln": row.get("price_pln"),
                     "value_eur": row.get("value_eur"), "value_pln": row.get("value_pln"),
                     "cost_eur": row.get("cost_eur"), "cost_pln": row.get("cost_pln"),
                     "cost_source": row.get("cost_source"), "deposits_matched": row.get("deposits_matched", 0)}
                    for row in portfolio["transactions"]]
    history = [{"owner_id": owner_id, "history_date": row["date"], "balance_sat": row["balance_sat"],
                "price_eur": row["price_eur"], "price_pln": row["price_pln"],
                "value_eur": row["value_eur"], "value_pln": row["value_pln"],
                "invested_eur": row.get("invested_eur", 0), "invested_pln": row.get("invested_pln", 0),
                "pnl_eur": row.get("pnl_eur", 0), "pnl_pln": row.get("pnl_pln", 0),
                "source": row.get("source") or "daily"} for row in portfolio["history"]]

    upsert("btc95_deposits", deposits, "owner_id,deposit_date,amount_eur,amount_pln,note")
    upsert("btc95_transactions", transactions, "owner_id,tx_date,tx_type,amount_sat")
    upsert("btc95_history", history, "owner_id,history_date")
    log("Supabase: zapisano wpłaty, transakcje i historię")


def run() -> None:
    from bip_utils import Bip44Changes

    raw_key = os.environ.get("BTC_ZPUB", "").strip()
    if not raw_key:
        raise RuntimeError("Brak zmiennej środowiskowej BTC_ZPUB (sekret repozytorium).")
    account = load_account(raw_key)
    store = DataStore(os.environ.get("PORTFOLIO_PASSWORD", ""))
    log(f"Tryb danych: {'Supabase + jawne kopie' if supabase_configured() else ('zaszyfrowane (AES-256-GCM)' if store.encrypted else 'jawne')}")
    now = dt.datetime.now(UTC).replace(microsecond=0)
    today = now.date()

    # Odczyt plików przed skanowaniem – złe hasło przerywa przebieg od razu.
    if supabase_configured():
        deposits_raw = load_supabase_deposits()
        deposits = parse_deposits(deposits_raw)
        previous = load_supabase_history()
    else:
        deposits_raw = store.load(DEPOSITS_FILE, DEPOSITS_ENC_FILE, "deposits")
        deposits = parse_deposits(deposits_raw)
        previous = store.load_portfolio()
    if supabase_configured():
        prices = PriceService(None)
    else:
        prices = PriceService(store.load(PRICE_CACHE_FILE, PRICE_CACHE_ENC_FILE, "price_cache"))

    log(f"[1/4] Skanowanie adresów BIP-84 (gap limit {GAP_LIMIT})...")
    external = scan_chain(account, Bip44Changes.CHAIN_EXT, "zewnętrzny (0)")
    internal = scan_chain(account, Bip44Changes.CHAIN_INT, "reszty (1)")
    wallet = set(external.addresses) | set(internal.addresses)
    used = external.used + internal.used

    log("[2/4] Pobieranie historii transakcji...")
    raw_txs: dict[str, dict] = {}
    for address, info in used:
        for tx in fetch_address_txs(address, info):
            raw_txs.setdefault(tx["txid"], tx)
    wallet_txs = sorted((summarize_tx(t, wallet, today) for t in raw_txs.values()), key=tx_sort_key)
    balance = compute_balance(used)
    log(f"  transakcji portfela: {len(wallet_txs)}")

    log("[3/4] Wycena rynkowa...")
    price_now = prices.current(today)

    def price_at(day: dt.date) -> dict | None:
        return price_now if day >= today else prices.historical(day)

    log("[4/4] Obliczenia PnL i zapis...")
    portfolio = build_portfolio(
        wallet_txs=wallet_txs,
        balance=balance,
        scan={
            "gap_limit": GAP_LIMIT,
            "addresses_scanned": external.scanned + internal.scanned,
            "external_scanned": external.scanned,
            "internal_scanned": internal.scanned,
            "addresses_used": len(used),
            "tx_count": len(wallet_txs),
        },
        price_now=price_now,
        price_at=price_at,
        deposits=deposits,
        previous=previous,
        now=now,
    )
    if supabase_configured():
        sync_supabase(portfolio)
    else:
        write_outputs(portfolio, {raw_key} | wallet | set(raw_txs), store)
        if prices.dirty or not store.target(PRICE_CACHE_FILE, PRICE_CACHE_ENC_FILE).exists():
            store.save(prices.payload(), PRICE_CACHE_FILE, PRICE_CACHE_ENC_FILE, "price_cache")
        if deposits_raw is not None and not store.target(DEPOSITS_FILE, DEPOSITS_ENC_FILE).exists():
            store.save(serialize_deposits(deposits), DEPOSITS_FILE, DEPOSITS_ENC_FILE, "deposits")
    log_summary(portfolio, store)
    log("Gotowe: Supabase BTC" if supabase_configured() else "Gotowe: data/portfolio.json, data/portfolio.js")


def run_demo() -> None:
    """Syntetyczny portfel do podglądu interfejsu – bez klucza i bez połączeń sieciowych."""
    now = dt.datetime.now(UTC).replace(microsecond=0)
    today = now.date()
    origin = today - dt.timedelta(days=180)

    def price_at(day: dt.date) -> dict:
        k = (day - origin).days
        eur = 68_000 + 9_000 * math.sin(k / 23) + 4_000 * math.sin(k / 7.5) + 55 * k
        return {"eur": eur, "pln": eur * 4.27, "source": "demo"}

    deposits = [
        Deposit(origin + dt.timedelta(days=10 + 14 * i), 50.0, round(50 * 4.27 + (i % 3), 2),
                "Zakup DCA (demo)")
        for i in range(12)
    ]
    wallet_txs = []
    for deposit in deposits[:-1]:
        day = deposit.date + dt.timedelta(days=1)
        sats = int(deposit.eur * 0.985 / price_at(day)["eur"] * SATS_PER_BTC)
        wallet_txs.append(WalletTx(day, True, sats, "in", 0))
    wallet_txs.append(WalletTx(today - dt.timedelta(days=40), True, 25_000, "in", 0))
    wallet_txs.append(WalletTx(today - dt.timedelta(days=21), True, -12_500, "out", 0))
    wallet_txs.sort(key=tx_sort_key)

    confirmed = sum(t.net_sat for t in wallet_txs)
    previous_history = []
    for back in range(45, 0, -1):
        day = today - dt.timedelta(days=back)
        sats = sum(t.net_sat for t in wallet_txs if t.date <= day)
        price = price_at(day)
        previous_history.append({
            "date": day.isoformat(), "balance_sat": sats,
            "price_eur": r2(price["eur"]), "price_pln": r2(price["pln"]),
            "value_eur": r2(sats / SATS_PER_BTC * price["eur"]),
            "value_pln": r2(sats / SATS_PER_BTC * price["pln"]),
            "source": "daily",
        })

    portfolio = build_portfolio(
        wallet_txs=wallet_txs,
        balance=balance_dict(confirmed, 0),
        scan={"gap_limit": GAP_LIMIT, "addresses_scanned": 54, "external_scanned": 33,
              "internal_scanned": 21, "addresses_used": 14, "tx_count": len(wallet_txs)},
        price_now=price_at(today),
        price_at=price_at,
        deposits=deposits,
        previous={"history": previous_history},
        now=now,
        demo=True,
    )
    store = DataStore(os.environ.get("PORTFOLIO_PASSWORD", ""))
    write_outputs(portfolio, set(), store)
    log_summary(portfolio, store)
    log("Gotowe (DEMO): data/portfolio.json, data/portfolio.js – nie commituj tych danych.")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Aktualizacja portfela BTC (watch-only, BIP-84).")
    parser.add_argument("--demo", action="store_true",
                        help="wygeneruj syntetyczne dane do podglądu interfejsu (bez klucza i sieci)")
    args = parser.parse_args(argv)
    try:
        run_demo() if args.demo else run()
    except Exception:
        log("BŁĄD – aktualizacja przerwana:")
        log(traceback.format_exc(limit=4).rstrip())
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
