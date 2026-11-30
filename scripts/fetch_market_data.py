#!/usr/bin/env python3
"""주식 레이더(Stock Radar) 데이터 수집 스크립트.

네이버 증권 공개 API · 전자공시시스템(DART) 공개 페이지 · 업비트 공개 API에서
국내 증시 대시보드에 필요한 데이터를 모아 data/market.json 으로 저장한다.

- 파이썬 표준 라이브러리만 사용 (urllib)
- 일부 항목이 실패해도 전체가 죽지 않는다. 실패한 항목은 null + meta.errors 안내.
- 추측해서 값을 채우지 않는다. 수집하지 못한 값은 null 로 두고 화면에 '—' 로 표시한다.

수집 항목
  1. 국내 지수·환율·해외 지수·해외 선물 시세
  2. 야간 주요 지표 (20:00 KST 기준 등락 + 당일 흐름)
  3. 투자자별 매매동향 (일별 + 장중 흐름)
  4. 거래대금·상승률·순매수 상위, NXT(넥스트레이드) 20시 종가, 상한가 도달 시각
  5. 업종·테마 순위와 일별 주도섹터 기록
  6. 증시 일정 (네이버 캘린더 + 연준 FOMC)
  7. DART 공시 피드

사용법:
    python3 scripts/fetch_market_data.py            # data/market.json 저장
    python3 scripts/fetch_market_data.py --out x.json
"""

from __future__ import annotations

import argparse
import collections
import gzip
import html as htmllib
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

KST = timezone(timedelta(hours=9))
TZ_KST = ZoneInfo("Asia/Seoul")
UTC = timezone.utc

UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)
BASE = "https://stock.naver.com"
HDRS = {
    "User-Agent": UA,
    "Referer": BASE + "/",
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8",
    "Accept-Encoding": "identity",
}

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_OUT = os.path.join(ROOT, "data", "market.json")

# 투자자 구분 코드 (네이버 증권 투자자별 매매동향 기준)
INVESTOR_CODES = {
    "1000": "금융투자",
    "2000": "보험",
    "3000": "투신",
    "3100": "사모",
    "4000": "은행",
    "5000": "기타금융",
    "6000": "연기금등",
    "7100": "기타법인",
    "8000": "개인",
    "9000": "외국인",
    "9001": "기타외국인",
}
INSTITUTION_CODES = ["1000", "2000", "3000", "3100", "4000", "5000", "6000"]
MARKETS = {
    "KOSPI": "코스피",
    "KOSDAQ": "코스닥",
    "FUTURES": "선물(코스피200)",
}

ERRORS: list[dict] = []
NOTES: list[str] = []


# --------------------------------------------------------------------------
# HTTP helpers
# --------------------------------------------------------------------------
def _request(url: str, data: bytes | None = None, content_type: str | None = None,
             timeout: int = 25, tries: int = 3, headers: dict | None = None) -> bytes:
    hdrs = dict(HDRS)
    if headers:
        hdrs.update(headers)
    if content_type:
        hdrs["Content-Type"] = content_type
    last_err: Exception | None = None
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, data=data, headers=hdrs,
                                         method="POST" if data is not None else "GET")
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                if resp.headers.get("Content-Encoding") == "gzip":
                    raw = gzip.decompress(raw)
                return raw
        except urllib.error.HTTPError as exc:
            last_err = exc
            # 4xx 는 재시도해도 같은 답이 온다 (429 제외)
            if exc.code not in (429,) and 400 <= exc.code < 500:
                break
            if attempt < tries - 1:
                time.sleep(1.2 * (attempt + 1))
        except Exception as exc:  # noqa: BLE001 - 네트워크 오류는 전부 재시도 대상
            last_err = exc
            if attempt < tries - 1:
                time.sleep(1.2 * (attempt + 1))
    raise RuntimeError(f"{type(last_err).__name__}: {last_err}") from last_err


def get_json(url: str, timeout: int = 25):
    raw = _request(url, timeout=timeout)
    return json.loads(raw.decode("utf-8"))


def post_json(url: str, payload: dict, timeout: int = 30):
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    raw = _request(url, data=body, content_type="application/json", timeout=timeout)
    return json.loads(raw.decode("utf-8"))


def get_text(url: str, timeout: int = 25, headers: dict | None = None) -> str:
    return _request(url, timeout=timeout, headers=headers).decode("utf-8", errors="replace")


def num(value):
    """'1,234.5' / '-3.60%' / '' → float 또는 None."""
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip().replace(",", "").replace("%", "")
    if text in ("", "-", "N/A", "n/a"):
        return None
    try:
        return float(text)
    except ValueError:
        return None


def safe(section: str, fn, default=None):
    """섹션 하나가 실패해도 나머지를 계속 수집한다."""
    try:
        return fn()
    except Exception as exc:  # noqa: BLE001
        msg = f"{type(exc).__name__}: {exc}"
        print(f"  ! {section} 실패 - {msg}", file=sys.stderr)
        ERRORS.append({"section": section, "message": msg})
        return default


def rnd(value, digits=2):
    if value is None:
        return None
    try:
        return round(float(value), digits)
    except (TypeError, ValueError):
        return None


def pct_change(new, old):
    if not new or not old:
        return None
    return (new - old) / old * 100.0


# --------------------------------------------------------------------------
# 시간 · 시계열 helpers
# --------------------------------------------------------------------------
def _parse_dt(text: str, tz) -> datetime | None:
    """'20261130192000' 또는 ISO 문자열 → tz 붙은 datetime."""
    if not text:
        return None
    s = str(text).strip()
    try:
        if len(s) >= 14 and s[:14].isdigit():
            return datetime.strptime(s[:14], "%Y%m%d%H%M%S").replace(tzinfo=tz)
        if "T" in s:
            dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
            return dt if dt.tzinfo else dt.replace(tzinfo=tz)
    except ValueError:
        return None
    return None


def latest_20h_reference(now: datetime) -> datetime:
    """지금 시각 기준 '가장 최근에 지나간 20:00 (KST)'."""
    ref = now.replace(hour=20, minute=0, second=0, microsecond=0)
    if ref > now:
        ref -= timedelta(days=1)
    return ref


def since_20h(series: list[tuple[datetime, float]], now: datetime, tolerance_hours: float = 2.5):
    """시계열에서 '가장 최근 20:00 KST'의 값과 시각을 찾는다.

    20:00 무렵에 실제 체결이 있었던 경우에만 참조값으로 인정한다.
    (장이 닫혀 있던 시각이면 그 시점의 값은 훨씬 오래된 종가라 20:00 기준으로 쓰지 않는다.)
    """
    if not series:
        return None, None
    ref = latest_20h_reference(now)
    best = None
    for ts, price in series:
        if ts is None or price is None:
            continue
        local = ts.astimezone(TZ_KST)
        if local <= ref + timedelta(seconds=1):
            if best is None or local >= best[0]:
                best = (local, price)
    if not best:
        return None, None
    if (ref - best[0]) > timedelta(hours=tolerance_hours):
        return None, None
    if (now - best[0]) > timedelta(hours=26):
        return None, None
    return best[1], best[0]


def downsample(values: list[float], limit: int = 40) -> list[float]:
    if len(values) <= limit:
        return [rnd(v, 3) for v in values]
    step = (len(values) - 1) / (limit - 1)
    out = []
    for i in range(limit):
        out.append(values[round(i * step)])
    return [rnd(v, 3) for v in out]


# --------------------------------------------------------------------------
# 1) 지수 / 환율 / 해외 지표
# --------------------------------------------------------------------------
def _indicator_row(row: dict) -> dict:
    return {
        "code": row.get("itemCode"),
        "name": row.get("stockName"),
        "price": num(row.get("currentPrice")),
        "change": num(row.get("fluctuations")),
        "change_rate": num(row.get("fluctuationsRatio")),
        "prev_close": num(row.get("lastClosePrice")),
        "open": num(row.get("openPrice")),
        "high": num(row.get("highPrice")),
        "low": num(row.get("lowPrice")),
        "direction": row.get("fluctuationsType"),
        "market_status": row.get("marketStatus"),
        "as_of": row.get("localTradedAt"),
        "nation": row.get("nationType"),
        "price_type": row.get("priceDataType"),
        "extra": row.get("additionalInfo") or {},
    }


def fetch_indicators() -> dict:
    """국내 지수·환율·해외 지수·해외 선물을 각각 따로 요청한다."""
    groups = {
        # 국내
        "domestic": "KOSPI,KOSDAQ,KPI200,FUT",
        # 환율/변동성 지표
        "fx": "FX_USDKRW,.DXY,.VIX",
        # 해외 지수
        "world_index": ".IXIC,.INX,.DJI,.SOX",
        # 해외 선물 (나스닥100, S&P500, 다우)
        "world_futures": "NQcv1,EScv1,YMcv1",
        # 원자재
        "commodity": "CLcv1",
    }
    out: dict = {}
    for key, codes in groups.items():
        url = (f"{BASE}/api/securityService/integration/indicators"
               f"?indicatorCodes={urllib.parse.quote(codes)}&additionalInfo=KOSPI_KOSDAQ")
        rows = safe(f"indicators:{key}", lambda u=url: get_json(u), default=[]) or []
        parsed = {}
        for row in rows:
            if not isinstance(row, dict):
                continue
            code = row.get("itemCode")
            if code:
                parsed[code] = _indicator_row(row)
        out[key] = parsed
    return out


