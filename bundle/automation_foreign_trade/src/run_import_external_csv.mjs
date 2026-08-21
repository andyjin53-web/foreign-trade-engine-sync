import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { LarkBaseWriterNode } from "./lark/base_writer_node.mjs";

const CHANNELS = new Set(["LinkedIn", "海关数据", "行业目录/黄页"]);
const COLUMN_ALIASES = {
  companyName: ["company", "company_name", "company name", "公司", "公司名称", "企业名称", "importer"],
  websiteUrl: ["website", "website_url", "website url", "domain", "网址", "官网", "网站"],
  email: ["email", "e-mail", "邮箱", "联系邮箱"],
  phone: ["phone", "telephone", "tel", "mobile", "电话", "联系电话", "whatsapp"],
  country: ["country", "country/region", "国家", "国家/地区", "market"],
  businessSummary: ["business", "description", "products", "主营业务", "产品", "采购产品", "hs code"],
  contactName: ["contact", "contact_name", "name", "联系人", "联系人姓名"],
  contactTitle: ["title", "job title", "职位", "联系人职位"],
  profileUrl: ["linkedin", "linkedin_url", "profile", "profile_url", "linkedin链接"]
};

function parseArgs(argv) {
  const args = {};
  for (let index = 2; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      args[key] = true;
      continue;
    }
    args[key] = next;
    index += 1;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv);
  const filePath = args.file;
  const source = args.source;
  const keyword = args.keyword || "external authorized import";
  const dryRun = Boolean(args["dry-run"]);
  const limit = Number(args.limit || 200);

  if (!filePath) throw new Error("Missing --file");
  if (!CHANNELS.has(source)) {
    throw new Error("--source must be LinkedIn, 海关数据, or 行业目录/黄页.");
  }

  const rows = parseCsv(await readFile(filePath, "utf-8"));
  if (!rows.length) throw new Error("CSV has no data rows.");
  const leads = toLeads(rows, { source, keyword }).slice(0, limit);
  if (!leads.length) throw new Error("No usable companies found. Add a company/company_name/公司名称 column.");

  if (dryRun) {
    console.log(JSON.stringify({ count: leads.length, leads }, null, 2));
    return;
  }

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const root = resolve(scriptDir, "..");
  const writer = new LarkBaseWriterNode(resolve(root, "config/base_config.json"));
  await writer.init();
  const result = await writer.writeRawLeads(leads);
  console.log(`Wrote ${leads.length} authorized ${source} leads to raw leads.`);
  console.log(JSON.stringify(result, null, 2));
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const input = text.replace(/^\uFEFF/, "");
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    const next = input[index + 1];
    if (char === '"' && quoted && next === '"') {
      cell += '"';
      index += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === "," && !quoted) {
      row.push(cell.trim());
      cell = "";
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && next === "\n") index += 1;
      row.push(cell.trim());
      if (row.some(Boolean)) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += char;
    }
  }
  row.push(cell.trim());
  if (row.some(Boolean)) rows.push(row);
  if (rows.length < 2) return [];

  const headers = rows[0].map(normalizeHeader);
  return rows.slice(1).map((values) => Object.fromEntries(headers.map((header, index) => [header, values[index] || ""])));
}

function toLeads(rows, { source, keyword }) {
  return rows
    .map((row) => {
      const pick = (name) => pickColumn(row, COLUMN_ALIASES[name]);
      const profileUrl = pick("profileUrl");
      const summary = [pick("businessSummary"), profileUrl ? `Profile: ${profileUrl}` : ""].filter(Boolean).join(" | ");
      return {
        keyword,
        companyName: pick("companyName"),
        // A personal LinkedIn URL is not a company domain and must not become the dedupe key.
        url: pick("websiteUrl") || null,
        email: pick("email") || null,
        phone: pick("phone") || null,
        country: pick("country") || null,
        businessSummary: summary || null,
        sourceId: source === "LinkedIn" ? "linkedin" : source === "海关数据" ? "customs-data" : "industry-directory",
        sourceLabel: source,
        channel: source,
        contactName: pick("contactName") || null,
        contactTitle: pick("contactTitle") || null
      };
    })
    .filter((lead) => Boolean(lead.companyName));
}

function pickColumn(row, aliases) {
  for (const alias of aliases) {
    const value = row[normalizeHeader(alias)];
    if (value) return value.trim();
  }
  return "";
}

function normalizeHeader(value) {
  return String(value).trim().toLowerCase().replace(/[_\-]+/g, " ").replace(/\s+/g, " ");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
