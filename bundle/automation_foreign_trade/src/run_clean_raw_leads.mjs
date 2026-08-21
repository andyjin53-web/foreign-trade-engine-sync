import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { LarkBaseClient } from "./lark/base_client.mjs";

const TYPE_RULES = [
  { type: "进口商", keywords: ["importer", "imports", "import export"] },
  { type: "分销商", keywords: ["distributor", "distribution", "dealer"] },
  { type: "批发商", keywords: ["wholesaler", "wholesale"] },
  { type: "零售商", keywords: ["retail", "store", "shop"] },
  { type: "品牌商", keywords: ["brand", "private label"] },
  { type: "制造商", keywords: ["manufacturer", "factory", "oem", "odm"] }
];
const BLOCKED_DOMAINS = [
  "amazon.com",
  "walmart.com",
  "target.com",
  "wayfair.com",
  "bestbuy.com",
  "newegg.com",
  "tomsguide.com",
  "pcmag.com",
  "zhihu.com",
  "dickssportinggoods.com"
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
  const limit = Number(args.limit || 200);
  const dryRun = Boolean(args["dry-run"]);

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const root = resolve(scriptDir, "..");
  const client = new LarkBaseClient(resolve(root, "config/base_config.json"));
  await client.init();

  const rawTableId = client.tables.raw_leads;
  const cleanTableId = client.tables.clean_leads;

  const [rawFields, cleanFields] = await Promise.all([
    client.listFields(rawTableId),
    client.listFields(cleanTableId)
  ]);
  const rawFieldNames = rawFields.map((field) => field.name);
  const cleanFieldNames = cleanFields.map((field) => field.name);

  const rawRecords = await client.listRecords(rawTableId, rawFieldNames, { limit });
  const cleanRecords = await client.listRecords(cleanTableId, cleanFieldNames, { limit: 500 });

  const cleanIndex = buildCleanIndex(cleanRecords);
  const normalizedLeads = dedupeNormalizedLeads(
    rawRecords.map((record) => normalizeRawRecord(record)).filter(Boolean),
    cleanIndex
  );

  if (!normalizedLeads.length) {
    console.log("No new clean leads to create.");
    return;
  }

  const fieldMap = buildCleanFieldMap(cleanFieldNames);
  const payload = buildCreatePayload(normalizedLeads, fieldMap);
  if (!payload.fields.length || !payload.rows.length) {
    throw new Error("No compatible clean table fields found for writing.");
  }

  if (dryRun) {
    console.log(JSON.stringify({ count: normalizedLeads.length, payload }, null, 2));
    return;
  }

  const createResult = await client.batchCreate(cleanTableId, payload);
  console.log(`Created ${normalizedLeads.length} clean leads.`);
  console.log(JSON.stringify(createResult, null, 2));
}

function normalizeRawRecord(record) {
  const fields = record.fields || {};
  const companyName = asText(fields["公司原始名称"]);
  const contactName = asText(fields["联系人原始姓名"]);
  const contactTitle = asText(fields["职位原始文本"]);
  const rawUrl = asText(fields["网站原始URL"]);
  const websiteUrl = extractUrl(rawUrl);
  const domain = normalizeDomain(websiteUrl);
  const email = normalizeEmail(asText(fields["邮箱原始文本"]));
  const phone = normalizePhone(asText(fields["电话原始文本"]));
  const keyword = asText(fields["抓取关键词"]);
  const businessSummary = asText(fields["主营业务原始文本"]);
  const country = asText(fields["国家原始文本"]);
  const sourceChannel = asSingleSelect(fields["渠道来源"]);

  const normalizedCompanyName = normalizeCompanyName(companyName || domain || "Unknown");
  const customerType = detectCustomerType(`${keyword} ${businessSummary} ${companyName} ${websiteUrl}`);
  const keywordScore = scoreKeyword(keyword, businessSummary, companyName);
  const contactScore = scoreContact({ websiteUrl, email, phone });
  const channelScore = scoreChannel(sourceChannel);
  const profileScore = scoreProfile(customerType);
  const countryScore = country ? 10 : 0;
  const totalScore = Math.min(100, keywordScore + contactScore + channelScore + profileScore + countryScore);
  const grade = toGrade(totalScore);
  const importAdvice = totalScore >= 65 ? "导入" : totalScore >= 50 ? "人工复核" : "丢弃";
  const primaryKey = buildDedupeKey({ domain, normalizedCompanyName, country, email, phone });
  if (isBlockedDomain(domain)) {
    return null;
  }
  if (totalScore < 50) {
    return null;
  }

  return {
    rawRecordId: record.record_id || record.recordId || record.id,
    standardCompanyName: normalizedCompanyName,
    contactName: contactName || null,
    contactTitle: contactTitle || null,
    standardDomain: domain || null,
    websiteUrl: websiteUrl || null,
    email,
    phone,
    country: country || null,
    businessSummary: businessSummary || null,
    customerType,
    sourceChannel: sourceChannel || "Google",
    keywordScore,
    contactScore,
    channelScore,
    totalScore,
    grade,
    importAdvice,
    primaryKey
  };
}

