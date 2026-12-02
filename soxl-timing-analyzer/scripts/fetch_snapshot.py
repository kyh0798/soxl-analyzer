#!/usr/bin/env python3
"""
SOXL ETF Timing Analyzer - Zero-Dependency Snapshot Fetcher for GitHub Actions / Pages PWA
Generates:
  - web/data/snapshot.json  (10y daily SOXL, SOXX, ^SOX, ^VIX, ^TNX, QQQ)
  - web/data/intraday.json  (60d 15m SOXL, SOXX, ^VIX)
  - web/data/news.json      (Semiconductor / AI / Bond / Macro RSS with sentiment)
Uses Python 3 standard library only (no pip install required).
"""
from __future__ import annotations

import datetime as dt
import email.utils
import html
import json
import os
import re
import sys
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from zoneinfo import ZoneInfo

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)
ET_TZ = ZoneInfo("America/New_York")
KST_TZ = ZoneInfo("Asia/Seoul")

SYMBOL_SPECS = [
    {"Key": "SOXL", "Yahoo": "SOXL", "Stooq": "soxl.us", "Name": "Direxion Daily Semiconductor Bull 3X"},
    {"Key": "SOXX", "Yahoo": "SOXX", "Stooq": "soxx.us", "Name": "iShares Semiconductor ETF"},
    {"Key": "SOX",  "Yahoo": "^SOX", "Stooq": "^sox",    "Name": "PHLX Semiconductor Index"},
    {"Key": "VIX",  "Yahoo": "^VIX", "Stooq": "^vix",    "Name": "CBOE Volatility Index"},
    {"Key": "TNX",  "Yahoo": "^TNX", "Stooq": "10usy.b", "Name": "US 10-Year Treasury Yield"},
    {"Key": "QQQ",  "Yahoo": "QQQ",  "Stooq": "qqq.us",  "Name": "Invesco QQQ Trust"},
]

INTRADAY_SPECS = [
    {"Key": "SOXL", "Yahoo": "SOXL", "Name": "Direxion Daily Semiconductor Bull 3X"},
    {"Key": "SOXX", "Yahoo": "SOXX", "Name": "iShares Semiconductor ETF"},
    {"Key": "VIX",  "Yahoo": "^VIX", "Name": "CBOE Volatility Index"},
]

NEWS_FEEDS = [
    ("semi",  "반도체",    "ko", 8, "미국 반도체 엔비디아 TSMC 브로드컴 마이크론 SOXL when:3d"),
    ("ai",    "AI",        "ko", 7, "미국 AI 인공지능 데이터센터 빅테크 반도체 when:3d"),
    ("bond",  "채권·금리", "ko", 7, "미국 국채 금리 10년물 연준 FOMC 파월 when:3d"),
    ("macro", "거시·증시", "ko", 6, "나스닥 CPI 관세 고용 미국 증시 반도체 when:3d"),
    ("semi",  "반도체",    "en", 6, "semiconductor NVIDIA TSMC AMD Broadcom SOXL when:2d"),
    ("ai",    "AI",        "en", 5, "AI chip data center hyperscaler NVIDIA when:2d"),
    ("bond",  "채권·금리", "en", 5, "US Treasury yield 10-year bond Fed rate FOMC when:2d"),
]

POS_PATTERNS = [
    "급등", "상승", "반등", "강세", "호실적", "서프라이즈", "사상 최대", "신고가",
    "금리 인하", "인하 기대", "수주", "돌파", "목표가 상향", "투자의견 상향", "훈풍", "랠리", "수혜", "확대",
    "rally", "soar", "jump", "gain", "beat", "record high", "rate cut", "dovish",
    "upgrade", "bullish", "strong demand", "breakout", "boom", "outperform", "optimism",
]
NEG_PATTERNS = [
    "급락", "하락", "약세", "폭락", "우려", "쇼크", "규제", "수출 통제", "관세",
    "금리 상승", "금리 급등", "국채 금리 급등", "인플레이션", "매파", "하향", "경고", "충격",
    "위축", "둔화", "매도세", "공포", "전쟁", "정점론", "고점론",
    "plunge", "drop", "fall", "slump", "selloff", "sell-off", "tariff", "ban",
    "export control", "curb", "yield jump", "yield surge", "pce surge", "cpi surge",
    "inflation", "hawkish", "downgrade", "miss", "fear", "recession", "warning", "crash", "tumble",
]