def fetch_bond_quotes() -> dict:
    """미국채 10년물 등 국채 수익률 (네이버 시장지표)."""
    rows = safe("bond_quotes",
                lambda: get_json(f"{BASE}/api/securityService/marketindex/majors/bond"),
                default=[]) or []
    out = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        code = row.get("reutersCode")
        if not code:
            continue
        out[code] = {
            "code": code,
            "name": row.get("name"),
            "price": num(row.get("closePrice")),
            "change": num(row.get("fluctuations")),
            "change_rate": num(row.get("fluctuationsRatio")),
            "prev_close": None,
            "open": num(row.get("openPrice")),
            "high": num(row.get("highPrice")),
            "low": num(row.get("lowPrice")),
            "direction": (row.get("fluctuationsType") or {}).get("name"),
            "market_status": row.get("marketStatus"),
            "as_of": row.get("localTradedAt"),
            "nation": return_nation(row.get("nationType")),
            "price_type": row.get("priceDataType"),
            "unit": row.get("unit"),
            "source": "네이버 증권 시장지표(국채)",
        }
    return out


def return_nation(value):
    return value


def fetch_fx_fallback() -> dict | None:
    url = (f"{BASE}/front-api/marketIndex/productDetail"
           "?category=exchange&reutersCode=FX_USDKRW")
    data = safe("fx_fallback", lambda: get_json(url))
    if not data or not data.get("result"):
        return None
    r = data["result"]
    return {
        "code": r.get("reutersCode"),
        "name": r.get("name"),
        "price": num(r.get("closePrice")),
        "change": num(r.get("fluctuations")),
        "change_rate": num(r.get("fluctuationsRatio")),
        "prev_close": None,
        "open": None,
        "high": None,
        "low": None,
        "direction": (r.get("fluctuationsType") or {}).get("name"),
        "market_status": r.get("marketStatus"),
        "as_of": r.get("localTradedAt"),
        "nation": "KOR",
        "extra": {},
    }


def fetch_stocks(codes: list[str]) -> list[dict]:
    """개별 종목 현재가 + 시간외(NXT) 시세 (polling 실시간 API)."""
    if not codes:
        return []
    url = f"https://polling.finance.naver.com/api/realtime/domestic/stock/{','.join(codes)}"
    data = safe("stocks", lambda: get_json(url), default={}) or {}
    out = []
    for row in data.get("datas", []):
        after = row.get("overMarketPriceInfo") or None
        out.append({
            "code": row.get("itemCode"),
            "name": row.get("stockName"),
            "price": num(row.get("closePriceRaw") or row.get("closePrice")),
            "change": num(row.get("compareToPreviousClosePriceRaw") or row.get("compareToPreviousClosePrice")),
            "change_rate": num(row.get("fluctuationsRatioRaw") or row.get("fluctuationsRatio")),
            "open": num(row.get("openPriceRaw") or row.get("openPrice")),
            "high": num(row.get("highPriceRaw") or row.get("highPrice")),
            "low": num(row.get("lowPriceRaw") or row.get("lowPrice")),
            "volume": num(row.get("accumulatedTradingVolumeRaw") or row.get("accumulatedTradingVolume")),
            "value": num(row.get("accumulatedTradingValueRaw") or row.get("accumulatedTradingValue")),
            "market_status": row.get("marketStatus"),
            "session": row.get("marketSessionType") or row.get("tradingSessionType"),
            "as_of": row.get("localTradedAt"),
            "market": (row.get("stockExchangeType") or {}).get("nameKor"),
            "direction": (row.get("compareToPreviousPrice") or {}).get("name"),
            "market_cap": num(row.get("marketValueFullRaw")),
            "after_hours": None if not after else {
                "price": num(after.get("overPriceRaw") or after.get("overPrice")),
                "change": num(after.get("compareToPreviousClosePrice")),
                "change_rate": num(after.get("fluctuationsRatio")),
                "volume": num(after.get("accumulatedTradingVolumeRaw")),
                "value": num(after.get("accumulatedTradingValueRaw")),
                "session": after.get("tradingSessionType"),
                "status": after.get("overMarketStatus"),
                "as_of": after.get("localTradedAt"),
            },
        })
    return out


# --------------------------------------------------------------------------
# 2) 야간 주요 지표 (20:00 KST 기준)
# --------------------------------------------------------------------------
def fetch_futures_series(code: str, exchange: str, now: datetime) -> tuple[list, str | None]:
    # 직전 20:00(KST)까지 담으려면 3일치가 필요하다 (세션 경계 때문에 2일치는 오늘 세션만 온다).
    start = (now - timedelta(days=3)).strftime("%Y%m%d000000")
    end = now.strftime("%Y%m%d235959")
    url = (f"{BASE}/api/securityService/chart/foreign/FUTURES/{exchange}/{code}/interval/5"
           f"?startDateTime={start}&endDateTime={end}&utc=false")
    data = get_json(url)
    tz = ZoneInfo(data.get("zoneId") or "America/Chicago")
    series = []
    for c in data.get("candleList", []):
        dt = _parse_dt(c.get("tradeAt"), tz)
        price = num(c.get("closePrice"))
        if dt and price is not None:
            series.append((dt, price))
    return series, data.get("zoneId")


def fetch_index_series(code: str, exchange: str, now: datetime) -> tuple[list, str | None]:
    # 미국 현물 지수는 세션이 띄엄띄엄 있어 7일치를 받아야 직전 20:00 기준값을 찾을 수 있다.
    start = (now - timedelta(days=7)).strftime("%Y%m%d000000")
    end = now.strftime("%Y%m%d235959")
    url = (f"{BASE}/api/securityService/chart/foreign/INDEX/{exchange}/{code}/interval/5"
           f"?startDateTime={start}&endDateTime={end}&utc=false")
    data = get_json(url)
    tz = ZoneInfo(data.get("zoneId") or "America/New_York")
    series = []
    for c in data.get("candleList", []):
        dt = _parse_dt(c.get("tradeAt"), tz)
        price = num(c.get("closePrice"))
        if dt and price is not None:
            series.append((dt, price))
    return series, data.get("zoneId")


def fetch_prices_by_period(code: str, category: str, chart_info_type: str) -> tuple[list, str | None]:
    url = ("https://m.stock.naver.com/front-api/chart/pricesByPeriod"
           f"?reutersCode={urllib.parse.quote(code)}&category={category}"
           f"&chartInfoType={chart_info_type}&scriptChartType=day")
    data = get_json(url)
    result = data.get("result") or {}
    tz = ZoneInfo(result.get("zoneId") or "Asia/Seoul")
    series = []
    for p in result.get("priceInfos", []):
        dt = _parse_dt(p.get("localDateTime"), tz)
        price = num(p.get("currentPrice"))
        if dt and price is not None:
            series.append((dt, price))
    return series, result.get("zoneId")


def fetch_upbit_btc() -> dict | None:
    candles = get_json("https://api.upbit.com/v1/candles/minutes/60?market=KRW-BTC&count=48")
    if not candles:
        return None
    series = []
    for c in reversed(candles):
        dt = _parse_dt(str(c.get("candle_date_time_kst", "")), TZ_KST)
        price = num(c.get("trade_price"))
        if dt and price is not None:
            series.append((dt, price))
    ticker = get_json("https://api.upbit.com/v1/ticker?markets=KRW-BTC")[0]
    return {
        "price": num(ticker.get("trade_price")),
        "change": num(ticker.get("change_price")),
        "change_rate": num(ticker.get("change_rate")) * 100 if ticker.get("change_rate") is not None else None,
        "prev_close": num(ticker.get("prev_closing_price")),
        "as_of": (ticker.get("trade_date_kst") or "") + (ticker.get("trade_time_kst") or ""),
        "series": series,
        "source": "업비트 공개 API (KRW-BTC)",
    }


OVERNIGHT_SPECS = [
    # key, label, group, quote code, series builder
    {"key": "nq", "label": "나스닥100 선물", "group": "선물", "code": "NQcv1", "series": ("futures", "CME"), "digits": 2},
    {"key": "es", "label": "S&P500 선물", "group": "선물", "code": "EScv1", "series": ("futures", "CME"), "digits": 2},
    {"key": "ym", "label": "다우 선물", "group": "선물", "code": "YMcv1", "series": None, "digits": 2},
    {"key": "usdkrw", "label": "원/달러", "group": "환율·금리", "code": "FX_USDKRW", "series": ("period", "exchange", "exchange"), "digits": 2},
    {"key": "us10y", "label": "미국채 10년", "group": "환율·금리", "code": "US10YT=RR", "series": ("period", "bond", "governmentBond"), "digits": 3, "bond": True, "unit": "%"},
    {"key": "dxy", "label": "달러인덱스", "group": "환율·금리", "code": ".DXY", "series": None, "digits": 2, "prev_close": True},
    {"key": "wti", "label": "WTI 유가", "group": "원자재", "code": "CLcv1", "series": ("period", "energy", "futures"), "digits": 2},
    {"key": "sox", "label": "필라델피아 반도체", "group": "미국 지수", "code": ".SOX", "series": ("index", "NASDAQ"), "digits": 2, "prev_close": True},
    {"key": "vix", "label": "VIX", "group": "미국 지수", "code": ".VIX", "series": ("index", "CBOE"), "digits": 2, "prev_close": True},
    {"key": "btc", "label": "비트코인 (KRW)", "group": "가상자산", "code": "BTC", "series": ("upbit",), "digits": 0},
]