function dedupeNormalizedLeads(leads, cleanIndex) {
  const seen = new Set();
  const output = [];
  for (const lead of leads) {
    if (!lead.primaryKey) continue;
    if (cleanIndex.has(lead.primaryKey)) continue;
    if (seen.has(lead.primaryKey)) continue;
    seen.add(lead.primaryKey);
    output.push(lead);
  }
  return output;
}

function buildCleanIndex(records) {
  const index = new Set();
  for (const record of records) {
    const fields = record.fields || {};
    const domain = normalizeDomain(extractUrl(asText(fields["公司网站"] || fields["客户网站"] || fields["标准域名"])));
    const company = normalizeCompanyName(asText(fields["标准公司名"] || fields["客户名称"]));
    const country = asText(fields["国家/地区"]);
    const primaryKey = buildDedupeKey({ domain, normalizedCompanyName: company, country });
    if (primaryKey) {
      index.add(primaryKey);
    }
  }
  return index;
}

function buildCleanFieldMap(fieldNames) {
  return {
    lineId: pickField(fieldNames, ["线索主ID"]),
    rawLink: pickField(fieldNames, ["关联原始线索"]),
    standardCompanyName: pickField(fieldNames, ["标准公司名"]),
    contactName: pickField(fieldNames, ["联系人姓名", "标准联系人姓名"]),
    contactTitle: pickField(fieldNames, ["联系人职位", "标准联系人职位"]),
    standardDomain: pickField(fieldNames, ["标准域名"]),
    websiteUrl: pickField(fieldNames, ["公司网站"]),
    email: pickField(fieldNames, ["联系邮箱"]),
    phone: pickField(fieldNames, ["WhatsApp/电话", "联系电话"]),
    country: pickField(fieldNames, ["国家/地区"]),
    businessSummary: pickField(fieldNames, ["主营业务"]),
    customerType: pickField(fieldNames, ["客户类型识别"]),
    sourceChannel: pickField(fieldNames, ["线索来源主渠道", "来源主渠道"]),
    keywordScore: pickField(fieldNames, ["关键词匹配度"]),
    contactScore: pickField(fieldNames, ["联系完整度"]),
    channelScore: pickField(fieldNames, ["渠道可信度"]),
    totalScore: pickField(fieldNames, ["综合评分"]),
    grade: pickField(fieldNames, ["建议客户等级", "建议等级"]),
    importAdvice: pickField(fieldNames, ["导入建议"]),
    dedupeKey: pickField(fieldNames, ["去重主键"]),
    imported: pickField(fieldNames, ["是否已导入"])
  };
}

function buildCreatePayload(leads, fieldMap) {
  const fields = Object.values(fieldMap).filter(Boolean);
  const orderedKeys = Object.entries(fieldMap)
    .filter(([, fieldName]) => Boolean(fieldName))
    .map(([key]) => key);

  const rows = leads.map((lead, index) =>
    orderedKeys.map((key) => {
      switch (key) {
        case "lineId":
          return `clean-${Date.now()}-${index + 1}`;
        case "rawLink":
          return lead.rawRecordId ? [{ id: lead.rawRecordId }] : null;
        case "standardCompanyName":
          return lead.standardCompanyName;
        case "contactName":
          return lead.contactName;
        case "contactTitle":
          return lead.contactTitle;
        case "standardDomain":
          return lead.standardDomain;
        case "websiteUrl":
          return lead.websiteUrl;
        case "email":
          return lead.email;
        case "phone":
          return lead.phone;
        case "country":
          return lead.country;
        case "businessSummary":
          return lead.businessSummary;
        case "customerType":
          return lead.customerType;
        case "sourceChannel":
          return lead.sourceChannel;
        case "keywordScore":
          return lead.keywordScore;
        case "contactScore":
          return lead.contactScore;
        case "channelScore":
          return lead.channelScore;
        case "totalScore":
          return lead.totalScore;
        case "grade":
          return lead.grade;
        case "importAdvice":
          return lead.importAdvice;
        case "dedupeKey":
          return lead.primaryKey;
        case "imported":
          return false;
        default:
          return null;
      }
    })
  );

  return {
    fields,
    rows
  };
}

