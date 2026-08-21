import { chromium } from "playwright";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { LarkBaseWriterNode } from "./lark/base_writer_node.mjs";

const GOOGLE_HOME = "https://www.google.com/ncr";
const DEFAULT_CHROME_PATH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HARD_BLOCKED_HOST_KEYWORDS = [
  "amazon",
  "walmart",
  "target",
  "bestbuy",
  "newegg",
  "wayfair",
  "homedepot",
  "ebay",
  "temu",
  "reddit",
  "youtube",
  "facebook",
  "instagram",
  "pcmag",
  "tomsguide",
  "cnet",
  "zhihu",
  "bmw",
  "miniusa",
  "mini.com"
];
const SOFT_BLOCKED_HOST_KEYWORDS = [
  "aliexpress",
  "dickssportinggoods",
  "consumerreports",
  "nytimes",
  "forbes",
  "cnn",
  "wired"
];
const PREFERRED_HOST_KEYWORDS = [
  "tradewheel",
  "globalsources",
  "made-in-china",
  "alibaba",
  "exportersindia",
  "tradeindia",
  "manufacturer",
  "supplier",
  "wholesale",
  "b2b"
];
const PREFERRED_TEXT_KEYWORDS = [
  "importer",
  "buyer",
  "buyers",
  "distributor",
  "wholesaler",
  "supplier",
  "manufacturer",
  "procurement",
  "sourcing",
  "trade lead",
  "bulk",
  "oem",
  "odm"
];

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      args[key] = true;
      continue;
    }
    args[key] = next;
    i += 1;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv);
  const keyword = args.keyword;
  const limit = Number(args.limit || 10);
  const pages = Math.max(1, Number(args.pages || 3));
  const dryRun = Boolean(args["dry-run"]);
  const debug = Boolean(args.debug);
  const captchaWait = Boolean(args["captcha-wait"]);
  const country = args.country || null;
  const manualSeconds = Number(args["manual-seconds"] || 0);
  const chromePath = args["chrome-path"] || DEFAULT_CHROME_PATH;
  const keywordRecordId = args["keyword-record-id"];
  const executionRecordId = args["execution-record-id"];

  if (!keyword) {
    throw new Error("Missing --keyword");
  }

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const root = resolve(scriptDir, "..");
  const userDataDir = resolve(root, ".chrome-profile");

  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: chromePath,
    headless: false,
    viewport: { width: 1440, height: 900 },
    locale: "en-US",
    args: ["--disable-blink-features=AutomationControlled"]
  });

  const page = context.pages()[0] || (await context.newPage());

  try {
    await page.goto(GOOGLE_HOME, { waitUntil: "domcontentloaded", timeout: 45000 });
    await maybeAcceptConsent(page);
    await randomPause(page);

    const searchInput = page.locator('textarea[name="q"], input[name="q"]').first();
    await searchInput.waitFor({ timeout: 20000 });
    await searchInput.click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
    await searchInput.fill("");
    await randomPause(page, 300, 700);
    await searchInput.type(keyword, { delay: randomBetween(60, 140) });
    await randomPause(page, 300, 700);
    await page.keyboard.press("Enter");

    await page.waitForLoadState("domcontentloaded", { timeout: 45000 });
    await page.waitForTimeout(2000);

    if (manualSeconds > 0) {
      await page.waitForTimeout(manualSeconds * 1000);
    }

    const rawResults = await collectAcrossPages(page, { pages, limit, debug, captchaWait });
    const rankedResults = rawResults
      .map((result) => ({ ...result, score: rankResult(result) }))
      .filter((result) => result.score > 0)
      .sort((left, right) => right.score - left.score || left.pageNumber - right.pageNumber);

    const seenHosts = new Set();
    const leads = [];
    for (const result of rankedResults) {
      const host = getHost(result.url);
      if (!host || seenHosts.has(host)) {
        continue;
      }
      seenHosts.add(host);
      leads.push({
        companyName: deriveCompanyName(result.title, result.url),
        website_url: result.url,
        email: null,
        phone: null,
        business_summary: result.snippet || null,
        country,
        source_url: result.url,
        keyword,
        channel: "Google",
        metaScore: result.score,
        metaPage: result.pageNumber
      });
      if (leads.length >= limit) {
        break;
      }
    }

    if (!leads.length) {
      if (debug) {
        await dumpDebugArtifacts(page, root, "no-usable-results");
      }
      throw new Error("No usable Google results collected.");
    }

    if (dryRun) {
      console.log(JSON.stringify(leads, null, 2));
      return;
    }

    const writer = new LarkBaseWriterNode(resolve(root, "config/base_config.json"));
    await writer.init();
    const result = await writer.writeRawLeads(
      leads.map((lead) => ({
        keyword: lead.keyword,
        companyName: lead.companyName,
        url: lead.website_url,
        businessSummary: buildBusinessSummary(lead),
        country: lead.country,
        email: lead.email,
        phone: lead.phone,
        sourceId: "google_search",
        sourceLabel: "Google"
      })),
      {
        keywordRecordId,
        executionRecordId
      }
    );
    console.log(`Wrote ${leads.length} raw leads from Google Chrome.`);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await context.close();
  }
}