def http_get_text(url: str, accept: str = "application/json", timeout: int = 15) -> str:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": accept,
            "Accept-Encoding": "identity",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="replace")


def unix_to_et(ts: int, with_time: bool = False) -> str:
    d = dt.datetime.fromtimestamp(ts, tz=dt.timezone.utc).astimezone(ET_TZ)
    return d.strftime("%Y-%m-%d %H:%M" if with_time else "%Y-%m-%d")


def fetch_yahoo_daily(spec: dict, range_str: str = "10y") -> tuple[str, dict | None, str | None]:
    sym = spec["Yahoo"]
    enc = urllib.parse.quote(sym, safe="")
    last_err = None
    for host in ("query1.finance.yahoo.com", "query2.finance.yahoo.com"):
        url = f"https://{host}/v8/finance/chart/{enc}?range={range_str}&interval=1d&includePrePost=false&events=div%2Csplits"
        try:
            data = json.loads(http_get_text(url, timeout=15))
            res_list = (data.get("chart") or {}).get("result") or []
            if not res_list:
                raise RuntimeError("Empty chart result")
            res = res_list[0]
            meta = res.get("meta") or {}
            timestamps = res.get("timestamp") or []
            quote = ((res.get("indicators") or {}).get("quote") or [{}])[0]
            adj_wrap = (res.get("indicators") or {}).get("adjclose") or []
            adj_list = adj_wrap[0].get("adjclose") if adj_wrap else None

            opens = quote.get("open") or []
            highs = quote.get("high") or []
            lows = quote.get("low") or []
            closes = quote.get("close") or []
            vols = quote.get("volume") or []

            bars: list[dict] = []
            seen: dict[str, int] = {}
            for i, ts in enumerate(timestamps):
                c = closes[i] if i < len(closes) else None
                if c is None or c <= 0:
                    continue
                o = opens[i] if i < len(opens) and opens[i] is not None else c
                hi = highs[i] if i < len(highs) and highs[i] is not None else max(o, c)
                lo = lows[i] if i < len(lows) and lows[i] is not None else min(o, c)
                v = vols[i] if i < len(vols) and vols[i] is not None else 0

                adj = float(c)
                if adj_list and i < len(adj_list) and adj_list[i] is not None and float(adj_list[i]) > 0:
                    adj = float(adj_list[i])
                factor = 1.0 if sym.startswith("^") else (adj / float(c))

                d_str = unix_to_et(int(ts), with_time=False)
                bar = {
                    "d": d_str,
                    "o": round(float(o) * factor, 4),
                    "h": round(float(hi) * factor, 4),
                    "l": round(float(lo) * factor, 4),
                    "c": round(float(c) * factor, 4),
                    "rc": round(float(c), 4),
                    "v": int(v),
                }
                if d_str in seen:
                    bars[seen[d_str]] = bar
                else:
                    seen[d_str] = len(bars)
                    bars.append(bar)

            if len(bars) < 30:
                raise RuntimeError(f"Insufficient bars ({len(bars)})")

            return spec["Key"], {
                "source": "yahoo",
                "symbol": sym,
                "name": spec["Name"],
                "currency": meta.get("currency", "USD"),
                "regularMarketPrice": meta.get("regularMarketPrice", bars[-1]["c"]),
                "previousClose": meta.get("chartPreviousClose", bars[-2]["c"] if len(bars) >= 2 else bars[-1]["c"]),
                "exchangeName": meta.get("exchangeName", ""),
                "bars": bars,
            }, None
        except Exception as exc:
            last_err = str(exc)

    # Stooq CSV fallback
    try:
        stooq_enc = urllib.parse.quote(spec["Stooq"], safe="")
        csv_text = http_get_text(f"https://stooq.com/q/d/l/?s={stooq_enc}&i=d", accept="text/csv,*/*", timeout=15)
        lines = [ln.strip() for ln in csv_text.splitlines() if ln.strip()]
        if len(lines) < 40 or not lines[0].startswith("Date,"):
            raise RuntimeError("Invalid Stooq CSV")
        cutoff = (dt.date.today() - dt.timedelta(days=3653)).isoformat()
        bars = []
        for ln in lines[1:]:
            parts = ln.split(",")
            if len(parts) < 5 or parts[0] < cutoff:
                continue
            o, h, l, c = map(float, parts[1:5])
            v = int(float(parts[5])) if len(parts) >= 6 and parts[5] else 0
            if c <= 0:
                continue
            bars.append({"d": parts[0], "o": round(o, 4), "h": round(h, 4), "l": round(l, 4), "c": round(c, 4), "rc": round(c, 4), "v": v})
        if len(bars) < 30:
            raise RuntimeError("Insufficient Stooq bars")
        return spec["Key"], {
            "source": "stooq",
            "symbol": spec["Stooq"],
            "name": spec["Name"],
            "currency": "USD",
            "regularMarketPrice": bars[-1]["c"],
            "previousClose": bars[-2]["c"],
            "exchangeName": "STOOQ",
            "bars": bars,
        }, None
    except Exception as s_exc:
        return spec["Key"], None, f"{spec['Key']}: Yahoo({last_err}) | Stooq({s_exc})"


