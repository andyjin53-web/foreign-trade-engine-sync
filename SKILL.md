---
name: foreign-trade-customer-engine
description: Build and operate a keyword-driven foreign trade customer collection engine that feeds qualified leads into an existing customer development Base. Use when Codex is asked to design, install, configure, or run 外贸客户采集、关键词采集、Google/公开B2B采集、线索清洗去重、线索导入客户主表、客户采集引擎接入外贸客户开发 Base.
---

# Foreign Trade Customer Engine

这个 skill 面向两段式外贸流程：

1. 前端获客引擎：关键词任务 -> 多渠道采集 -> 原始线索池 -> 清洗后线索池
2. 后端客户开发：把合格线索导入既有《外贸客户开发》Base 的 `客户主表`

## 适用场景

- 用户要为某个行业关键词批量收集潜在海外客户
- 用户要搭建 Google / 公开 B2B 目录采集流程
- 用户要把清洗后的线索导入飞书 Base 客户主表
- 用户要把“客户采集系统”与“外贸客户开发系统”统一成一套工作流
- 用户要在另一台设备上复用这套采集能力

## 目录说明

- `references/design.md`
  - 整体设计思路、Base 结构分层、字段映射、MVP 路线
- `references/install.md`
  - 另一台设备的安装与初始化步骤
- `references/channels.md`
  - Google、公开目录、LinkedIn、海关数据的渠道选择与合规接入方式
- `references/automation.md`
  - 飞书关键词任务触发、定时调度、人工复核与故障回退
- `bundle/automation_foreign_trade/`
  - 可迁移的采集脚本与配置模板
- `scripts/install_skill.sh`
  - 把当前技能包安装到目标设备 `~/.codex/skills/foreign-trade-customer-engine`

## 推荐工作流

1. 先阅读 `references/design.md`
2. 按 `references/install.md` 完成依赖安装
3. 复制并填写：
   - `bundle/automation_foreign_trade/config/base_config.json`
   - `bundle/automation_foreign_trade/config/target_customer_base.json`
4. 在 `bundle/automation_foreign_trade/` 目录下安装依赖：

```bash
npm install
```

如需公开 B2B 采集器：

```bash
npx playwright install chromium
```

## 常用命令

Google Python 采集：

```bash
python3 bundle/automation_foreign_trade/src/run_google_collect.py \
  --keyword "kitchenware importer germany" \
  --limit 20 \
  --dry-run
```

可先用 `assets/sample_authorized_leads.csv` 验证 CSV 格式。

Chrome Google 采集：

```bash
node bundle/automation_foreign_trade/src/run_chrome_google_collect.mjs \
  --keyword "portable fan importer" \
  --pages 3 \
  --limit 15 \
  --dry-run
```

公开目录采集：

```bash
node bundle/automation_foreign_trade/src/run_public_b2b_collect.mjs \
  --source thomasnet \
  --keyword "portable fan importer" \
  --limit 20 \
  --dry-run
```

导入 LinkedIn 或海关数据等已授权来源的 CSV：

```bash
node bundle/automation_foreign_trade/src/run_import_external_csv.mjs \
  --file /absolute/path/authorized-leads.csv \
  --source LinkedIn \
  --keyword "portable fan importer" \
  --dry-run
```

清洗原始线索：

```bash
node bundle/automation_foreign_trade/src/run_clean_raw_leads.mjs \
  --limit 200 \
  --dry-run
```

导入客户主表：

```bash
node bundle/automation_foreign_trade/src/run_import_clean_leads.mjs \
  --dry-run
```

## 操作约束

- 先确认用户现有 Base 结构，再写入真实数据
- 先 `--dry-run`，再执行正式写库
- 涉及字段名、表名、Base token 时，以实际配置文件为准，不要猜
- 如果目标设备没有 `lark-cli` 登录态，先完成 `lark-cli config init` 与授权
- 不要用脚本绕过 LinkedIn、海关数据供应商或站点的访问控制；优先 API、授权导出或人工复核的 CSV 导入
