#!/usr/bin/env python3
"""주식 레이더(Stock Radar) 데이터 수집 스크립트.

네이버 증권(stock.naver.com) 공개 API와 미국 연준(Fed) 공개 페이지에서
국내 증시 대시보드에 필요한 데이터를 모아 data/market.json 으로 저장한다.

- 파이썬 표준 라이브러리만 사용 (urllib)
- 일부 항목이 실패해도 전체가 죽지 않는다. 실패한 항목은 null + meta.errors 안내.
- 추측해서 값을 채우지 않는다.

사용법:
    python3 scripts/fetch_market_data.py            # data/market.json 저장
    python3 scripts/fetch_market_data.py --out x.json
"""

from __future__ import annotations

import argparse
import gzip
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone

KST = timezone(timedelta(hours=9))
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
             timeout: int = 25, tries: int = 3) -> bytes:
    headers = dict(HDRS)
    if content_type:
        headers["Content-Type"] = content_type
    last_err: Exception | None = None
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, data=data, headers=headers,
                                         method="POST" if data is not None else "GET")
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                if resp.headers.get("Content-Encoding") == "gzip":
                    raw = gzip.decompress(raw)
                return raw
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


def get_text(url: str, timeout: int = 25) -> str:
    return _request(url, timeout=timeout).decode("utf-8", errors="replace")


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
        "extra": row.get("additionalInfo") or {},
    }


def fetch_indicators() -> dict:
    """국내 지수·환율·해외 지수·해외 선물을 각각 따로 요청한다."""
    groups = {
        # 국내
        "domestic": "KOSPI,KOSDAQ,KPI200,FUT",
        # 환율/원자재성 지표
        "fx": "FX_USDKRW,.DXY,.VIX",
        # 해외 지수
        "world_index": ".IXIC,.INX,.DJI",
        # 해외 선물 (나스닥100, S&P500)
        "world_futures": "NQcv1,EScv1",
    }
    out: dict = {}
    for key, codes in groups.items():
        url = (f"{BASE}/api/securityService/integration/indicators"
               f"?indicatorCodes={urllib.parse.quote(codes)}&additionalInfo=KOSPI_KOSDAQ")
        rows = safe(f"indicators:{key}", lambda u=url: get_json(u), default=[]) or []
        parsed = {}
        for row in rows:
            code = row.get("itemCode")
            if code:
                parsed[code] = _indicator_row(row)
        out[key] = parsed
    return out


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
    """삼성전자·SK하이닉스 등 개별 종목 현재가 (polling 실시간 API)."""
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
            "session": row.get("tradingSessionType") or row.get("marketSessionType"),
            "as_of": row.get("localTradedAt"),
            "market": (row.get("stockExchangeType") or {}).get("nameKor"),
            "direction": (row.get("compareToPreviousPrice") or {}).get("name"),
            "after_hours": None if not after else {
                "price": num(after.get("overPriceRaw") or after.get("overPrice")),
                "change": num(after.get("compareToPreviousClosePrice")),
                "change_rate": num(after.get("fluctuationsRatio")),
                "volume": num(after.get("accumulatedTradingVolumeRaw")),
                "value": num(after.get("accumulatedTradingValueRaw")),
                "as_of": after.get("localTradedAt"),
            },
        })
    return out


# --------------------------------------------------------------------------
# 2) 투자자별 매매동향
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
    # 기타법인 / 기타외국인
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


# --------------------------------------------------------------------------
# 3) 종목 랭킹 (거래대금·상승률·순매수)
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
    }


def fetch_ranking(market: str, order_type: str, size: int = 100) -> list[dict]:
    url = (f"{BASE}/api/domestic/market/stock/default?tradeType=KRX"
           f"&marketType={market}&orderType={order_type}&startIdx=0&pageSize={size}")
    data = safe(f"ranking:{market}:{order_type}", lambda u=url: get_json(u), default=[]) or []
    return [_stock_row(r, market) for r in data if isinstance(r, dict)]


def _only_stocks(rows: list[dict]) -> list[dict]:
    """ETF/ETN/리츠 등은 '종목' 목록에서 제외 (보통주 중심)."""
    return [r for r in rows if r.get("type") == "ST"]