def fetch_overnight(indicators: dict, bonds: dict, now: datetime) -> dict:
    quotes: dict[str, dict] = {}
    for group in indicators.values():
        for code, row in (group or {}).items():
            quotes[code] = row
    quotes.update(bonds)

    btc = safe("overnight:btc", fetch_upbit_btc)
    items = []

    def series_for(spec):
        kind = spec.get("series")
        if not kind:
            return [], None
        try:
            if kind[0] == "futures":
                return fetch_futures_series(spec["code"], kind[1], now)
            if kind[0] == "index":
                return fetch_index_series(spec["code"], kind[1], now)
            if kind[0] == "period":
                return fetch_prices_by_period(spec["code"], kind[1], kind[2])
            if kind[0] == "upbit":
                return (btc or {}).get("series", []), "Asia/Seoul"
        except Exception as exc:  # noqa: BLE001
            print(f"  ! overnight:{spec['key']} 시계열 실패 - {type(exc).__name__}: {exc}", file=sys.stderr)
            ERRORS.append({"section": f"overnight:{spec['key']}", "message": f"{type(exc).__name__}: {exc}"})
        return [], None

    for spec in OVERNIGHT_SPECS:
        item = {
            "key": spec["key"],
            "label": spec["label"],
            "group": spec["group"],
            "code": spec["code"],
            "digits": spec["digits"],
            "unit": spec.get("unit"),
            "price": None,
            "change": None,
            "change_rate": None,
            "prev_close": None,
            "since_20h": None,
            "since_20h_pct": None,
            "ref_kind": None,
            "ref_label": None,
            "ref_time": None,
            "market_status": None,
            "as_of": None,
            "session_label": None,
            "spark": [],
            "source": "네이버 증권",
        }
        if spec["key"] == "btc" and btc:
            item.update({
                "price": btc["price"],
                "change": btc["change"],
                "change_rate": btc["change_rate"],
                "prev_close": btc["prev_close"],
                "as_of": btc["as_of"],
                "market_status": "OPEN",
                "source": btc["source"],
            })
        else:
            q = quotes.get(spec["code"]) or {}
            if q:
                item.update({
                    "price": q.get("price"),
                    "change": q.get("change"),
                    "change_rate": q.get("change_rate"),
                    "prev_close": q.get("prev_close"),
                    "as_of": q.get("as_of"),
                    "market_status": q.get("market_status"),
                    "price_type": q.get("price_type"),
                    "source": q.get("source") or item["source"],
                })
        series, zone = series_for(spec)
        if series:
            if item["price"] is None:
                item["price"] = series[-1][1]
            if spec.get("prev_close"):
                # 현물 지수: 20:00(KST)에는 미국 장이 닫혀 있어 직전 종가가 곧 20:00 시점 값이다.
                if item["change_rate"] is not None:
                    item["since_20h_pct"] = rnd(item["change_rate"])
                    item["ref_kind"] = "prev_close"
                    item["ref_label"] = "전일 종가"
            else:
                ref_price, ref_time = since_20h(series, now)
                if ref_price:
                    item["since_20h"] = ref_price
                    item["ref_time"] = ref_time.isoformat(timespec="minutes")
                    item["since_20h_pct"] = rnd(pct_change(item["price"], ref_price))
                    item["ref_kind"] = "20h"
                    item["ref_label"] = f"20:00 ({ref_time.strftime('%m/%d')})"
            spark_values = [p for _, p in series]
            item["spark"] = downsample(spark_values, 40)
            item["spark_from"] = series[-min(len(series), 400)][0].astimezone(TZ_KST).isoformat(timespec="minutes")
            item["spark_to"] = series[-1][0].astimezone(TZ_KST).isoformat(timespec="minutes")
            item["zone"] = zone
        # 20:00 기준값을 쓸 수 없으면 '전일 종가 대비'로 대체하고 그 사실을 함께 남긴다.
        if item["since_20h_pct"] is None and item["change_rate"] is not None:
            item["since_20h_pct"] = rnd(item["change_rate"])
            item["ref_kind"] = "prev_close"
            item["ref_label"] = "전일 종가"
        if item["market_status"]:
            item["session_label"] = {
                "OPEN": "실시간", "CLOSE": "종가", "PREOPEN": "장전",
            }.get(str(item["market_status"]).upper())
        items.append(item)

    return {
        "reference": latest_20h_reference(now).isoformat(timespec="minutes"),
        "as_of": now.isoformat(timespec="seconds"),
        "items": items,
    }


# --------------------------------------------------------------------------
# 3) 투자자별 매매동향
# --------------------------------------------------------------------------
def _trend_row(row: dict) -> dict | None:
    amounts = {a.get("investorGubun"): a for a in row.get("netAmounts", [])}
    if not amounts:
        return None

    def pick(code):
        a = amounts.get(code)
        if not a:
            return None
        return {
            "net": num(a.get("diffValue")),
            "buy": num(a.get("buyPrice")),
            "sell": num(a.get("sellPrice")),
        }

    inst_net = inst_buy = inst_sell = 0.0
    detail = []
    for code in INSTITUTION_CODES:
        a = amounts.get(code)
        if not a:
            continue
        net = num(a.get("diffValue")) or 0.0
        buy = num(a.get("buyPrice")) or 0.0
        sell = num(a.get("sellPrice")) or 0.0
        inst_net += net
        inst_buy += buy
        inst_sell += sell
        detail.append({"code": code, "label": INVESTOR_CODES.get(code, code),
                       "net": net, "buy": buy, "sell": sell})
    for code in ("7100", "9001"):
        a = amounts.get(code)
        if a:
            detail.append({
                "code": code,
                "label": INVESTOR_CODES.get(code, code),
                "net": num(a.get("diffValue")),
                "buy": num(a.get("buyPrice")),
                "sell": num(a.get("sellPrice")),
            })

    return {
        "date": _fmt_date(row.get("bizdate")),
        "time": row.get("time") or None,
        "individual": pick("8000"),
        "foreign": pick("9000"),
        "institution": {"net": inst_net, "buy": inst_buy, "sell": inst_sell},
        "institution_detail": detail,
    }


def _fmt_date(bizdate) -> str | None:
    if not bizdate:
        return None
    s = str(bizdate)
    if len(s) == 8:
        return f"{s[0:4]}-{s[4:6]}-{s[6:8]}"
    return s


def fetch_investor_trend(history_days: int = 20) -> dict:
    out = {}
    for market, label in MARKETS.items():
        url = (f"{BASE}/api/domestic/market/trend/daily?tradeType=KRX"
               f"&marketType={market}&startIdx=0&pageSize={history_days}")
        data = safe(f"investor:{market}", lambda u=url: get_json(u))
        if not data or not data.get("content"):
            out[market] = {"label": label, "latest": None, "history": []}
            continue
        rows = [_trend_row(r) for r in data["content"]]
        rows = [r for r in rows if r]
        history = []
        for r in reversed(rows):  # 오래된 → 최신
            history.append({
                "date": r["date"],
                "individual": (r["individual"] or {}).get("net"),
                "foreign": (r["foreign"] or {}).get("net"),
                "institution": (r["institution"] or {}).get("net"),
            })
        out[market] = {
            "label": label,
            "latest": rows[0] if rows else None,
            "history": history,
        }
    return out


def fetch_intraday_flow(now: datetime) -> dict:
    """장중 투자자별 누적 순매수 흐름 (네이버 증권은 최근 100개 스냅샷을 준다)."""
    out = {}
    for market in ("KOSPI", "KOSDAQ"):
        url = (f"{BASE}/api/domestic/market/trend/time?tradeType=KRX"
               f"&marketType={market}&startIdx=0&pageSize=100")
        data = safe(f"intraday:{market}", lambda u=url: get_json(u))
        rows = (data or {}).get("content") or []
        points = []
        for row in reversed(rows):
            amounts = {a.get("investorGubun"): a for a in row.get("netAmounts", [])}
            t = str(row.get("time") or "")
            if len(t) != 6:
                continue

            def net(code):
                a = amounts.get(code)
                return num(a.get("diffValue")) if a else None

            inst = sum(num((amounts.get(c) or {}).get("diffValue")) or 0.0
                       for c in INSTITUTION_CODES)
            points.append({
                "time": f"{t[0:2]}:{t[2:4]}",
                "individual": net("8000"),
                "foreign": net("9000"),
                "institution": inst if any(c in amounts for c in INSTITUTION_CODES) else None,
            })
        out[market] = points

    # 지수 흐름 (같은 시간축에 겹쳐 그리기 위해)
    for market in ("KOSPI", "KOSDAQ"):
        data = safe(f"intraday_index:{market}",
                    lambda m=market: get_json(
                        f"{BASE}/api/securityService/chart/domestic/index/{m}?periodType=day"))
        infos = (data or {}).get("priceInfos") or []
        series = []
        for p in infos:
            t = str(p.get("localDateTime") or "")
            if len(t) >= 12:
                series.append((f"{t[8:10]}:{t[10:12]}", num(p.get("currentPrice"))))
        out[f"{market}_index"] = series
    return out


# --------------------------------------------------------------------------
# 4) 종목 랭킹 (거래대금·상승률·순매수)
# --------------------------------------------------------------------------
def _stock_row(row: dict, market: str) -> dict:
    return {
        "code": row.get("itemcode"),
        "name": row.get("itemname"),
        "type": row.get("type"),
        "market": "KOSPI" if str(row.get("sosok")) == "0" else "KOSDAQ",
        "price": num(row.get("nowPrice")),
        "change": num(row.get("prevChangePrice")),
        "change_rate": num(row.get("prevChangeRate")),
        "volume": num(row.get("tradeVolume")),
        "value": num(row.get("tradeAmount")),
        "market_cap": num(row.get("marketSum")),
        "foreign_hold_rate": num(row.get("frgnHoldRate")),
        "high52": num(row.get("week52HighPrice")),
        "low52": num(row.get("week52LowPrice")),
        "per": num(row.get("per")),
        "eps": num(row.get("eps")),
        "pbr": num(row.get("pbr")),
        "dividend_rate": num(row.get("dividendRate")),
        "upper_limit_price": num(row.get("upperLimitPrice")),
        "session": row.get("tradingSessionType"),
        "market_status": row.get("marketStatus"),
    }


