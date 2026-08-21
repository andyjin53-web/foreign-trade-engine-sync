from __future__ import annotations

import argparse
import sys
from pathlib import Path

from collectors.google import GoogleCollector
from lark.base_writer import LarkBaseWriter


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Collect Google leads into Lark Base raw leads table.")
    parser.add_argument("--keyword", required=True, help="Google search keyword")
    parser.add_argument("--country", help="Country to stamp onto collected leads")
    parser.add_argument("--limit", type=int, default=20, help="Max leads to collect")
    parser.add_argument("--keyword-record-id", help="Lark Base record id from 关键词任务表")
    parser.add_argument("--execution-record-id", help="Lark Base record id from 采集执行任务表")
    parser.add_argument("--dry-run", action="store_true", help="Print results without writing to Lark Base")
    parser.add_argument("--engine", choices=["google", "bing"], default="google", help="Search engine")
    parser.add_argument("--negative-terms", default="-car -cars -auto -automotive -bmw -cooper -zhihu", help="Negative query terms")
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()

    root = Path(__file__).resolve().parents[1]
    config_path = root / "config" / "base_config.json"

    collector = GoogleCollector(engine=args.engine)
    effective_keyword = args.keyword
    if args.engine == "bing" and args.negative_terms:
        effective_keyword = f"{args.keyword} {args.negative_terms}"

    leads = collector.collect(
        keyword=effective_keyword,
        limit=args.limit,
        country=args.country,
    )

    if not leads:
        print("No leads collected.")
        return 1

    if args.dry_run:
        print(GoogleCollector.to_json(leads))
        return 0

    writer = LarkBaseWriter(config_path)
    result = writer.write_raw_leads(
        leads=leads,
        keyword_record_id=args.keyword_record_id,
        execution_record_id=args.execution_record_id,
    )
    print(f"Wrote {len(leads)} raw leads.")
    print(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
