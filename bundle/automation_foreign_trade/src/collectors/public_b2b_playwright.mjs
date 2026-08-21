import { chromium } from "playwright";
import * as cheerio from "cheerio";
import TurndownService from "turndown";
import { readFile } from "node:fs/promises";
import { isPathAllowedByRobots } from "../utils/robots.mjs";

export class PublicB2BCollector {
  constructor({ sourceConfigPath, minDelayMs = 1200, maxDelayMs = 2600 }) {
    this.sourceConfigPath = sourceConfigPath;
    this.minDelayMs = minDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.turndown = new TurndownService();
  }

  async init() {
    const raw = await readFile(this.sourceConfigPath, "utf-8");
    this.sourceConfig = JSON.parse(raw);
  }

  async collect({ keyword, sourceId, limit = 20 }) {
    const source = this.sourceConfig.sources.find((item) => item.id === sourceId);
    if (!source) {
      throw new Error(`Unknown source: ${sourceId}`);
    }

    const robots = await isPathAllowedByRobots(source.baseUrl);
    if (!robots.allowed) {
      throw new Error(`robots.txt blocks scraping for ${source.baseUrl}: ${robots.reason}`);
    }

    const searchUrl = source.searchUrlTemplate.replace("{query}", encodeURIComponent(keyword));

    const html = await this.fetchWithFallback(searchUrl);
    const leads = extractLeadsFromHtml({
      html,
      source,
      limit,
      keyword,
      turndown: this.turndown
    });

    return dedupeByHost(leads);
  }

  async fetchWithFallback(url) {
    try {
      return await this.fetchWithPlaywright(url);
    } catch (_error) {
      return this.fetchWithHttp(url);
    }
  }

  async fetchWithPlaywright(url) {
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      locale: "en-US"
    });

    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
      await page.waitForTimeout(randomBetween(this.minDelayMs, this.maxDelayMs));
      return await page.content();
    } finally {
      await page.close();
      await browser.close();
    }
  }

  async fetchWithHttp(url) {
    const response = await fetch(url, {
      headers: {
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        "accept-language": "en-US,en;q=0.9"
      }
    });

    if (!response.ok) {
      throw new Error(`HTTP fetch failed with status ${response.status} for ${url}`);
    }

    return response.text();
  }
}

function extractLeadsFromHtml({ html, source, limit, keyword, turndown }) {
  const $ = cheerio.load(html);
  const nodes = $(source.listItemSelector).slice(0, limit).toArray();
  return nodes
    .map((node) => {
      const root = $(node);
      const title = root.find(source.titleSelector).first().text().trim();
      const linkNode = root.find(source.linkSelector).first();
      const snippetNode = root.find(source.snippetSelector).first();
      const rawUrl = linkNode.attr("href") || "";
      const url = toAbsoluteUrl(source.baseUrl, rawUrl);
      const snippetHtml = $.html(snippetNode);
      const snippetText = snippetNode.text().trim();

      return {
        keyword,
        companyName: cleanCompanyName(title),
        url,
        businessSummary: turndown.turndown(snippetHtml || snippetText || "").trim(),
        country: null,
        email: null,
        phone: null,
        sourceId: source.id,
        sourceLabel: source.label
      };
    })
    .filter((lead) => lead.companyName && lead.url);
}

function cleanCompanyName(title) {
  for (const separator of ["|", "-", "–", "—"]) {
    if (title.includes(separator)) {
      return title.split(separator, 1)[0].trim();
    }
  }
  return title.trim();
}

function dedupeByHost(leads) {
  const seen = new Set();
  const result = [];
  for (const lead of leads) {
    try {
      const host = new URL(lead.url).hostname.replace(/^www\./, "");
      if (seen.has(host)) {
        continue;
      }
      seen.add(host);
      result.push(lead);
    } catch {
      continue;
    }
  }
  return result;
}

function randomBetween(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function toAbsoluteUrl(baseUrl, maybeRelativeUrl) {
  if (!maybeRelativeUrl) {
    return "";
  }

  try {
    return new URL(maybeRelativeUrl, baseUrl).toString();
  } catch {
    return "";
  }
}
