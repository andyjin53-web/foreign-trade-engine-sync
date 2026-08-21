import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";

const execFileAsync = promisify(execFile);

export class LarkBaseWriterNode {
  constructor(configPath) {
    this.configPath = configPath;
  }

  async init() {
    const raw = await readFile(this.configPath, "utf-8");
    this.config = JSON.parse(raw);
    this.baseToken = this.config.base_token;
    this.rawTableId = this.config.tables.raw_leads;
    this.authArgs = [
      "--as",
      "bot"
    ];
  }

  async writeRawLeads(leads, { keywordRecordId = null, executionRecordId = null } = {}) {
    const timestamp = formatDateTime(new Date());
    const fields = [
      "原始线索ID",
      "关联执行批次",
      "关联关键词任务",
      "渠道来源",
      "抓取关键词",
      "公司原始名称",
      "联系人原始姓名",
      "职位原始文本",
      "邮箱原始文本",
      "电话原始文本",
      "网站原始URL",
      "国家原始文本",
      "主营业务原始文本",
      "抓取时间",
      "是否进入清洗"
    ];

    const rows = leads.map((lead, index) => [
      `${normalizeSourceId(lead.sourceId)}-${Date.now()}-${index + 1}`,
      executionRecordId ? [{ id: executionRecordId }] : null,
      keywordRecordId ? [{ id: keywordRecordId }] : null,
      normalizeChannel(lead.channel || lead.sourceLabel),
      lead.keyword,
      lead.companyName,
      lead.contactName || null,
      lead.contactTitle || null,
      lead.email || null,
      lead.phone || null,
      lead.url,
      lead.country || null,
      lead.businessSummary || null,
      timestamp,
      true
    ]);

    const payload = { fields, rows };
    const { stdout, stderr } = await execFileAsync(
      "lark-cli",
      [
        "base",
        "+record-batch-create",
        ...this.authArgs,
        "--base-token",
        this.baseToken,
        "--table-id",
        this.rawTableId,
        "--json",
        JSON.stringify(payload)
      ],
      { maxBuffer: 1024 * 1024 * 4 }
    );

    if (stderr && stderr.trim()) {
      throw new Error(stderr);
    }
    return JSON.parse(stdout);
  }
}

function normalizeChannel(value) {
  const supported = new Set(["Google", "公开B2B目录", "LinkedIn", "海关数据", "行业目录/黄页"]);
  return supported.has(value) ? value : "行业目录/黄页";
}

function normalizeSourceId(value) {
  const normalized = String(value || "raw")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || "raw";
}

function formatDateTime(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
