from __future__ import annotations

import json
import subprocess
from datetime import datetime
from pathlib import Path
from typing import Iterable

from collectors.google import RawLead


class LarkBaseWriter:
    def __init__(self, config_path: Path) -> None:
        self.config = json.loads(config_path.read_text(encoding="utf-8"))
        self.base_token = self.config["base_token"]
        self.raw_table_id = self.config["tables"]["raw_leads"]

    def write_raw_leads(
        self,
        leads: Iterable[RawLead],
        keyword_record_id: str | None = None,
        execution_record_id: str | None = None,
    ) -> dict:
        rows = []
        now_text = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        for index, lead in enumerate(leads, start=1):
            channel_value = "Google" if lead.channel not in {"Google", "LinkedIn", "海关数据", "行业目录/黄页"} else lead.channel
            rows.append(
                [
                    f"google-{datetime.now().strftime('%Y%m%d%H%M%S')}-{index}",
                    [{"id": execution_record_id}] if execution_record_id else None,
                    [{"id": keyword_record_id}] if keyword_record_id else None,
                    channel_value,
                    lead.keyword,
                    lead.company_name,
                    None,
                    None,
                    lead.email,
                    lead.phone,
                    lead.website_url,
                    lead.country,
                    lead.business_summary,
                    now_text,
                    True,
                ]
            )

        payload = {
            "fields": [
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
                "是否进入清洗",
            ],
            "rows": rows,
        }
        return self._run_batch_create(payload)

    def _run_batch_create(self, payload: dict) -> dict:
        cmd = [
            "lark-cli",
            "base",
            "+record-batch-create",
            "--as",
            "user",
            "--base-token",
            self.base_token,
            "--table-id",
            self.raw_table_id,
            "--json",
            json.dumps(payload, ensure_ascii=False),
        ]
        completed = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            check=False,
        )
        if completed.returncode != 0:
            raise RuntimeError(completed.stderr or completed.stdout)
        return json.loads(completed.stdout)
