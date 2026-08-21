from __future__ import annotations

import html
import json
import random
import re
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from html.parser import HTMLParser
from typing import Iterable
from urllib.parse import parse_qs, quote_plus, urlparse
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


GOOGLE_SEARCH_URL = "https://www.google.com/search?hl=en&num={num}&q={query}"
BING_SEARCH_URL = "https://www.bing.com/search?setlang=en-us&count={num}&q={query}"
USER_AGENTS = [
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0 Safari/537.36",
]
EMAIL_RE = re.compile(r"\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b", re.I)
PHONE_RE = re.compile(r"(?:(?:\+\d{1,3}[\s\-]?)?(?:\(?\d{2,4}\)?[\s\-]?){2,5}\d{2,4})")
BLOCKED_HOST_KEYWORDS = {
    "amazon",
    "walmart",
    "target",
    "bestbuy",
    "newegg",
    "wayfair",
    "homedepot",
    "ebay",
    "aliexpress",
    "temu",
    "pcmag",
    "tomsguide",
    "reddit",
    "youtube",
    "facebook",
    "instagram",
    "zhihu",
    "miniusa",
    "mini.com",
    "bmw",
}
BLOCKED_TITLE_KEYWORDS = {
    "review",
    "reviews",
    "best",
    "top 10",
    "amazon",
    "walmart",
    "target",
    "mini cooper",
    "car",
    "cars",
    "automotive",
}


@dataclass
class SearchResult:
    title: str
    url: str
    snippet: str


@dataclass
class RawLead:
    company_name: str
    website_url: str
    email: str | None
    phone: str | None
    business_summary: str | None
    country: str | None
    source_url: str
    keyword: str
    channel: str = "Google"


class GoogleResultsParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self._in_anchor = False
        self._anchor_href: str | None = None
        self._anchor_text: list[str] = []
        self._in_div = False
        self._div_text: list[str] = []
        self._last_anchor: SearchResult | None = None
        self.results: list[SearchResult] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attrs_map = dict(attrs)
        if tag == "a":
            href = attrs_map.get("href")
            if href and href.startswith("/url?q="):
                self._in_anchor = True
                self._anchor_href = href
                self._anchor_text = []
        elif tag == "div" and self._last_anchor is not None:
            self._in_div = True
            self._div_text = []

    def handle_endtag(self, tag: str) -> None:
        if tag == "a" and self._in_anchor:
            href = self._anchor_href or ""
            url = parse_qs(urlparse(href).query).get("q", [""])[0]
            title = " ".join("".join(self._anchor_text).split())
            if url and title and not self._is_google_domain(url):
                self._last_anchor = SearchResult(title=html.unescape(title), url=url, snippet="")
            else:
                self._last_anchor = None
            self._in_anchor = False
            self._anchor_href = None
            self._anchor_text = []
        elif tag == "div" and self._in_div:
            snippet = " ".join("".join(self._div_text).split())
            if self._last_anchor and snippet:
                self._last_anchor.snippet = html.unescape(snippet)
                self.results.append(self._last_anchor)
                self._last_anchor = None
            self._in_div = False
            self._div_text = []

    def handle_data(self, data: str) -> None:
        if self._in_anchor:
            self._anchor_text.append(data)
        elif self._in_div:
            self._div_text.append(data)

    @staticmethod
    def _is_google_domain(url: str) -> bool:
        netloc = urlparse(url).netloc.lower()
        return "google." in netloc or "youtube.com" in netloc


