import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";

const execFileAsync = promisify(execFile);

export class LarkBaseClient {
  constructor(configPath) {
    this.configPath = configPath;
  }

  async init() {
    const raw = await readFile(this.configPath, "utf-8");
    this.config = JSON.parse(raw);
    this.baseToken = this.config.base_token;
    this.tables = this.config.tables;
    this.authArgs = [
      "--as",
      "bot"
    ];
  }

  async listFields(tableId) {
    const data = await this.#run([
      "base",
      "+field-list",
      ...this.authArgs,
      "--base-token",
      this.baseToken,
      "--table-id",
      tableId
    ]);
    const items = data?.data?.items || data?.items || data?.data?.field_list || data?.data?.fields || [];
    return items.map((item) => ({
      id: item.field_id || item.id,
      name: item.field_name || item.name
    }));
  }

  async listRecords(tableId, fieldIdsOrNames = [], { limit = 500, offset = 0 } = {}) {
    const args = [
      "base",
      "+record-list",
      ...this.authArgs,
      "--base-token",
      this.baseToken,
      "--table-id",
      tableId,
      "--limit",
      String(limit),
      "--offset",
      String(offset)
    ];

    for (const field of fieldIdsOrNames) {
      args.push("--field-id", field);
    }

    const data = await this.#run(args);
    const payload = data?.data || {};
    if (Array.isArray(payload.items)) {
      return payload.items;
    }
    if (Array.isArray(data?.items)) {
      return data.items;
    }
    if (Array.isArray(payload.records)) {
      return payload.records;
    }
    if (Array.isArray(payload.data) && Array.isArray(payload.fields)) {
      return payload.data.map((row, index) => ({
        record_id: payload.record_id_list?.[index] || null,
        fields: Object.fromEntries(payload.fields.map((fieldName, fieldIndex) => [fieldName, row[fieldIndex]]))
      }));
    }
    return [];
  }

  async batchCreate(tableId, payload) {
    return this.#run([
      "base",
      "+record-batch-create",
      ...this.authArgs,
      "--base-token",
      this.baseToken,
      "--table-id",
      tableId,
      "--json",
      JSON.stringify(payload)
    ]);
  }

  async batchUpdate(tableId, payload) {
    return this.#run([
      "base",
      "+record-batch-update",
      ...this.authArgs,
      "--base-token",
      this.baseToken,
      "--table-id",
      tableId,
      "--json",
      JSON.stringify(payload)
    ]);
  }

  async #run(args) {
    const { stdout, stderr } = await execFileAsync("lark-cli", args, {
      maxBuffer: 1024 * 1024 * 8
    });
    if (stderr && stderr.trim()) {
      throw new Error(stderr);
    }
    return JSON.parse(stdout);
  }
}
