import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { readFile } from "node:fs/promises";
import { LarkBaseClient } from "./lark/base_client.mjs";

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
  const limit = Number(args.limit || 100);
  const dryRun = Boolean(args["dry-run"]);
  const includeReview = Boolean(args["include-review"]);

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const root = resolve(scriptDir, "..");
  const targetConfig = await loadTargetConfig(resolve(root, "config/target_customer_base.json"));
  const sourceClient = new LarkBaseClient(resolve(root, "config/base_config.json"));
  await sourceClient.init();

  const targetClient = new LarkBaseClient(resolve(root, "config/base_config.json"));
  await targetClient.init();
  targetClient.baseToken = targetConfig.base_token;
  targetClient.tables = { customer: targetConfig.customer_table };

  const [cleanFields, customerFields, importLogFields] = await Promise.all([
    sourceClient.listFields(sourceClient.tables.clean_leads),
    targetClient.listFields(targetConfig.customer_table),
    sourceClient.listFields(sourceClient.tables.import_logs)
  ]);

  const cleanFieldNames = cleanFields.map((field) => field.name);
  const customerFieldNames = customerFields.map((field) => field.name);
  const importLogFieldNames = importLogFields.map((field) => field.name);

  const [cleanRecords, customerRecords] = await Promise.all([
    sourceClient.listRecords(sourceClient.tables.clean_leads, cleanFieldNames, { limit }),
    targetClient.listRecords(targetConfig.customer_table, customerFieldNames, { limit: 500 })
  ]);

  const existingCustomerIndex = buildCustomerIndex(customerRecords);
  const candidates = cleanRecords
    .map((record) => normalizeCleanRecord(record))
    .filter((lead) => isImportCandidate(lead, includeReview));

  const importable = [];
  const logEntries = [];

  for (const lead of candidates) {
    const duplicateId = findExistingCustomerId(existingCustomerIndex, lead);
    if (duplicateId) {
      logEntries.push({
        batchId: buildBatchId(),
        targetCustomerName: lead.companyName,
        targetCustomerRecordId: duplicateId,
        result: "跳过重复",
        reason: "客户主表已存在同域名/邮箱/公司名客户",
        summary: `duplicate:${duplicateId}`
      });
      continue;
    }
    importable.push(lead);
  }

  const customerFieldMap = buildCustomerFieldMap(customerFieldNames);
  const importLogFieldMap = buildImportLogFieldMap(importLogFieldNames);

  const createPayload = buildCustomerCreatePayload(importable, customerFieldMap);

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          candidateCount: candidates.length,
          importCount: importable.length,
          duplicateCount: logEntries.length,
          payload: createPayload
        },
        null,
        2
      )
    );
    return;
  }

  if (!importable.length) {
    console.log("No clean leads eligible for import.");
    return;
  }

  const createResult = await targetClient.batchCreate(targetConfig.customer_table, createPayload);
  const createdRecordIds = createResult?.data?.record_id_list || [];
  const batchId = buildBatchId();

  for (let index = 0; index < importable.length; index += 1) {
    const lead = importable[index];
    const targetRecordId = createdRecordIds[index] || "";
    await sourceClient.batchUpdate(sourceClient.tables.clean_leads, {
      record_id_list: [lead.cleanRecordId],
      patch: {
        "是否已导入": true,
        "导入目标客户ID": targetRecordId,
        "导入时间": formatDateTime(new Date())
      }
    });

    logEntries.push({
      batchId,
      targetCustomerName: lead.companyName,
      targetCustomerRecordId: targetRecordId,
      result: "成功",
      reason: "",
      summary: `score:${lead.score};source:${lead.source}`
    });
  }

  if (logEntries.length && importLogFieldMap.fields.length) {
    await sourceClient.batchCreate(sourceClient.tables.import_logs, buildImportLogPayload(logEntries, importLogFieldMap));
  }

  console.log(`Imported ${importable.length} clean leads to customer master.`);
  console.log(JSON.stringify({ createdRecordIds, logged: logEntries.length }, null, 2));
}

async function loadTargetConfig(configPath) {
  const raw = await readFile(configPath, "utf-8");
  const config = JSON.parse(raw);
  if (!config.base_token || !config.customer_table) {
    throw new Error("target_customer_base.json must include base_token and customer_table.");
  }
  return config;
}