def fetch_ranking(market: str, order_type: str, size: int = 100) -> list[dict]:
    url = (f"{BASE}/api/domestic/market/stock/default?tradeType=KRX"
           f"&marketType={market}&orderType={order_type}&startIdx=0&pageSize={size}")
    data = safe(f"ranking:{market}:{order_type}", lambda u=url: get_json(u), default=[]) or []
    return [_stock_row(r, market) for r in data if isinstance(r, dict)]


def _only_stocks(rows: list[dict]) -> list[dict]:
    """ETF/ETN/리츠 등은 '종목' 목록에서 제외 (보통주 중심)."""
    return [r for r in rows if r.get("type") == "ST"]


def fetch_nxt_close(code: str, ref_date: date) -> float | None:
    """ref_date 의 20:00 NXT 종가 (19:50~20:05 구간 1분봉의 마지막 값)."""
    d = ref_date.strftime("%Y%m%d")
    url = ("https://api.stock.naver.com/chart/domestic/item/"
           f"{code}/minute?startDateTime={d}195000&endDateTime={d}200500")
    rows = get_json(url)
    price = None
    for row in rows or []:
        t = str(row.get("localDateTime") or "")
        if len(t) >= 14 and t[8:14] <= "200500":
            p = num(row.get("currentPrice"))
            if p is not None:
                price = p
    return price


def fetch_prev_nxt_close(code: str, trading_date: date | None) -> tuple[float | None, date | None]:
    """기준일 20:00 NXT 종가. 데이터가 없으면 하루씩 거슬러 올라가며 찾는다."""
    if not trading_date:
        return None, None
    day = trading_date
    for _ in range(5):
        price = fetch_nxt_close(code, day)
        if price:
            return price, day
        day -= timedelta(days=1)
        while day.weekday() >= 5:  # 주말은 건너뛴다
            day -= timedelta(days=1)
    return None, None


def fetch_stock_spark(code: str, now: datetime) -> list[float]:
    d = now.strftime("%Y%m%d")
    url = ("https://api.stock.naver.com/chart/domestic/item/"
           f"{code}/minute?startDateTime={d}080000&endDateTime={d}201000")
    rows = get_json(url)
    values = [num(r.get("currentPrice")) for r in (rows or [])]
    values = [v for v in values if v is not None]
    return downsample(values, 32)


def fetch_upper_limit_time(code: str, limit_price: float, now: datetime) -> str | None:
    d = now.strftime("%Y%m%d")
    url = ("https://api.stock.naver.com/chart/domestic/item/"
           f"{code}/minute?startDateTime={d}090000&endDateTime={d}201000")
    rows = get_json(url)
    for row in rows or []:
        high = num(row.get("highPrice"))
        t = str(row.get("localDateTime") or "")
        if high is not None and limit_price and high >= limit_price - 0.5 and len(t) >= 14:
            return f"{t[8:10]}:{t[10:12]}"
    return None


# --------------------------------------------------------------------------
# 5) 업종 / 테마 — 잡주 필터 · 테마 대장주/2등주 · 오늘의 주도테마
# --------------------------------------------------------------------------
THEME_DETAIL_LIMIT = 12       # 대장주·2등주를 항상 보여줄 테마 수 (등락률 상위)
LEADING_THEME_LIMIT = 5       # 오늘의 주도테마
LEADING_THEME_CANDIDATES = 10  # (예약) 주도테마 후보 수
THEME_DETAIL_MAX = 26         # 한 번 수집에 구성 종목을 받을 테마 수 상한
LEADER_STOCK_LIMIT = 10       # 오늘의 주도주

MIN_MARKET_CAP = 1_000 * 100_000_000       # 시가총액 1,000억 원
MIN_TRADING_VALUE = 30 * 100_000_000       # 당일 거래대금 30억 원
LEADER_MIN_CHANGE_RATE = 4.0               # 주도주: 당일 +4% 이상
LEADER_MIN_VALUE = 500 * 100_000_000       # 주도주: 거래대금 500억 원 이상
LEADER_RELAXED_VALUE = 300 * 100_000_000   # 500억 기준으로 5종목이 안 될 때만 300억으로 완화

STOCK_FILTER_LABEL = "시총 1,000억+ · 거래대금 30억+ · 스팩/우선주/리츠/ETF·ETN 제외"
STOCK_FILTER_SHORT = "시총 1,000억+ · 스팩/우선주/리츠/ETF·ETN 제외"
THEME_SCORE_LABEL = ("테마 등락률 50% · 상승 종목 비중 25% · "
                     "수급 집중도(거래대금÷시총) 25% — 전체 테마 내 백분위")

# 우선주는 이름이 '우'/'우B'/'우C'로 끝나고, 종목코드도 보통주(끝자리 0)와 다르다.
PREFERRED_NAME_RE = re.compile(r"(?:우|우B|우C)$")
FUND_NAME_RE = re.compile(r"제\d+호")
JUNK_WORDS = ("스팩", "KODEX", "TIGER", "ARIRANG", "KBSTAR", "HANARO", "TIMEFOLIO", "히어로즈", "ETN")
JUNK_SUFFIXES = ("리츠", "인프라", "ETF", "ETN")


def junk_reason(name: str, code: str | None, market_cap, value, end_type: str | None = None) -> str | None:
    """잡주 제외 사유. 통과하면 None."""
    n = (name or "").strip()
    if not n:
        return "종목명 없음"
    if end_type and end_type != "stock":
        return "ETF/ETN"
    if any(w in n for w in JUNK_WORDS) or n.endswith(JUNK_SUFFIXES):
        return "스팩/리츠/ETF·ETN"
    if FUND_NAME_RE.search(n):
        return "펀드"
    if PREFERRED_NAME_RE.search(n) or (code and not str(code).endswith("0")):
        return "우선주"
    if market_cap is None:
        return "시총 확인 불가"
    if market_cap < MIN_MARKET_CAP:
        return "시총 1,000억 미만"
    if value is None:
        return "거래대금 확인 불가"
    if value < MIN_TRADING_VALUE:
        return "거래대금 30억 미만"
    return None


def _theme_stock_row(s: dict) -> dict:
    krx = s.get("krx") or {}
    return {
        "code": s.get("itemCode"),
        "name": s.get("itemName"),
        "market": s.get("marketType"),
        "price": num(krx.get("currentPrice")),
        "change": num(krx.get("changePrice")),
        "change_rate": num(krx.get("changeRate")),
        "value": num(krx.get("tradingValue")),
        "volume": num(krx.get("tradingVolume")),
        "market_cap": num(krx.get("marketCap")),
        "direction": krx.get("priceMovement"),
        "end_type": s.get("stockEndType"),
    }


def fetch_theme_detail(code: str, name: str | None) -> dict | None:
    """테마 구성 종목을 받아 잡주를 빼고 등락률 순으로 대장주·2등주를 정한다."""
    info = safe(f"theme:{code}:info",
                lambda c=code: get_json(f"{BASE}/api/domestic/market/theme/{c}/info?marketType=ALL"),
                default={}) or {}
    stocks = safe(f"theme:{code}:stocks",
                  lambda c=code: get_json(
                      f"{BASE}/api/domestic/market/theme/{c}/stocklist"
                      "?sortType=tradingValue&sortDirection=desc&size=80"))
    if not stocks:
        return None
    rows = [_theme_stock_row(s) for s in (stocks.get("items") or []) if s.get("itemCode")]
    kept, reasons = [], collections.Counter()
    for r in rows:
        why = junk_reason(r["name"], r["code"], r["market_cap"], r["value"], r.get("end_type"))
        if why:
            reasons[why] += 1
            continue
        kept.append(r)
    # 당일 등락률 순 (동률이면 거래대금)
    kept.sort(key=lambda r: (-(r["change_rate"] if r["change_rate"] is not None else -99.0),
                             -(r["value"] or 0.0)))
    for i, r in enumerate(kept):
        r["rank"] = i + 1
        if i == 0:
            r["role"] = "leader"
        elif i == 1:
            r["role"] = "second"
    return {
        "code": code,
        "name": name,
        "description": info.get("categoryInfo"),
        "stocks": kept[:6],
        "codes": [r["code"] for r in kept if r.get("code")],
        "leader": kept[0] if kept else None,
        "second": kept[1] if len(kept) > 1 else None,
        "total": len(rows),
        "valid": len(kept),
        "excluded": len(rows) - len(kept),
        "excluded_reasons": dict(reasons),
        "filter": STOCK_FILTER_LABEL,
    }


def _percentile_ranks(values: list[float]) -> list[float]:
    """값이 클수록 1에 가까운 백분위 순위 (0~1)."""
    n = len(values)
    if n <= 1:
        return [1.0 for _ in values]
    order = sorted(range(n), key=lambda i: values[i])
    out = [0.0] * n
    for rank, idx in enumerate(order):
        out[idx] = rank / (n - 1)
    return out


def pick_leading_themes(themes: list[dict], limit: int = LEADING_THEME_LIMIT) -> list[dict]:
    """테마 등락률·상승 종목 비중·수급 집중도를 백분위로 섞어 '오늘의 주도테마'를 고른다.

    수급 집중도 = 테마 거래대금 ÷ 테마 시가총액. 규모가 큰 테마가 무조건 1등이 되지 않도록
    절대 거래대금 대신 '테마 안에 돈이 얼마나 몰렸는지'를 본다.
    """
    cands = [t for t in themes
             if t.get("code") and t.get("change_rate") is not None and (t.get("value") or 0) > 0]
    if not cands:
        return []
    rates, turnover, breadth = [], [], []
    for t in cands:
        rates.append(t["change_rate"])
        cap = t.get("market_cap") or 0
        turnover.append((t.get("value") or 0) / cap if cap > 0 else 0.0)
        up = t.get("rising") or 0
        down = t.get("falling") or 0
        flat = t.get("unchanged") or 0
        total = up + down + flat
        breadth.append((up / total) if total else 0.0)
    rate_pct = _percentile_ranks(rates)
    turnover_pct = _percentile_ranks(turnover)
    breadth_pct = _percentile_ranks(breadth)
    scored = []
    for i, t in enumerate(cands):
        score = 0.5 * rate_pct[i] + 0.25 * breadth_pct[i] + 0.25 * turnover_pct[i]
        scored.append({
            **t,
            "score": rnd(score * 100, 1),
            "rising_ratio": rnd(breadth[i] * 100, 1),
            "turnover": rnd(turnover[i] * 100, 1),
            "metrics": {
                "change_rate_pct": rnd(rate_pct[i] * 100, 1),
                "rising_ratio_pct": rnd(breadth_pct[i] * 100, 1),
                "turnover_pct": rnd(turnover_pct[i] * 100, 1),
            },
        })
    scored.sort(key=lambda x: (-(x["score"] or 0), -(x.get("change_rate") or -99)))
    return scored[:limit]