async function collectAcrossPages(page, { pages, limit, debug, captchaWait }) {
  const results = [];
  const seenUrls = new Set();

  for (let pageIndex = 0; pageIndex < pages; pageIndex += 1) {
    await page.waitForLoadState("domcontentloaded", { timeout: 45000 });
    await page.waitForTimeout(1500);
    let diagnostic = await page.evaluate(() => ({
      title: document.title,
      url: location.href,
      blockCount: document.querySelectorAll("div#search div.g, div#search div.MjjYud").length,
      hasCaptcha: /captcha|unusual traffic|verify|not a robot/i.test(document.body?.innerText || "") || location.href.includes("/sorry/"),
      bodySnippet: (document.body?.innerText || "").slice(0, 400)
    }));
    if (debug) {
      console.error(JSON.stringify({ type: "google_debug_page", pageNumber: pageIndex + 1, diagnostic }));
    }
    if (diagnostic.hasCaptcha && captchaWait) {
      console.error(`Captcha detected on page ${pageIndex + 1}. Please complete it in Chrome; polling until results return...`);
      diagnostic = await waitForCaptchaClear(page, pageIndex + 1, debug);
    }
    const currentPageResults = await page.evaluate(
      ({ maxResults, pageNumber }) => {
        const candidates = [];
        const blocks = Array.from(document.querySelectorAll("div#search div.g, div#search div.MjjYud"));

        for (const block of blocks) {
          const link = block.querySelector("a[href^='http']");
          const titleEl = block.querySelector("h3");
          if (!link || !titleEl) continue;

          const snippetEl =
            block.querySelector(".VwiC3b, .yXK7lf, .MUxGbd, .ITZIwc, .lEBKkf span") ||
            block.querySelector("span");

          candidates.push({
            title: titleEl.textContent?.trim() || "",
            url: link.href,
            snippet: snippetEl?.textContent?.trim() || "",
            pageNumber
          });

          if (candidates.length >= maxResults * 4) break;
        }

        return candidates;
      },
      { maxResults: limit, pageNumber: pageIndex + 1 }
    );

    for (const result of currentPageResults) {
      const normalizedUrl = result.url.replace(/#.*$/, "");
      if (seenUrls.has(normalizedUrl)) continue;
      seenUrls.add(normalizedUrl);
      results.push(result);
    }

    if (pageIndex === pages - 1) {
      break;
    }

    const nextButton = page.locator('a#pnnext, a[aria-label="Next page"], a[aria-label="下一页"]').first();
    if (!(await nextButton.count())) {
      break;
    }
    await randomPause(page, 800, 1600);
    await nextButton.click();
    await page.waitForLoadState("domcontentloaded", { timeout: 45000 });
  }

  return results;
}

async function waitForCaptchaClear(page, pageNumber, debug) {
  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(3000);
    const diagnostic = await page.evaluate(() => ({
      title: document.title,
      url: location.href,
      blockCount: document.querySelectorAll("div#search div.g, div#search div.MjjYud").length,
      hasCaptcha: /captcha|unusual traffic|verify|not a robot/i.test(document.body?.innerText || "") || location.href.includes("/sorry/"),
      bodySnippet: (document.body?.innerText || "").slice(0, 400)
    }));
    if (debug) {
      console.error(JSON.stringify({ type: "google_debug_poll", pageNumber, diagnostic }));
    }
    if (!diagnostic.hasCaptcha && diagnostic.blockCount > 0) {
      return diagnostic;
    }
  }
  throw new Error("Captcha wait timed out after 10 minutes.");
}