function normalizeCleanRecord(record) {
  const fields = record.fields || {};
  return {
    cleanRecordId: record.record_id || record.recordId || record.id,
    companyName: asText(fields["标准公司名"]),
    contactName: asText(fields["联系人姓名"] || fields["标准联系人姓名"]),
    contactTitle: asText(fields["联系人职位"] || fields["标准联系人职位"]),
    domain: asText(fields["标准域名"]).toLowerCase(),
    website: extractUrl(asText(fields["公司网站"])),
    email: normalizeEmail(asText(fields["联系邮箱"])),
    country: normalizeCountry(asSingleSelect(fields["国家/地区"])),
    business: asText(fields["主营业务"]),
    source: normalizeSource(asSingleSelect(fields["线索来源主渠道"])),
    score: Number(fields["综合评分"] || 0),
    grade: asSingleSelect(fields["建议客户等级"]),
    priority: normalizePriority(asSingleSelect(fields["建议跟进优先级"]), Number(fields["综合评分"] || 0)),
    advice: asSingleSelect(fields["导入建议"]),
    customerType: asSingleSelect(fields["客户类型识别"]),
    imported: Boolean(fields["是否已导入"])
  };
}

function isImportCandidate(lead, includeReview) {
  if (!lead.cleanRecordId || !lead.companyName || lead.imported) return false;
  if (lead.advice === "导入") return true;
  return includeReview && lead.advice === "人工复核";
}

function buildCustomerIndex(records) {
  const index = {
    byDomain: new Map(),
    byEmail: new Map(),
    byNameCountry: new Map()
  };
  for (const record of records) {
    const fields = record.fields || {};
    const id = record.record_id || record.recordId || record.id;
    const website = extractUrl(asText(fields["客户网站"]));
    const domain = normalizeDomain(website);
    const email = normalizeEmail(asText(fields["联系邮箱"]));
    const name = normalizeName(asText(fields["客户名称"]));
    const country = normalizeCountry(asSingleSelect(fields["国家/地区"]));
    if (domain) index.byDomain.set(domain, id);
    if (email) index.byEmail.set(email, id);
    if (name) index.byNameCountry.set(`${name}|${country}`, id);
  }
  return index;
}

function findExistingCustomerId(index, lead) {
  if (lead.domain && index.byDomain.has(lead.domain)) return index.byDomain.get(lead.domain);
  if (lead.email && index.byEmail.has(lead.email)) return index.byEmail.get(lead.email);
  const key = `${normalizeName(lead.companyName)}|${lead.country || ""}`;
  return index.byNameCountry.get(key) || null;
}

function buildCustomerFieldMap(fieldNames) {
  return {
    customerName: pickField(fieldNames, ["客户名称"]),
    contactName: pickField(fieldNames, ["联系人姓名"]),
    contactTitle: pickField(fieldNames, ["联系人职位"]),
    email: pickField(fieldNames, ["联系邮箱"]),
    phone: pickField(fieldNames, ["WhatsApp/电话"]),
    website: pickField(fieldNames, ["客户网站"]),
    linkedin: pickField(fieldNames, ["LinkedIn"]),
    country: pickField(fieldNames, ["国家/地区"]),
    business: pickField(fieldNames, ["主营业务"]),
    source: pickField(fieldNames, ["线索来源"]),
    score: pickField(fieldNames, ["匹配度评分"]),
    grade: pickField(fieldNames, ["客户等级"]),
    priority: pickField(fieldNames, ["跟进优先级"]),
    potential: pickField(fieldNames, ["采购潜力"]),
    leadDate: pickField(fieldNames, ["线索获取日期"]),
    stage: pickField(fieldNames, ["当前阶段"]),
    status: pickField(fieldNames, ["客户状态"]),
    touched: pickField(fieldNames, ["是否已首触达"]),
    note: pickField(fieldNames, ["备注"])
  };
}