def fetch_sectors(size: int = 60) -> dict:
    base = f"{BASE}/api/stockSecurity/rankings/v2/domestic"
    industries = safe("sectors:industries",
                      lambda: get_json(f"{base}/industries?sortType=changeRate&size=100&period=daily"),
                      default={}) or {}
    themes = safe("sectors:themes",
                  lambda: get_json(f"{base}/themes?sortType=changeRate&size={size}&period=daily"),
                  default={}) or {}

    def pack(payload):
        items = []
        for row in payload.get("items", []):
            items.append({
                "code": row.get("code"),
                "name": row.get("name"),
                "rank": num(row.get("ranking")),
                "change_rate": num(row.get("changeRate")),
                "rising": num(row.get("risingCount")),
                "falling": num(row.get("fallingCount")),
                "unchanged": num(row.get("unchangedCount")),
                "market_cap": num(row.get("totalMarketCap")),
                "value": num(row.get("totalTradingValue")),
                "volume": num(row.get("totalTradingVolume")),
                "top": [
                    {"code": t.get("code"), "name": t.get("name"), "value": num(t.get("value"))}
                    for t in (row.get("topByChangeRate") or [])[:3]
                ],
            })
        return items

    industry_items = pack(industries)
    theme_items = pack(themes)

    # 오늘의 주도테마 후보 점수 (등락률만이 아니라 상승 종목 비중·거래대금도 함께 본다)
    scored_all = pick_leading_themes(theme_items, limit=len(theme_items))

    theme_details: dict[str, dict] = {}

    def detail_of(t: dict) -> dict | None:
        code = str(t.get("code") or "")
        if not code:
            return None
        if code in theme_details:
            return theme_details[code]
        if len(theme_details) >= THEME_DETAIL_MAX:
            return None
        d = safe(f"theme:{code}:detail", lambda: fetch_theme_detail(code, t.get("name")))
        if d:
            theme_details[code] = d
        return d

    # 테마 카드(등락률 상위)는 구성 종목까지 반드시 받아 둔다.
    for t in theme_items[:THEME_DETAIL_LIMIT]:
        detail_of(t)

    # 구성 종목이 거의 같은 테마(예: 'S7', 'IT 대표주')가 나란히 오면 한 번만 남긴다.
    leading: list[dict] = []
    used_codes: set[str] = set()
    picked_sets: list[set[str]] = []
    for t in scored_all:
        if len(leading) >= LEADING_THEME_LIMIT:
            break
        detail = detail_of(t)
        if not detail or not detail.get("valid"):
            continue
        codes = set(detail.get("codes") or [])
        lead_codes = [(detail.get("leader") or {}).get("code"),
                      (detail.get("second") or {}).get("code")]
        # 대장주·2등주가 이미 뽑힌 테마와 같으면 같은 이야기를 두 번 하는 셈이다.
        if any(c and c in used_codes for c in lead_codes):
            continue
        if codes and any(len(codes & prev) / min(len(codes), len(prev)) > 0.45
                         for prev in picked_sets if prev):
            continue
        used_codes.update(c for c in lead_codes if c)
        picked_sets.append(codes)
        t["leader"] = detail.get("leader")
        t["second"] = detail.get("second")
        t["valid"] = detail.get("valid") or 0
        t["excluded"] = detail.get("excluded") or 0
        leading.append(t)

    return {
        "industries": industry_items,
        "themes": theme_items,
        "theme_details": theme_details,
        "leading_themes": leading,
        "filter": STOCK_FILTER_LABEL,
        "theme_score": THEME_SCORE_LABEL,
    }


def build_leaders(ranking: dict, sectors: dict, tracked: list[dict], poll_by_code: dict,
                  ref_date: date, now: datetime) -> dict:
    """잡주를 뺀 종목 중 '상승률 + 거래대금'이 함께 뒷받침된 오늘의 주도주를 뽑는다."""
    details = sectors.get("theme_details") or {}
    theme_of: dict[str, list[str]] = {}
    pool: dict[str, dict] = {}

    for det in details.values():
        for s in det.get("stocks") or []:
            code = s.get("code")
            if not code:
                continue
            held = pool.get(code)
            if held is None:
                pool[code] = dict(s)
            else:
                # 같은 종목이 여러 테마에 있으면 더 풍부한 쪽 값을 남긴다.
                for k, v in s.items():
                    if held.get(k) is None and v is not None:
                        held[k] = v
            names = theme_of.setdefault(code, [])
            if det.get("name") and det["name"] not in names:
                names.append(det["name"])

    rank_by_code: dict[str, dict] = {}
    for market in ("KOSPI", "KOSDAQ"):
        for key in ("trading_value", "gainers", "foreign_net_buy", "institution_net_buy"):
            for row in ranking.get(market, {}).get(key) or []:
                code = row.get("code")
                if not code:
                    continue
                rank_by_code.setdefault(code, row)
                if junk_reason(row.get("name"), code, row.get("market_cap"), row.get("value"),
                               "stock" if row.get("type") == "ST" else row.get("type")):
                    continue
                held = pool.get(code)
                if held is None:
                    pool[code] = {
                        "code": code,
                        "name": row.get("name"),
                        "market": row.get("market"),
                        "price": row.get("price"),
                        "change_rate": row.get("change_rate"),
                        "value": row.get("value"),
                        "market_cap": row.get("market_cap"),
                    }
                else:
                    for k in ("price", "change_rate", "value", "market_cap", "market"):
                        if row.get(k) is not None:
                            held[k] = row.get(k)

    reviewed = len(pool)
    rising = [s for s in pool.values()
              if (s.get("change_rate") or -99.0) >= LEADER_MIN_CHANGE_RATE]

    value_floor = LEADER_MIN_VALUE
    picks = [s for s in rising if (s.get("value") or 0) >= value_floor]
    if len(picks) < 5:
        value_floor = LEADER_RELAXED_VALUE
        picks = [s for s in rising if (s.get("value") or 0) >= value_floor]

    if picks:
        rate_pct = _percentile_ranks([s.get("change_rate") or 0.0 for s in picks])
        value_pct = _percentile_ranks([math.log10(1 + (s.get("value") or 0.0)) for s in picks])
        for i, s in enumerate(picks):
            s["score"] = rnd((0.5 * rate_pct[i] + 0.5 * value_pct[i]) * 100, 1)
        picks.sort(key=lambda s: (-(s.get("score") or 0), -(s.get("value") or 0)))
        picks = picks[:LEADER_STOCK_LIMIT]

    industry_names = {str(x.get("code")): x.get("name")
                      for x in (sectors.get("industries") or []) if x.get("code")}
    tracked_by_code = {r.get("code"): r for r in tracked if r.get("code")}

    # 실시간 시세가 필요한 종목만 모아 한 번에 받는다.
    missing = [s["code"] for s in picks
               if s["code"] not in tracked_by_code and s["code"] not in poll_by_code]
    if missing:
        extra = safe("leaders:poll", lambda c=list(missing): fetch_stocks(c), default=[]) or []
        for p in extra:
            poll_by_code[p["code"]] = p

    for s in picks:
        code = s["code"]
        tr = tracked_by_code.get(code)
        if tr:
            s["price"] = tr.get("price") if tr.get("price") is not None else s.get("price")
            s["value"] = tr.get("value") or s.get("value")
            s["market_cap"] = tr.get("market_cap") or s.get("market_cap")
            s["close_2000"] = tr.get("close_2000")
            s["since_20h_pct"] = tr.get("since_20h_pct")
            s["ref_date"] = tr.get("ref_date")
            s["nxt"] = tr.get("nxt")
            s["spark"] = tr.get("spark") or []
        else:
            p = poll_by_code.get(code) or {}
            if p:
                s["price"] = p.get("price") if p.get("price") is not None else s.get("price")
                s["change_rate"] = (p.get("change_rate") if p.get("change_rate") is not None
                                    else s.get("change_rate"))
                s["value"] = p.get("value") or s.get("value")
                s["market_cap"] = p.get("market_cap") or s.get("market_cap")
                s["as_of"] = p.get("as_of")
                ah = p.get("after_hours") or {}
                s["nxt"] = {"price": ah.get("price"), "change_rate": ah.get("change_rate"),
                            "value": ah.get("value"), "volume": ah.get("volume"),
                            "status": ah.get("status"), "tradable": bool(ah.get("volume"))}
            close, refd = safe(f"leader:nxt:{code}",
                               lambda c=code: fetch_prev_nxt_close(c, ref_date),
                               default=(None, None))
            s["close_2000"] = close
            s["ref_date"] = refd.isoformat() if refd else None
            s["since_20h_pct"] = (rnd(pct_change(s.get("price"), close))
                                  if close and s.get("price") else None)

        rank_row = rank_by_code.get(code) or {}
        s["upper_limit_price"] = s.get("upper_limit_price") or rank_row.get("upper_limit_price")
        s["upper_at"] = rank_row.get("upper_at")
        limit = s["upper_limit_price"]
        if not s["upper_at"] and limit and (s.get("price") or 0) >= limit - 0.5:
            s["upper_at"] = safe(f"leader:upper:{code}",
                                 lambda c=code, l=limit: fetch_upper_limit_time(c, l, now),
                                 default=None)
        s["themes"] = theme_of.get(code, [])[:3]
        s["industry"] = None
        if not s["themes"]:
            s["industry"] = fetch_stock_industry(code, industry_names)

    return {
        "as_of": now.isoformat(timespec="seconds"),
        "filter": {
            "stock": {"min_market_cap": MIN_MARKET_CAP, "min_value": MIN_TRADING_VALUE,
                      "label": STOCK_FILTER_LABEL},
            "leader": {"min_change_rate": LEADER_MIN_CHANGE_RATE, "min_value": value_floor,
                       "label": (f"당일 +{LEADER_MIN_CHANGE_RATE:.0f}% 이상 · 거래대금 "
                                 f"{value_floor / 100_000_000:.0f}억+ · {STOCK_FILTER_SHORT}")},
            "theme_score": THEME_SCORE_LABEL,
            "relaxed": value_floor < LEADER_MIN_VALUE,
        },
        "reviewed": reviewed,
        "rising_count": len(rising),
        "themes": sectors.get("leading_themes") or [],
        "stocks": picks,
    }