async function dumpDebugArtifacts(page, root, reason) {
  const debugDir = resolve(root, "debug");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const htmlPath = resolve(debugDir, `google-${reason}-${stamp}.html`);
  const pngPath = resolve(debugDir, `google-${reason}-${stamp}.png`);
  await page.screenshot({ path: pngPath, fullPage: true });
  const html = await page.content();
  await import("node:fs/promises").then((fs) => fs.mkdir(debugDir, { recursive: true }).then(() => fs.writeFile(htmlPath, html, "utf-8")));
  console.error(JSON.stringify({ type: "google_debug_artifacts", htmlPath, pngPath }));
}

async function maybeAcceptConsent(page) {
  const selectors = [
    'button:has-text("Accept all")',
    'button:has-text("I agree")',
    'button:has-text("Accept")'
  ];

  for (const selector of selectors) {
    const button = page.locator(selector).first();
    if (await button.count()) {
      try {
        await button.click({ timeout: 3000 });
        await page.waitForTimeout(1000);
        return;
      } catch {
        // ignore and try next selector
      }
    }
  }
}

function rankResult(result) {
  try {
    const host = getHost(result.url);
    if (!host) return 0;
    const text = `${result.title} ${result.snippet}`.toLowerCase();

    if (HARD_BLOCKED_HOST_KEYWORDS.some((keyword) => host.includes(keyword))) {
      return 0;
    }
    if (text.includes("mini cooper") || text.includes("automotive")) {
      return 0;
    }

    let score = 10;
    if (PREFERRED_HOST_KEYWORDS.some((keyword) => host.includes(keyword))) score += 35;
    if (PREFERRED_TEXT_KEYWORDS.some((keyword) => text.includes(keyword))) score += 25;
    if (host.endsWith(".com") || host.endsWith(".net") || host.endsWith(".co")) score += 5;
    if (host.includes("supplier") || host.includes("import") || host.includes("trade")) score += 10;
    if (text.includes("contact") || text.includes("company")) score += 4;
    if (SOFT_BLOCKED_HOST_KEYWORDS.some((keyword) => host.includes(keyword))) score -= 30;
    score -= (result.pageNumber - 1) * 2;
    if (text.includes("fan") || text.includes("portable") || text.includes("electric")) score += 8;
    if (text.includes("shopping") || text.includes("buy now")) score -= 12;

    return Math.max(score, 1);
  } catch {
    return 0;
  }
}

function deriveCompanyName(title, url) {
  for (const separator of ["|", "-", "–", "—"]) {
    if (title.includes(separator)) {
      const candidate = title.split(separator, 1)[0].trim();
      if (candidate) {
        return candidate;
      }
    }
  }

  const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  return host.split(".")[0].replace(/[-_]/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}

function buildBusinessSummary(lead) {
  const parts = [lead.business_summary || ""];
  parts.push(`GoogleScore:${lead.metaScore}`);
  parts.push(`GooglePage:${lead.metaPage}`);
  return parts.filter(Boolean).join(" | ");
}

function getHost(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

async function randomPause(page, min = 800, max = 1600) {
  await page.waitForTimeout(randomBetween(min, max));
}

function randomBetween(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