function buildCustomerCreatePayload(leads, fieldMap) {
  const fields = Object.values(fieldMap).filter(Boolean);
  const orderedKeys = Object.entries(fieldMap)
    .filter(([, fieldName]) => Boolean(fieldName))
    .map(([key]) => key);

  return {
    fields,
    rows: leads.map((lead) =>
      orderedKeys.map((key) => {
        switch (key) {
          case "customerName":
            return lead.companyName;
          case "contactName":
            return lead.contactName || null;
          case "contactTitle":
            return lead.contactTitle || null;
          case "email":
            return lead.email;
          case "phone":
            return null;
          case "website":
            return lead.website || null;
          case "linkedin":
            return null;
          case "country":
            return lead.country || "其他";
          case "business":
            return lead.business || null;
          case "source":
            return lead.source;
          case "score":
            return lead.score;
          case "grade":
            return lead.grade === "D" ? "C" : lead.grade || "C";
          case "priority":
            return lead.priority;
          case "potential":
            return toPotential(lead.score);
          case "leadDate":
            return formatDate(new Date());
          case "stage":
            return "新线索";
          case "status":
            return "待首触达";
          case "touched":
            return false;
          case "note":
            return `采集引擎导入 | 渠道: ${lead.source} | 评分: ${lead.score} | 类型: ${lead.customerType || "其他"}`;
          default:
            return null;
        }
      })
    )
  };
}

function buildImportLogFieldMap(fieldNames) {
  return {
    batchId: pickField(fieldNames, ["导入批次号"]),
    targetCustomerName: pickField(fieldNames, ["目标客户名称"]),
    targetCustomerRecordId: pickField(fieldNames, ["目标Base客户记录ID"]),
    result: pickField(fieldNames, ["导入结果"]),
    reason: pickField(fieldNames, ["失败原因"]),
    time: pickField(fieldNames, ["导入时间"]),
    summary: pickField(fieldNames, ["回写摘要"])
  };
}

function buildImportLogPayload(entries, fieldMap) {
  const fields = Object.values(fieldMap).filter(Boolean);
  const orderedKeys = Object.entries(fieldMap)
    .filter(([, fieldName]) => Boolean(fieldName))
    .map(([key]) => key);
  return {
    fields,
    rows: entries.map((entry) =>
      orderedKeys.map((key) => {
        switch (key) {
          case "batchId":
            return entry.batchId;
          case "targetCustomerName":
            return entry.targetCustomerName;
          case "targetCustomerRecordId":
            return entry.targetCustomerRecordId || null;
          case "result":
            return entry.result;
          case "reason":
            return entry.reason || null;
          case "time":
            return formatDateTime(new Date());
          case "summary":
            return entry.summary || null;
          default:
            return null;
        }
      })
    )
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
  if (markdownMatch) return markdownMatch[1];
  const plainMatch = text.match(/https?:\/\/\S+/i);
  return plainMatch ? plainMatch[0] : "";
}

function normalizeEmail(email) {
  const text = asText(email).toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) ? text : null;
}

function normalizeDomain(url) {
  if (!url) return "";
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function normalizeName(name) {
  return asText(name)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeCountry(country) {
  const text = asText(country);
  const map = {
    usa: "美国",
    us: "美国",
    "united states": "美国",
    germany: "德国",
    deutschland: "德国",
    canada: "加拿大",
    uk: "英国",
    "united kingdom": "英国",
    france: "法国",
    italy: "意大利",
    spain: "西班牙",
    netherlands: "荷兰",
    australia: "澳大利亚",
    japan: "日本",
    korea: "韩国"
  };
  return map[text.toLowerCase()] || text || "";
}

function normalizeSource(source) {
  switch (source) {
    case "Google":
      return "Google 搜索";
    case "LinkedIn":
      return "LinkedIn";
    case "海关数据":
      return "海关数据";
    default:
      return "其他";
  }
}

function normalizePriority(priority, score) {
  if (priority) return priority;
  if (score >= 80) return "高";
  if (score >= 65) return "中";
  return "低";
}

function toPotential(score) {
  if (score >= 80) return "高";
  if (score >= 65) return "中";
  return "低";
}

function formatDate(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} 00:00:00`;
}

function formatDateTime(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function pad(value) {
  return String(value).padStart(2, "0");
}

function buildBatchId() {
  return `import-${Date.now()}`;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