_industry_cache: dict[str, str | None] = {}


def fetch_stock_industry(code: str, industry_names: dict[str, str]) -> str | None:
    """테마에 안 묶인 주도주는 업종명을 붙인다 (네이버 종목 통합 정보의 industryCode)."""
    if code in _industry_cache:
        return _industry_cache[code]
    data = safe(f"industry:{code}",
                lambda: get_json(f"https://m.stock.naver.com/api/stock/{code}/integration"),
                default={}) or {}
    name = industry_names.get(str(data.get("industryCode") or ""))
    _industry_cache[code] = name
    return name


def load_sector_history(trading_date: str | None, sectors: dict) -> list[dict]:
    """기존 market.json 의 주도섹터 기록에 오늘 기록을 덧붙인다."""
    history: list[dict] = []
    try:
        with open(DEFAULT_OUT, encoding="utf-8") as fh:
            prev = json.load(fh)
        history = (prev.get("sectors") or {}).get("history") or []
    except Exception:  # noqa: BLE001 - 파일이 없거나 깨졌으면 새로 시작
        history = []

    if trading_date:
        inds = [{"name": x["name"], "change_rate": x["change_rate"]}
                for x in (sectors.get("industries") or [])[:4] if x.get("name")]
        thms = [{"name": x["name"], "change_rate": x["change_rate"]}
                for x in (sectors.get("themes") or [])[:4] if x.get("name")]
        entry = {"date": trading_date, "industries": inds, "themes": thms}
        history = [h for h in history if h.get("date") != trading_date]
        history.append(entry)
        history = sorted(history, key=lambda h: h.get("date") or "")[-20:]
    return history


# --------------------------------------------------------------------------
# 6) 증시 일정 (네이버 캘린더 + 연준 FOMC)
# --------------------------------------------------------------------------
CATEGORY_LABELS = {
    "economicIndicators": "경제지표",
    "holiday": "휴장일",
    "expiration": "선물·옵션 만기",
    "earnings": "실적",
    "dividends": "배당",
    "ipo": "공모주",
}
NATION_LABELS = {"KOR": "한국", "USA": "미국", "JPN": "일본", "CHN": "중국", "EUR": "유럽", "GBR": "영국"}


def _importance(subtitle: str | None) -> str | None:
    if not subtitle:
        return None
    if "매우 높음" in subtitle:
        return "very_high"
    if "높음" in subtitle:
        return "high"
    if "보통" in subtitle:
        return "medium"
    if "낮음" in subtitle:
        return "low"
    return None


def fetch_calendar() -> dict:
    today = datetime.now(KST).date()
    start = today - timedelta(days=10)
    end = today + timedelta(days=40)
    payload = {
        "codes": [],
        "from": start.isoformat(),
        "to": end.isoformat(),
        "myStocksOnly": False,
        "category": "all",
    }
    url = f"{BASE}/api/marketCalendars/v1/events/search"
    data = safe("calendar", lambda: post_json(url, payload))

    events = []
    if data:
        for group in data.get("dateGroups", []):
            day = group.get("date")
            for e in group.get("events", []):
                info = []
                for i in (e.get("information") or []):
                    info.append({
                        "label": i.get("label"),
                        "value": i.get("value"),
                        "badge": i.get("badge"),
                    })
                events.append({
                    "date": day,
                    "category": e.get("category"),
                    "category_label": CATEGORY_LABELS.get(e.get("category"), e.get("category")),
                    "nation": e.get("nationType"),
                    "nation_label": NATION_LABELS.get(e.get("nationType"), e.get("nationType")),
                    "title": e.get("title") or e.get("eventName"),
                    "subtitle": e.get("subtitle"),
                    "time": (e.get("subtitle") or "").split(" ")[0] if e.get("subtitle") else None,
                    "importance": _importance(e.get("subtitle")),
                    "information": info,
                })

    fomc = safe("calendar:fomc", fetch_fomc, default=[]) or []
    for f in fomc:
        if start <= date.fromisoformat(f["start"]) <= end:
            events.append({
                "date": f["start"],
                "date_end": f["end"],
                "category": "economicIndicators",
                "category_label": "경제지표",
                "nation": "USA",
                "nation_label": "미국",
                "title": "FOMC 금리 결정",
                "subtitle": f["label"] + " (미 연준)",
                "time": None,
                "importance": "very_high",
                "information": [],
                "source": "federalreserve.gov",
            })

    events.sort(key=lambda e: (e["date"], e.get("time") or "99:99"))

    week_start = today - timedelta(days=today.weekday())
    week_end = week_start + timedelta(days=6)
    month_start = today.replace(day=1)
    if month_start.month == 12:
        next_month = month_start.replace(year=month_start.year + 1, month=1)
    else:
        next_month = month_start.replace(month=month_start.month + 1)
    month_end = next_month - timedelta(days=1)

    def within(e, a, b):
        d = date.fromisoformat(e["date"])
        return a <= d <= b

    key_categories = {"economicIndicators", "holiday", "expiration"}

    return {
        "fetched_range": {"from": start.isoformat(), "to": end.isoformat()},
        "today": today.isoformat(),
        "week": {"from": week_start.isoformat(), "to": week_end.isoformat(),
                 "events": [e for e in events if within(e, week_start, week_end)]},
        "month": {"from": month_start.isoformat(), "to": month_end.isoformat(),
                  "events": [e for e in events if within(e, month_start, month_end)]},
        "upcoming_major": [e for e in events
                           if within(e, today, today + timedelta(days=21))
                           and e["category"] in key_categories][:40],
        "counts": {c: sum(1 for e in events if e["category"] == c) for c in CATEGORY_LABELS},
    }


def fetch_fomc() -> list[dict]:
    """미 연준 FOMC 회의 일정(올해+다음 해) 파싱."""
    html = get_text("https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm")
    months = {
        "January": 1, "February": 2, "March": 3, "April": 4, "May": 5, "June": 6,
        "July": 7, "August": 8, "September": 9, "October": 10, "November": 11, "December": 12,
    }
    out = []
    panels = html.split('<div class="panel panel-default">')
    for panel in panels:
        m_year = re.search(r"(\d{4}) FOMC Meetings", panel)
        if not m_year:
            continue
        year = int(m_year.group(1))
        current_year = datetime.now(KST).year
        if year < current_year or year > current_year + 1:
            continue
        for mm, dd in re.findall(
            r'fomc-meeting__month[^>]*>\s*<strong>([A-Za-z]+)</strong>\s*</div>\s*'
            r'<div class="fomc-meeting__date[^>]*>\s*([0-9]{1,2}(?:\s*-\s*[0-9]{1,2})?)[^<]*<',
            panel,
        ):
            if mm not in months:
                continue
            days = [int(x) for x in re.findall(r"\d{1,2}", dd)]
            if not days:
                continue
            d1, d2 = days[0], days[-1]
            try:
                start = date(year, months[mm], d1)
                end = date(year, months[mm], d2)
            except ValueError:
                continue
            out.append({
                "start": start.isoformat(),
                "end": end.isoformat(),
                "label": f"{months[mm]}월 {d1}-{d2}일" if d1 != d2 else f"{months[mm]}월 {d1}일",
            })
    seen, uniq = set(), []
    for f in sorted(out, key=lambda x: x["start"]):
        if f["start"] in seen:
            continue
        seen.add(f["start"])
        uniq.append(f)
    return uniq


# --------------------------------------------------------------------------
# 7) DART 공시
# --------------------------------------------------------------------------
DART_CATEGORIES = [
    ("리스크", ["횡령", "배임", "불성실", "관리종목", "상장폐지", "소송", "채무불이행", "감사의견", "파산", "회생"]),
    ("증자·감자", ["유상증자", "무상증자", "감자", "제3자배정"]),
    ("사채·CB", ["전환사채", "신주인수권", "교환사채", "회사채"]),
    ("지분", ["최대주주", "주식등의대량보유", "임원·주요주주", "의결권", "자사주", "주식담보"]),
    ("구조변경", ["합병", "분할", "영업양수", "영업양도", "주식교환", "포괄적"]),
    ("수주·계약", ["단일판매", "공급계약", "수주", "양수도"]),
    ("실적", ["영업(잠정)실적", "실적", "매출액"]),
    ("주총·배당", ["주주총회", "배당", "주주명부", "기준일"]),
    ("주요경영", ["투자판단", "주요사항", "경영"]),
]
DART_HIGH = {"리스크", "증자·감자", "사채·CB", "구조변경", "수주·계약"}