def fetch_yahoo_intraday(spec: dict, range_str: str = "60d", interval: str = "15m") -> tuple[str, dict | None, str | None]:
    sym = spec["Yahoo"]
    enc = urllib.parse.quote(sym, safe="")
    last_err = None
    for host in ("query1.finance.yahoo.com", "query2.finance.yahoo.com"):
        url = f"https://{host}/v8/finance/chart/{enc}?range={range_str}&interval={interval}&includePrePost=false"
        try:
            data = json.loads(http_get_text(url, timeout=15))
            res_list = (data.get("chart") or {}).get("result") or []
            if not res_list:
                raise RuntimeError("Empty intraday result")
            res = res_list[0]
            meta = res.get("meta") or {}
            timestamps = res.get("timestamp") or []
            quote = ((res.get("indicators") or {}).get("quote") or [{}])[0]
            opens = quote.get("open") or []
            highs = quote.get("high") or []
            lows = quote.get("low") or []
            closes = quote.get("close") or []
            vols = quote.get("volume") or []

            bars: list[dict] = []
            seen: dict[str, int] = {}
            for i, ts in enumerate(timestamps):
                c = closes[i] if i < len(closes) else None
                if c is None or c <= 0:
                    continue
                o = opens[i] if i < len(opens) and opens[i] is not None else c
                hi = highs[i] if i < len(highs) and highs[i] is not None else max(o, c)
                lo = lows[i] if i < len(lows) and lows[i] is not None else min(o, c)
                v = vols[i] if i < len(vols) and vols[i] is not None else 0
                d_str = unix_to_et(int(ts), with_time=True)
                bar = {
                    "d": d_str,
                    "o": round(float(o), 4),
                    "h": round(float(hi), 4),
                    "l": round(float(lo), 4),
                    "c": round(float(c), 4),
                    "rc": round(float(c), 4),
                    "v": int(v),
                }
                if d_str in seen:
                    bars[seen[d_str]] = bar
                else:
                    seen[d_str] = len(bars)
                    bars.append(bar)
            if len(bars) < 10:
                raise RuntimeError(f"Insufficient intraday bars ({len(bars)})")
            return spec["Key"], {
                "source": "yahoo",
                "symbol": sym,
                "name": spec["Name"],
                "interval": interval,
                "regularMarketPrice": meta.get("regularMarketPrice", bars[-1]["c"]),
                "previousClose": meta.get("chartPreviousClose", bars[0]["c"]),
                "bars": bars,
            }, None
        except Exception as exc:
            last_err = str(exc)
    return spec["Key"], None, f"{spec['Key']}: {last_err}"