class GoogleCollector:
    def __init__(self, request_timeout: int = 20, pause_seconds: float = 1.2, engine: str = "google") -> None:
        self.request_timeout = request_timeout
        self.pause_seconds = pause_seconds
        self.engine = engine

    def collect(self, keyword: str, limit: int, country: str | None = None) -> list[RawLead]:
        results = self.search(keyword=keyword, limit=limit)
        leads: list[RawLead] = []
        for result in results[:limit]:
            if not self.is_candidate_result(result):
                continue
            page = ""
            if self.engine == "google":
                try:
                    page = self.fetch_page(result.url)
                except (HTTPError, URLError, TimeoutError, ValueError):
                    page = ""
            email = self.extract_first(EMAIL_RE, page) if page else None
            phone = self.extract_phone(page) if page else None
            business_summary = self.extract_summary(page, result.snippet) if page else (result.snippet.strip() or None)
            company_name = self.derive_company_name(result.title, result.url)
            leads.append(
                RawLead(
                    company_name=company_name,
                    website_url=result.url,
                    email=email,
                    phone=phone,
                    business_summary=business_summary,
                    country=country,
                    source_url=result.url,
                    keyword=keyword,
                    channel="Bing" if self.engine == "bing" else "Google",
                )
            )
            if self.engine == "google":
                time.sleep(self.pause_seconds)
        return self._dedupe(leads)

    def search(self, keyword: str, limit: int) -> list[SearchResult]:
        num = max(10, min(limit * 2, 50))
        if self.engine == "bing":
            return self.search_bing(keyword=keyword, limit=limit)
        url = GOOGLE_SEARCH_URL.format(num=num, query=quote_plus(keyword))
        content = self.fetch_page(url)
        parser = GoogleResultsParser()
        parser.feed(content)
        return self._unique_results(parser.results)

    def search_bing(self, keyword: str, limit: int) -> list[SearchResult]:
        num = max(10, min(limit * 2, 50))
        url = f"https://www.bing.com/search?format=rss&setlang=en-us&count={num}&q={quote_plus(keyword)}"
        content = self.fetch_page(url)
        root = ET.fromstring(content)
        results: list[SearchResult] = []
        for item in root.findall("./channel/item"):
            title = (item.findtext("title") or "").strip()
            raw_url = (item.findtext("link") or "").strip()
            snippet = (item.findtext("description") or "").strip()
            if not raw_url or self._is_search_engine_domain(raw_url):
                continue
            results.append(SearchResult(title=html.unescape(title), url=raw_url, snippet=html.unescape(snippet)))
        return self._unique_results(results[:limit])

    def fetch_page(self, url: str) -> str:
        headers = {
            "User-Agent": random.choice(USER_AGENTS),
            "Accept-Language": "en-US,en;q=0.9",
        }
        request = Request(url, headers=headers)
        with urlopen(request, timeout=self.request_timeout) as response:
            charset = response.headers.get_content_charset() or "utf-8"
            return response.read().decode(charset, errors="ignore")

    def derive_company_name(self, title: str, url: str) -> str:
        for separator in ("|", "-", "–", "—"):
            if separator in title:
                candidate = title.split(separator, 1)[0].strip()
                if candidate:
                    return candidate
        host = urlparse(url).netloc.lower()
        host = host.removeprefix("www.")
        return host.split(".")[0].replace("-", " ").replace("_", " ").title()

    def extract_summary(self, page: str, fallback: str) -> str | None:
        meta_patterns = [
            r'<meta[^>]+name=["\']description["\'][^>]+content=["\']([^"\']+)["\']',
            r'<meta[^>]+property=["\']og:description["\'][^>]+content=["\']([^"\']+)["\']',
        ]
        for pattern in meta_patterns:
            match = re.search(pattern, page, re.I)
            if match:
                return html.unescape(match.group(1).strip())
        return fallback.strip() or None

    @staticmethod
    def extract_first(pattern: re.Pattern[str], text: str) -> str | None:
        match = pattern.search(text)
        return match.group(0) if match else None

    @staticmethod
    def extract_phone(text: str) -> str | None:
        for match in PHONE_RE.findall(text):
            digits = re.sub(r"\D", "", match)
            if len(digits) >= 7:
                return match.strip()
        return None

    @staticmethod
    def _unique_results(results: Iterable[SearchResult]) -> list[SearchResult]:
        unique: list[SearchResult] = []
        seen: set[str] = set()
        for result in results:
            normalized = result.url.rstrip("/")
            if normalized in seen:
                continue
            seen.add(normalized)
            unique.append(result)
        return unique

    @staticmethod
    def _is_search_engine_domain(url: str) -> bool:
        netloc = urlparse(url).netloc.lower()
        return any(
            domain in netloc
            for domain in ("google.", "youtube.com", "bing.com", "microsoft.com")
        )

    @staticmethod
    def _dedupe(leads: Iterable[RawLead]) -> list[RawLead]:
        unique: list[RawLead] = []
        seen: set[str] = set()
        for lead in leads:
            host = urlparse(lead.website_url).netloc.lower().removeprefix("www.")
            key = host or lead.company_name.lower()
            if key in seen:
                continue
            seen.add(key)
            unique.append(lead)
        return unique

    def is_candidate_result(self, result: SearchResult) -> bool:
        host = urlparse(result.url).netloc.lower().removeprefix("www.")
        title_text = f"{result.title} {result.snippet}".lower()
        if any(keyword in host for keyword in BLOCKED_HOST_KEYWORDS):
            return False
        if any(keyword in title_text for keyword in BLOCKED_TITLE_KEYWORDS):
            return False
        return True

    @staticmethod
    def to_json(leads: Iterable[RawLead]) -> str:
        return json.dumps([lead.__dict__ for lead in leads], ensure_ascii=False, indent=2)