def _dart_category(title: str) -> str:
    for label, keys in DART_CATEGORIES:
        if any(k in title for k in keys):
            return label
    return "기타"


def fetch_disclosures(limit: int = 60) -> dict:
    """전자공시시스템(DART) 첫 화면의 '최근공시' 목록을 그대로 읽는다."""
    page = get_text("https://dart.fss.or.kr/",
                    headers={"Referer": "https://dart.fss.or.kr/",
                             "Accept": "text/html,application/xhtml+xml"})
    rows = re.findall(r"<tr>(.*?)</tr>", page, re.S)
    items = []
    for row in rows:
        m = re.search(r"/dsaf001/main\.do\?rcpNo=(\d+)", row)
        if not m:
            continue
        rcp = m.group(1)
        dt = re.search(r"(\d{4}\.\d{2}\.\d{2})\s*(\d{2}:\d{2})", re.sub(r"<[^>]+>", " ", row))
        if not dt:
            continue
        corp = re.search(r"openCorpInfoNew\('(\d+)'[^>]*>\s*([^<]+?)\s*</a>", row)
        title_m = re.search(r'href="[^"]*rcpNo=\d+"[^>]*>(.*?)</a>', row, re.S)
        title = ""
        if title_m:
            title = htmllib.unescape(re.sub(r"<[^>]+>", " ", title_m.group(1)))
            title = re.sub(r"\s+", " ", title).strip()
        market_m = re.search(r'<span class="webOnly">([^<]*시장)</span>', row)
        market = market_m.group(1).strip() if market_m else None
        if not title:
            continue
        # 상장사 공시만 남긴다 (집합투자증권·펀드류 '기타법인' 공시는 제외).
        if market not in ("유가증권시장", "코스닥시장", "코넥스시장"):
            continue
        category = _dart_category(title)
        items.append({
            "rcp_no": rcp,
            "date": dt.group(1).replace(".", "-"),
            "time": dt.group(2),
            "market": market,
            "corp_code": corp.group(1) if corp else None,
            "corp_name": htmllib.unescape(corp.group(2)).strip() if corp else None,
            "title": title,
            "category": category,
            "high": category in DART_HIGH,
            "url": f"https://dart.fss.or.kr/dsaf001/main.do?rcpNo={rcp}",
        })
    seen, uniq = set(), []
    for it in items:
        if it["rcp_no"] in seen:
            continue
        seen.add(it["rcp_no"])
        uniq.append(it)
    uniq.sort(key=lambda x: (x["date"], x["time"]), reverse=True)
    counts: dict[str, int] = {}
    for it in uniq:
        counts[it["category"]] = counts.get(it["category"], 0) + 1
    return {
        "as_of": datetime.now(KST).isoformat(timespec="seconds"),
        "source": "전자공시시스템(DART) 최근공시",
        "total": len(uniq),
        "counts": counts,
        "items": uniq[:limit],
    }


# --------------------------------------------------------------------------
# 메인
# --------------------------------------------------------------------------
def build() -> dict:
    now = datetime.now(KST)
    print(f"[1/9] 지수·환율·해외 지표 수집 ({now:%Y-%m-%d %H:%M} KST)")
    indicators = fetch_indicators()
    bonds = safe("bond_quotes", fetch_bond_quotes, default={}) or {}

    domestic = indicators.get("domestic", {})
    fx = indicators.get("fx", {})

    if "FX_USDKRW" not in fx:
        fallback = safe("fx_fallback", fetch_fx_fallback)
        if fallback:
            fx["FX_USDKRW"] = fallback

    print("[2/9] 투자자별 매매동향 (코스피·코스닥·선물)")
    investor = fetch_investor_trend()
    intraday_flow = safe("intraday_flow", lambda: fetch_intraday_flow(now), default={}) or {}

    # 기준 거래일 / 20시 참조 거래일 계산
    trading_date = None
    kospi_history = (investor.get("KOSPI") or {}).get("history") or []
    dates = [h["date"] for h in kospi_history if h.get("date")]
    if dates:
        trading_date = dates[-1]
    elif (domestic.get("KOSPI") or {}).get("as_of"):
        trading_date = domestic["KOSPI"]["as_of"][:10]

    prev_dates = [d for d in dates if trading_date and d < trading_date]
    prev_trading_date = prev_dates[-1] if prev_dates else None

    # '가장 최근에 20:00이 지난 거래일' = 오늘 20:00이 지났으면 오늘, 아니면 오늘 이전 마지막 거래일.
    today_iso = now.date().isoformat()
    if now.hour >= 20 and trading_date == today_iso:
        ref_date = now.date()
    else:
        before_today = [d for d in dates if d < today_iso]
        if before_today:
            ref_date = date.fromisoformat(before_today[-1])
        elif trading_date:
            ref_date = date.fromisoformat(trading_date)
        else:
            ref_date = now.date()

    print("[3/9] 거래대금·상승률·순매수 상위 종목")
    ranking = {}
    for market in ("KOSPI", "KOSDAQ"):
        ranking[market] = {
            "trading_value": _only_stocks(fetch_ranking(market, "priceTop", 100)),
            "gainers": _only_stocks(fetch_ranking(market, "up", 100)),
            "foreign_net_buy": _only_stocks(fetch_ranking(market, "foreignPureBuy", 15)),
            "institution_net_buy": _only_stocks(fetch_ranking(market, "organizationPureBuy", 15)),
        }

    print("[4/9] NXT 20시 종가 · 시간외 시세 · 당일 흐름")
    tracked: list[dict] = []
    seen_codes: set[str] = set()
    for market in ("KOSPI", "KOSDAQ"):
        for row in ranking[market]["trading_value"][:15]:
            if row["code"] and row["code"] not in seen_codes:
                seen_codes.add(row["code"])
                tracked.append(row)
    for row in ranking["KOSPI"]["gainers"][:5] + ranking["KOSDAQ"]["gainers"][:5]:
        if row["code"] and row["code"] not in seen_codes:
            seen_codes.add(row["code"])
            tracked.append(row)
    for code in ("005930", "000660"):
        if code not in seen_codes:
            seen_codes.add(code)
            tracked.append({"code": code, "name": "삼성전자" if code == "005930" else "SK하이닉스",
                            "market": "KOSPI", "price": None, "change_rate": None, "value": None})

    poll = safe("stocks_poll", lambda: fetch_stocks([t["code"] for t in tracked]), default=[]) or []
    poll_by_code = {p["code"]: p for p in poll}

    nxt_close_map = {}
    for row in tracked:
        code = row["code"]
        p = poll_by_code.get(code) or {}
        nxt_close, nxt_ref_date = safe(f"nxt:{code}",
                                       lambda c=code: fetch_prev_nxt_close(c, ref_date),
                                       default=(None, None))
        nxt_close_map[code] = nxt_close
        ah = p.get("after_hours") or {}
        cur = p.get("price") if p.get("price") is not None else row.get("price")
        row["nxt"] = {
            "price": ah.get("price"),
            "change_rate": ah.get("change_rate"),
            "value": ah.get("value"),
            "volume": ah.get("volume"),
            "status": ah.get("status"),
            "tradable": bool(ah.get("volume")),
        }
        row["close_2000"] = nxt_close
        row["ref_date"] = nxt_ref_date.isoformat() if nxt_ref_date else None
        row["since_20h_pct"] = rnd(pct_change(cur, nxt_close)) if (cur and nxt_close) else None
        row["price"] = cur if cur is not None else row.get("price")
        if p.get("change_rate") is not None:
            row["change_rate"] = p.get("change_rate")
        if p.get("value") is not None:
            row["value"] = p.get("value")
        row["session"] = p.get("session")
        row["as_of"] = p.get("as_of")
        row["market_cap"] = p.get("market_cap") or row.get("market_cap")

    for row in tracked[:14]:
        spark = safe(f"spark:{row['code']}", lambda c=row["code"]: fetch_stock_spark(c, now), default=[])
        row["spark"] = spark or []

    # 상한가 도달 시각 (상한가 종목만)
    upper_rows = []
    for market in ("KOSPI", "KOSDAQ"):
        for row in ranking[market]["gainers"]:
            limit = row.get("upper_limit_price")
            if limit and row.get("price") and row["price"] >= limit - 0.5:
                reached = safe(f"upper:{row['code']}",
                               lambda c=row["code"], l=limit: fetch_upper_limit_time(c, l, now))
                row["upper_at"] = reached
                upper_rows.append({
                    "code": row["code"], "name": row["name"], "market": row["market"],
                    "price": row["price"], "change_rate": row.get("change_rate"),
                    "value": row.get("value"), "upper_at": reached,
                })
    upper_rows.sort(key=lambda x: x.get("upper_at") or "99:99")

    print("[5/9] 업종·테마 순위 · 테마별 대장주/2등주 (잡주 제외)")
    sectors = fetch_sectors()
    sectors["history"] = load_sector_history(trading_date, sectors)

    print("[6/9] 오늘의 주도테마 · 주도주")
    leaders = safe("leaders",
                   lambda: build_leaders(ranking, sectors, tracked, poll_by_code, ref_date, now),
                   default={"themes": [], "stocks": [], "filter": {}}) or {"themes": [], "stocks": []}

    print("[7/9] 야간 주요 지표 (20:00 기준)")
    overnight = safe("overnight", lambda: fetch_overnight(indicators, bonds, now),
                     default={"reference": None, "items": []}) or {"items": []}

    print("[8/9] 증시 일정")
    calendar = fetch_calendar()

    print("[9/9] DART 공시")
    disclosures = safe("disclosures", fetch_disclosures,
                       default={"items": [], "counts": {}, "total": 0}) or {"items": [], "counts": {}, "total": 0}

    # 거래대금/상승률 상위는 30개만 저장 (JSON 용량 관리)
    for market in ranking:
        for key in ("trading_value", "gainers"):
            ranking[market][key] = ranking[market][key][:30]

    if not any(ranking[m]["foreign_net_buy"] for m in ranking):
        NOTES.append("외국인 순매수 상위 종목은 네이버 증권 순매수 순위 기준이며, 종목별 순매수 금액은 공개 API에 없습니다.")
    NOTES.append("NXT(넥스트레이드) 20시 종가는 네이버 증권 1분봉(19:50~20:05)의 마지막 체결가입니다.")
    NOTES.append(f"테마·주도주는 {STOCK_FILTER_LABEL} 기준으로 잡주를 빼고 골랐습니다.")
    NOTES.append(f"오늘의 주도테마 점수는 {THEME_SCORE_LABEL}입니다.")
    NOTES.append("야간 지표의 '20:00 대비'는 직전 20:00(KST) 시점의 마지막 체결가와 현재가를 비교한 값입니다.")

    market_status = {
        "kospi": domestic.get("KOSPI", {}).get("market_status"),
        "kosdaq": domestic.get("KOSDAQ", {}).get("market_status"),
    }

    def breadth(row):
        extra = (row or {}).get("extra") or {}
        return {
            "rising": num(extra.get("risingCount")),
            "falling": num(extra.get("fallingCount")),
            "unchanged": num(extra.get("unchangedCount")),
            "upper": num(extra.get("upperCount")),
            "lower": num(extra.get("lowerCount")),
        }

    # 검색용 종목 목록 (코드·이름·현재가·등락률)
    universe: dict[str, dict] = {}
    for market in ("KOSPI", "KOSDAQ"):
        for row in ranking[market]["trading_value"] + ranking[market]["gainers"] + \
                ranking[market]["foreign_net_buy"] + ranking[market]["institution_net_buy"]:
            if not row.get("code"):
                continue
            universe[row["code"]] = {
                "code": row["code"], "name": row["name"], "market": row["market"],
                "price": row.get("price"), "change_rate": row.get("change_rate"),
                "value": row.get("value"), "market_cap": row.get("market_cap"),
            }
    for detail in (sectors.get("theme_details") or {}).values():
        for s in detail.get("stocks") or []:
            if s.get("code") and s["code"] not in universe:
                universe[s["code"]] = {
                    "code": s["code"], "name": s.get("name"), "market": s.get("market"),
                    "price": s.get("price"), "change_rate": s.get("change_rate"),
                    "value": s.get("value"), "market_cap": s.get("market_cap"),
                }
    for s in leaders.get("stocks") or []:
        if s.get("code"):
            universe[s["code"]] = {
                "code": s["code"], "name": s.get("name"), "market": s.get("market"),
                "price": s.get("price"), "change_rate": s.get("change_rate"),
                "value": s.get("value"), "market_cap": s.get("market_cap"),
            }
    for row in tracked:
        if row.get("code") and row["code"] not in universe:
            universe[row["code"]] = {
                "code": row["code"], "name": row.get("name"), "market": row.get("market"),
                "price": row.get("price"), "change_rate": row.get("change_rate"),
                "value": row.get("value"), "market_cap": row.get("market_cap"),
            }

    data = {
        "meta": {
            "generated_at": now.isoformat(timespec="seconds"),
            "generated_at_utc": datetime.now(UTC).isoformat(timespec="seconds"),
            "trading_date": trading_date,
            "prev_trading_date": prev_trading_date,
            "reference_20h_date": ref_date.isoformat(),
            "market_status": market_status,
            "sources": [
                "네이버 증권 공개 API (stock.naver.com, polling.finance.naver.com)",
                "전자공시시스템 DART 최근공시 (dart.fss.or.kr)",
                "업비트 공개 API (api.upbit.com)",
                "미국 연방준비제도 FOMC 일정 (federalreserve.gov)",
            ],
            "errors": ERRORS,
            "notes": NOTES,
            "disclaimer": "본 페이지의 수치는 공개 데이터를 그대로 표시한 것으로, 투자 권유가 아닙니다. "
                          "거래 전 증권사 HTS/MTS의 시세를 다시 확인하세요.",
        },
        "market": {
            "kospi": domestic.get("KOSPI"),
            "kosdaq": domestic.get("KOSDAQ"),
            "kospi200": domestic.get("KPI200"),
            "kospi200_futures": domestic.get("FUT"),
            "fx_usd_krw": fx.get("FX_USDKRW"),
            "dxy": fx.get(".DXY"),
            "vix": fx.get(".VIX"),
            "us": {
                "nasdaq": indicators.get("world_index", {}).get(".IXIC"),
                "sp500": indicators.get("world_index", {}).get(".INX"),
                "dow": indicators.get("world_index", {}).get(".DJI"),
                "sox": indicators.get("world_index", {}).get(".SOX"),
            },
            "us_futures": {
                "nasdaq100": indicators.get("world_futures", {}).get("NQcv1"),
                "sp500": indicators.get("world_futures", {}).get("EScv1"),
                "dow": indicators.get("world_futures", {}).get("YMcv1"),
            },
            "wti": indicators.get("commodity", {}).get("CLcv1"),
            "us10y": bonds.get("US10YT=RR"),
            "leaders": [p for p in poll if p.get("code") in ("005930", "000660")],
            "breadth": {
                "KOSPI": breadth(domestic.get("KOSPI")),
                "KOSDAQ": breadth(domestic.get("KOSDAQ")),
            },
        },
        "overnight": overnight,
        "investor": investor,
        "intraday_flow": intraday_flow,
        "ranking": ranking,
        "tracked": tracked[:24],
        "upper_limit": upper_rows,
        "sectors": sectors,
        "leaders": leaders,
        "calendar": calendar,
        "disclosures": disclosures,
        "universe": list(universe.values()),
    }
    return data