function pickField(fieldNames, aliases) {
  return aliases.find((alias) => fieldNames.includes(alias)) || null;
}

function asText(value) {
  if (value == null) return "";
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === "string" ? item : item?.text || item?.name || item?.id || ""))
      .filter(Boolean)
      .join(" ");
  }
  if (typeof value === "object") {
    return value.text || value.name || value.id || JSON.stringify(value);
  }
  return String(value).trim();
}

function asSingleSelect(value) {
  if (Array.isArray(value)) {
    const first = value[0];
    if (typeof first === "string") return first;
    return first?.name || first?.text || first?.id || "";
  }
  return asText(value);
}

function extractUrl(value) {
  const text = asText(value);
  const markdownMatch = text.match(/\((https?:\/\/[^)]+)\)/i);
  if (markdownMatch) {
    return markdownMatch[1];
  }
  const plainMatch = text.match(/https?:\/\/\S+/i);
  return plainMatch ? plainMatch[0] : "";
}

function normalizeDomain(url) {
  if (!url) return "";
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function normalizeCompanyName(name) {
  return name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\b(ltd|limited|inc|corp|co|company|llc|gmbh)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function normalizeEmail(email) {
  const text = asText(email).toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) ? text : null;
}

function normalizePhone(phone) {
  const text = asText(phone);
  const digits = text.replace(/\D/g, "");
  return digits.length >= 7 ? text : null;
}

function detectCustomerType(text) {
  const haystack = text.toLowerCase();
  for (const rule of TYPE_RULES) {
    if (rule.keywords.some((keyword) => haystack.includes(keyword))) {
      return rule.type;
    }
  }
  return "其他";
}

function scoreKeyword(keyword, businessSummary, companyName) {
  const tokens = `${keyword} ${companyName}`
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length >= 3);
  const summary = `${businessSummary}`.toLowerCase();
  const matched = new Set(tokens.filter((token) => summary.includes(token)));
  return Math.min(30, matched.size * 6 + (summary ? 6 : 0));
}

function scoreContact({ websiteUrl, email, phone }) {
  let score = 0;
  if (websiteUrl) score += 10;
  if (email) score += 8;
  if (phone) score += 7;
  return Math.min(25, score);
}

function scoreChannel(channel) {
  switch (channel) {
    case "海关数据":
      return 20;
    case "Google":
      return 16;
    case "公开B2B目录":
      return 14;
    case "行业目录/黄页":
      return 12;
    case "LinkedIn":
      return 10;
    default:
      return 8;
  }
}

function scoreProfile(customerType) {
  switch (customerType) {
    case "进口商":
    case "分销商":
    case "品牌商":
      return 15;
    case "批发商":
    case "制造商":
      return 10;
    case "零售商":
      return 6;
    default:
      return 4;
  }
}

function toGrade(score) {
  if (score >= 80) return "A";
  if (score >= 65) return "B";
  if (score >= 50) return "C";
  return "D";
}

function buildDedupeKey({ domain, normalizedCompanyName, country, email, phone }) {
  if (domain) return `domain:${domain}`;
  if (email) return `email:${email.split("@")[1]}:${normalizedCompanyName}`;
  if (phone) return `phone:${phone.replace(/\D/g, "")}`;
  if (normalizedCompanyName) return `name:${normalizedCompanyName.toLowerCase()}:${(country || "").toLowerCase()}`;
  return "";
}

function isBlockedDomain(domain) {
  return domain ? BLOCKED_DOMAINS.some((blocked) => domain === blocked || domain.endsWith(`.${blocked}`)) : false;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