def classify_sentiment(title: str, category: str) -> tuple[str, str]:
    t = (title or "").lower()
    is_rate_shock = (
        (category == "bond" or bool(re.search(r"yield|treasury|pce|cpi|inflation|국채|금리|물가", t)))
        and bool(re.search(r"surge|jump|rise|soar|급등|상승|치솟", t))
    )
    if is_rate_shock:
        return "negative", "악재·경계"
    pos = sum(1 for p in POS_PATTERNS if p in t) + (1 if "surge" in t and not is_rate_shock else 0)
    neg = sum(1 for n in NEG_PATTERNS if n in t)
    if pos > neg:
        return "positive", "호재 우위"
    if neg > pos:
        return "negative", "악재·경계"
    return "neutral", "중립·속보"


def fetch_rss_feed(feed_spec: tuple) -> tuple[list[dict], str | None]:
    cat, label, lang, max_items, query = feed_spec
    q_enc = urllib.parse.quote(query, safe="")
    if lang == "ko":
        url = f"https://news.google.com/rss/search?q={q_enc}&hl=ko&gl=KR&ceid=KR:ko"
    else:
        url = f"https://news.google.com/rss/search?q={q_enc}&hl=en-US&gl=US&ceid=US:en"
    try:
        raw = http_get_text(url, accept="application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8", timeout=12)
        root = ET.fromstring(raw)
        items = []
        for idx, node in enumerate(root.findall("./channel/item")[:max_items]):
            raw_title = html.unescape((node.findtext("title") or "").strip())
            if not raw_title:
                continue
            source_name = (node.findtext("source") or "").strip()
            clean_title = raw_title
            dash_idx = raw_title.rfind(" - ")
            if dash_idx > 12:
                tail = raw_title[dash_idx + 3:].strip()
                if 0 < len(tail) <= 45:
                    if not source_name:
                        source_name = tail
                    clean_title = raw_title[:dash_idx].strip()
            if not source_name:
                source_name = "구글 뉴스" if lang == "ko" else "US Market News"
            link = (node.findtext("link") or "").strip()
            if not link:
                continue

            pub_str = (node.findtext("pubDate") or "").strip()
            try:
                parsed_dt = email.utils.parsedate_to_datetime(pub_str)
                if parsed_dt.tzinfo is None:
                    parsed_dt = parsed_dt.replace(tzinfo=dt.timezone.utc)
                pub_unix = int(parsed_dt.timestamp())
                pub_local = parsed_dt.astimezone(KST_TZ).strftime("%m-%d %H:%M")
            except Exception:
                now_kst = dt.datetime.now(KST_TZ)
                pub_unix = int(now_kst.timestamp()) - idx * 60
                pub_local = now_kst.strftime("%m-%d %H:%M")

            sent_code, sent_label = classify_sentiment(clean_title, cat)
            items.append({
                "title": clean_title,
                "link": link,
                "source": source_name,
                "category": cat,
                "categoryLabel": label,
                "lang": lang,
                "pubUnix": pub_unix,
                "pubTime": pub_local,
                "sentiment": sent_code,
                "sentimentLabel": sent_label,
            })
        return items, None
    except Exception as exc:
        return [], f"{label}({lang}): {exc}"