def main() -> int:
    parser = argparse.ArgumentParser(description="주식 레이더 데이터 수집")
    parser.add_argument("--out", default=DEFAULT_OUT, help="저장 경로 (기본 data/market.json)")
    args = parser.parse_args()

    data = build()

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=1)
        fh.write("\n")

    m = data["market"]

    def line(label, item):
        if not item:
            return f"  {label:16s} -"
        return (f"  {label:16s} {item.get('price')} "
                f"({item.get('change')}, {item.get('change_rate')}%) "
                f"[{item.get('market_status')}]")

    print("\n=== 수집 결과 요약 ===")
    print(line("코스피", m["kospi"]))
    print(line("코스닥", m["kosdaq"]))
    print(line("원/달러", m["fx_usd_krw"]))
    print(line("미국채10년", m.get("us10y")))
    print(line("필라델피아반도체", (m.get("us") or {}).get("sox")))
    print(line("나스닥100선물", (m["us_futures"] or {}).get("nasdaq100")))
    print(line("S&P500선물", (m["us_futures"] or {}).get("sp500")))
    print(line("다우선물", (m["us_futures"] or {}).get("dow")))
    print(line("WTI", m.get("wti")))
    for s in m.get("leaders") or []:
        print(line(s.get("name") or "종목", s))
    print("  야간 지표:")
    for it in (data.get("overnight") or {}).get("items", []):
        print(f"    {it['label']:18s} {it['price']} / 20시대비 {it['since_20h_pct']}%")
    for mk, payload in data["investor"].items():
        latest = payload.get("latest")
        if not latest:
            print(f"  수급 {mk}: -")
            continue
        f = latest["foreign"]["net"] / 1e8 if latest.get("foreign") else None
        i = latest["individual"]["net"] / 1e8 if latest.get("individual") else None
        g = latest["institution"]["net"] / 1e8 if latest.get("institution") else None
        print(f"  수급 {payload['label']:10s} ({latest['date']}) "
              f"외국인 {f:,.0f}억 / 개인 {i:,.0f}억 / 기관 {g:,.0f}억")
    tracked = data.get("tracked") or []
    if tracked:
        t0 = tracked[0]
        print(f"  거래대금 1위: {t0.get('name')} (20시 종가 {t0.get('close_2000')}, "
              f"20시 대비 {t0.get('since_20h_pct')}%)")
    print(f"  상한가 {len(data.get('upper_limit') or [])}건")
    print(f"  업종 1위: {(data['sectors']['industries'] or [{}])[0].get('name')} "
          f"/ 테마 1위: {(data['sectors']['themes'] or [{}])[0].get('name')}")
    lead = data.get("leaders") or {}
    for t in lead.get("themes") or []:
        lr = t.get("leader") or {}
        se = t.get("second") or {}
        print(f"  주도테마 {t.get('name')} {t.get('change_rate')}% (점수 {t.get('score')}) "
              f"· 대장주 {lr.get('name')} {lr.get('change_rate')}% · 2등주 {se.get('name')}")
    for s in (lead.get("stocks") or [])[:5]:
        print(f"  주도주 {s.get('name')} {s.get('change_rate')}% 거래대금 {round((s.get('value') or 0)/1e8)}억 "
              f"· {(s.get('themes') or [s.get('industry') or '-'])[0]}")
    print(f"  이번 주 일정 {len(data['calendar']['week']['events'])}건, "
          f"이번 달 {len(data['calendar']['month']['events'])}건")
    print(f"  공시 {data['disclosures'].get('total')}건 (저장 {len(data['disclosures'].get('items') or [])}건)")
    print(f"  검색 종목 {len(data.get('universe') or [])}개")
    print(f"  오류 {len(data['meta']['errors'])}건")
    for e in data["meta"]["errors"]:
        print(f"    - {e['section']}: {e['message'][:100]}")
    print(f"\n저장: {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
