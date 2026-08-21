import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { PublicB2BCollector } from "./collectors/public_b2b_playwright.mjs";
import { LarkBaseWriterNode } from "./lark/base_writer_node.mjs";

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
  const source = args.source || "thomasnet";
  const limit = Number(args.limit || 20);
  const dryRun = Boolean(args["dry-run"]);

  if (!keyword) {
    throw new Error("Missing --keyword");
  }

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const root = resolve(scriptDir, "..");
  const collector = new PublicB2BCollector({
    sourceConfigPath: resolve(root, "config/public_sources.json")
  });
  await collector.init();

  const leads = await collector.collect({
    keyword,
    sourceId: source,
    limit
  });

  if (dryRun) {
    console.log(JSON.stringify(leads, null, 2));
    return;
  }

  const writer = new LarkBaseWriterNode(resolve(root, "config/base_config.json"));
  await writer.init();
  const result = await writer.writeRawLeads(
    leads.map((lead) => ({
      ...lead,
      channel: "公开B2B目录"
    }))
  );
  console.log(`Wrote ${leads.length} raw leads from ${source}.`);
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