def main() -> int:
    root_dir = Path(__file__).resolve().parent.parent
    out_dir = root_dir / "web" / "data"
    out_dir.mkdir(parents=True, exist_ok=True)
    now_kst = dt.datetime.now(KST_TZ)
    now_str = now_kst.strftime("%Y-%m-%d %H:%M:%S")
    now_epoch = int(dt.datetime.now(dt.timezone.utc).timestamp())

    # 1. Fetch Daily 10y Snapshot in parallel
    series_map: dict[str, dict] = {}
    daily_warnings: list[str] = []
    daily_sources: set[str] = set()
    with ThreadPoolExecutor(max_workers=6) as ex:
        futs = [ex.submit(fetch_yahoo_daily, spec, "10y") for spec in SYMBOL_SPECS]
        for f in as_completed(futs):
            key, data, err = f.result()
            if data:
                series_map[key] = data
                daily_sources.add("Yahoo Finance" if data["source"] == "yahoo" else "Stooq")
            if err:
                daily_warnings.append(err)

    if "SOXL" not in series_map:
        print(f"[ERROR] SOXL daily fetch failed: {daily_warnings}", file=sys.stderr)
        return 1
    if "SOXX" not in series_map and "SOX" in series_map:
        series_map["SOXX"] = series_map["SOX"]

    ordered_series = {spec["Key"]: series_map[spec["Key"]] for spec in SYMBOL_SPECS if spec["Key"] in series_map}
    snapshot_payload = {
        "ok": True,
        "range": "10y",
        "fetchedAt": now_str,
        "fetchedAtEpoch": now_epoch,
        "sources": sorted(daily_sources),
        "warnings": daily_warnings,
        "series": ordered_series,
    }
    (out_dir / "snapshot.json").write_text(json.dumps(snapshot_payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"[OK] snapshot.json written ({len(ordered_series['SOXL']['bars'])} SOXL daily bars)")

    # 2. Fetch 15m Intraday Snapshot in parallel
    intra_map: dict[str, dict] = {}
    intra_warnings: list[str] = []
    with ThreadPoolExecutor(max_workers=3) as ex:
        futs = [ex.submit(fetch_yahoo_intraday, spec, "60d", "15m") for spec in INTRADAY_SPECS]
        for f in as_completed(futs):
            key, data, err = f.result()
            if data:
                intra_map[key] = data
            if err:
                intra_warnings.append(err)

    if "SOXL" in intra_map:
        ordered_intra = {spec["Key"]: intra_map[spec["Key"]] for spec in INTRADAY_SPECS if spec["Key"] in intra_map}
        intra_payload = {
            "ok": True,
            "interval": "15m",
            "range": "60d",
            "isIntraday": True,
            "fetchedAt": now_str,
            "sources": ["Yahoo Finance"],
            "warnings": intra_warnings,
            "series": ordered_intra,
        }
        (out_dir / "intraday.json").write_text(json.dumps(intra_payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        print(f"[OK] intraday.json written ({len(ordered_intra['SOXL']['bars'])} SOXL 15m bars)")

    # 3. Fetch News RSS in parallel
    all_news: list[dict] = []
    seen_keys: set[str] = set()
    news_warnings: list[str] = []
    with ThreadPoolExecutor(max_workers=7) as ex:
        futs = [ex.submit(fetch_rss_feed, feed) for feed in NEWS_FEEDS]
        for f in as_completed(futs):
            items, err = f.result()
            if err:
                news_warnings.append(err)
            for it in items:
                norm = re.sub(r"[\W_]+", "", it["title"].lower())
                if len(norm) > 8 and norm not in seen_keys:
                    seen_keys.add(norm)
                    all_news.append(it)

    all_news.sort(key=lambda x: x["pubUnix"], reverse=True)
    top_news = all_news[:40]
    pos_cnt = sum(1 for x in top_news if x["sentiment"] == "positive")
    neg_cnt = sum(1 for x in top_news if x["sentiment"] == "negative")
    neu_cnt = len(top_news) - pos_cnt - neg_cnt
    news_payload = {
        "ok": True,
        "fetchedAt": now_str,
        "fetchedAtEpoch": now_epoch,
        "refreshIntervalMinutes": 60,
        "sources": ["Google News RSS"],
        "warnings": news_warnings,
        "summary": {"total": len(top_news), "positive": pos_cnt, "negative": neg_cnt, "neutral": neu_cnt},
        "items": top_news,
    }
    (out_dir / "news.json").write_text(json.dumps(news_payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"[OK] news.json written ({len(top_news)} headlines)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