# --------------------------------------------------------------------------
# 4) 업종 / 테마
# --------------------------------------------------------------------------
def fetch_sectors(size: int = 40) -> dict:
    base = f"{BASE}/api/stockSecurity/rankings/v2/domestic"
    industries = safe("sectors:industries",
                      lambda: get_json(f"{base}/industries?sortType=changeRate&size={size}&period=daily"),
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

    # 테마 상위 4개는 구성 종목까지 담아 "테마별 묶음 보기"에 쓴다.
    theme_details = {}
    for t in theme_items[:6]:
        code = t.get("code")
        if not code:
            continue
        info = safe(f"theme:{code}:info",
                    lambda c=code: get_json(f"{BASE}/api/domestic/market/theme/{c}/info?marketType=ALL"))
        stocks = safe(f"theme:{code}:stocks",
                      lambda c=code: get_json(
                          f"{BASE}/api/domestic/market/theme/{c}/stocklist"
                          "?sortType=tradingValue&sortDirection=desc&size=12"))
        if not stocks:
            continue
        items = []
        for s in stocks.get("items", [])[:12]:
            krx = s.get("krx") or {}
            items.append({
                "code": s.get("itemCode"),
                "name": s.get("itemName"),
                "market": s.get("marketType"),
                "price": num(krx.get("currentPrice")),
                "change_rate": num(krx.get("changeRate")),
                "value": num(krx.get("tradingValue")),
                "direction": krx.get("priceMovement"),
            })
        theme_details[str(code)] = {
            "code": code,
            "name": t.get("name"),
            "description": (info or {}).get("categoryInfo"),
            "stocks": items,
        }

    return {"industries": industry_items, "themes": theme_items, "theme_details": theme_details}


# --------------------------------------------------------------------------
# 5) 증시 일정 (네이버 캘린더 + 연준 FOMC)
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

    # 이번 주(월~일) / 이번 달 / 앞으로 2주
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
            d1 = days[0]
            d2 = days[-1]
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
    # 중복 제거
    seen, uniq = set(), []
    for f in sorted(out, key=lambda x: x["start"]):
        if f["start"] in seen:
            continue
        seen.add(f["start"])
        uniq.append(f)
    return uniq


# --------------------------------------------------------------------------
# 메인
# --------------------------------------------------------------------------
def build() -> dict:
    now = datetime.now(KST)
    print(f"[1/6] 지수·환율·해외 지표 수집 ({now:%Y-%m-%d %H:%M} KST)")
    indicators = fetch_indicators()

    domestic = indicators.get("domestic", {})
    fx = indicators.get("fx", {})

    if "FX_USDKRW" not in fx:
        fallback = safe("fx_fallback", fetch_fx_fallback)
        if fallback:
            fx["FX_USDKRW"] = fallback

    print("[2/6] 삼성전자·SK하이닉스 현재가")
    leaders = fetch_stocks(["005930", "000660"])

    print("[3/6] 투자자별 매매동향 (코스피·코스닥·선물)")
    investor = fetch_investor_trend()

    print("[4/6] 거래대금·상승률·순매수 상위 종목")
    ranking = {}
    for market in ("KOSPI", "KOSDAQ"):
        ranking[market] = {
            "trading_value": _only_stocks(fetch_ranking(market, "priceTop", 100)),
            "gainers": _only_stocks(fetch_ranking(market, "up", 100)),
            "foreign_net_buy": _only_stocks(fetch_ranking(market, "foreignPureBuy", 15)),
            "institution_net_buy": _only_stocks(fetch_ranking(market, "organizationPureBuy", 15)),
        }

    print("[5/6] 업종·테마 순위")
    sectors = fetch_sectors()

    print("[6/6] 증시 일정")
    calendar = fetch_calendar()

    # 거래대금/상승률 상위는 30개만 저장 (JSON 용량 관리)
    for market in ranking:
        for key in ("trading_value", "gainers"):
            ranking[market][key] = ranking[market][key][:30]

    if not any(ranking[m]["foreign_net_buy"] for m in ranking):
        NOTES.append("외국인 순매수 상위 종목은 네이버 증권 순매수 순위 기준이며, 종목별 순매수 금액은 공개 API에 없습니다.")

    trading_date = None
    if investor.get("KOSPI", {}).get("latest"):
        trading_date = investor["KOSPI"]["latest"]["date"]
    elif domestic.get("KOSPI", {}).get("as_of"):
        trading_date = domestic["KOSPI"]["as_of"][:10]

    market_status = {
        "kospi": domestic.get("KOSPI", {}).get("market_status"),
        "kosdaq": domestic.get("KOSDAQ", {}).get("market_status"),
    }

    data = {
        "meta": {
            "generated_at": now.isoformat(timespec="seconds"),
            "generated_at_utc": datetime.now(UTC).isoformat(timespec="seconds"),
            "trading_date": trading_date,
            "market_status": market_status,
            "sources": [
                "네이버 증권 공개 API (stock.naver.com, polling.finance.naver.com)",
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
            },
            "us_futures": {
                "nasdaq100": indicators.get("world_futures", {}).get("NQcv1"),
                "sp500": indicators.get("world_futures", {}).get("EScv1"),
            },
            "leaders": leaders,
        },
        "investor": investor,
        "ranking": ranking,
        "sectors": sectors,
        "calendar": calendar,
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

    # 요약 출력
    m = data["market"]
    def line(label, item):
        if not item:
            return f"  {label:14s} -"
        return (f"  {label:14s} {item.get('price')} "
                f"({item.get('change')}, {item.get('change_rate')}%) "
                f"[{item.get('market_status')}]")

    print("\n=== 수집 결과 요약 ===")
    print(line("코스피", m["kospi"]))
    print(line("코스닥", m["kosdaq"]))
    print(line("원/달러", m["fx_usd_krw"]))
    print(line("나스닥100선물", (m["us_futures"] or {}).get("nasdaq100")))
    print(line("S&P500선물", (m["us_futures"] or {}).get("sp500")))
    print(line("나스닥종합", (m["us"] or {}).get("nasdaq")))
    for s in m.get("leaders") or []:
        print(line(s.get("name") or "종목", s))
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
    print(f"  거래대금 상위 코스피 1위: "
          f"{(data['ranking']['KOSPI']['trading_value'] or [{}])[0].get('name')}")
    print(f"  업종 1위: {(data['sectors']['industries'] or [{}])[0].get('name')} "
          f"/ 테마 1위: {(data['sectors']['themes'] or [{}])[0].get('name')}")
    print(f"  이번 주 일정 {len(data['calendar']['week']['events'])}건, "
          f"이번 달 {len(data['calendar']['month']['events'])}건")
    print(f"  오류 {len(data['meta']['errors'])}건")
    print(f"\n저장: {args.out}")
    return 0 if not data["meta"]["errors"] else 0


if __name__ == "__main__":
    sys.exit(main())
