# AI 底座数据库迁移（migrations/）

> 依据：`D:\Users\ZXQL\ZXQL-WORK\projects\ai\archive\repo-docs-20261107\docs\ai-base\智享AI底座-架构设计文档【唯一权威】.md`
> 第 7 章（数据库设计）、22.7（审计与撤销）、26（进化底座 ai_db）。
> 状态：独立仓库迁移目录已建立；`001_ai_tables.sql` 随 P1-1（ai_db 认知闭环）落地时补齐。

## 一、目录定位

- 所有建表/加列/索引变更统一放本目录，**不在业务仓库重复维护**（业务库表结构由管理系统侧维护，AI 底座只声明自身相关表）。
- 与业务库物理隔离：AI 底座私有库 `ai_db`（经验/纠错/样本/进化版本）走独立迁移段；业务侧 AI 表（审计/配置/用量等）走业务库迁移段。

## 二、文件规范

1. **命名**：`NNN_描述.sql`，`NNN` 为 3 位递增序号（001、002…），描述用中文短语，如 `002_ai_db_evolution_tables.sql`。
2. **文件头无注释**：自动迁移器按 `;` 分号拆分逐条执行，文件头若带说明性注释会被当作语句拆分，因此**禁止在 SQL 文件首行写注释**；说明统一写本 README 或独立 `*.md`。
3. **幂等（2026-09-27 更正）**：建表用 `CREATE TABLE IF NOT EXISTS`（MySQL ✅ 支持）。
   **加列/加索引不能用 `ADD COLUMN IF NOT EXISTS` / `ADD INDEX IF NOT EXISTS`——那是 MariaDB 语法，MySQL 8.0 不支持**（此前本 README 误标为"MySQL 8.0 支持"，据此写出的 008/009 在生产执行会直接语法报错）。
   正确写法：`information_schema` 判定 + `PREPARE` 动态 SQL（见 007 / 008 末段 / 009 现行版本）。
   ⚠️ 该写法依赖 **MySQL 会话变量**，因此迁移文件必须**整文件执行**（`mysql -u<user> -p <db> < migrations/NNN_x.sql`），不可按分号拆分到多条独立连接逐条执行，否则变量丢失。
4. **对齐实体**：SQL 与 `src/database/entities/*.entity.ts` 保持一一对应，字段名/类型/索引一致。
5. **迁移文件不做版本回滚**：回滚走反向迁移文件（如 `002_revert`），不做 `DROP` 误删。
6. **跨库引用口径（2026-10-08 统一，强制）**：
   > **引用非当前库的对象必须显式限定；引用当前库（业务库）的对象可裸写。**

   - **必须显式写 `ai_db.<table>` 的**：AI 私有库 `ai_db` 的所有对象（表/列/索引/数据）。
     **禁止**用 `USE ai_db;` 切库。
   - **可裸写的**：**业务库侧**（= 会话当前库，`mysql <业务库> < migrations/NNN_x.sql` 的目标库）的对象，
     裸写即落在业务库，**是设计，不是疏漏**，**不要给它加库名前缀，也不要"修正"成 `liquor_inventory.<table>`**
     （库名随环境变，写死反而引入新错）。
   - **已登记的业务库侧裸写清单**（`grep -n "CREATE TABLE IF NOT EXISTS [a-z_]" migrations/*.sql` 全量核对，2026-10-08）：

     | 文件 | 对象 | 说明 |
     |---|---|---|
     | 001_audit_log.sql | `t_ai_audit_log` | 业务库侧；建表已撤销为**存在性断言**（归属管理系统仓 121），断言里用 `TABLE_SCHEMA = DATABASE()` 判定 |
     | 002_mcp_token.sql | `t_mcp_token` | 业务库侧，本仓独占 |
     | 005_session_archive_billing.sql | `t_ai_session_archive` / `t_tenant_ai_billing` | 业务库侧，本仓独占 |
     | 006_ai_execution_plan.sql | `ai_execution_plan` | 业务库侧，本仓独占（**注意**：表名无 `t_` 前缀，但**在业务库**，不是 `ai_db`） |
     | 008_digital_employee.sql | `t_ai_employee` / `t_ai_employee_task` | 业务库侧，本仓独占 |
     | 015_ai_model_price.sql | `t_ai_model_price` | 业务库侧，本仓独占（AI 分档单价来源，R101-AI-07） |
     | 016_ai_idempotency.sql | `t_ai_idempotency` | 业务库侧，本仓独占（写工具幂等键：唯一键 `uk_ai_idempotency`，R101-AI-21） |
     | 017_ai_dead_letter.sql | `t_ai_dead_letter` | 业务库侧，本仓独占（bestEffort 死信落库：`op` + `created_at` 索引，R101-AI-22） |

     对照：`003_ai_db_evolution.sql` 的四张表（`ai_experience` / `ai_correction` / `ai_sample` / `ai_evolution_version`）
     是 `ai_db` 私有库对象，**全部显式写 `ai_db.`**；`013_backfill_sample_task_type.sql` 的回填/核验同样显式限定。
   - 为什么不用 `USE`：`USE` 改的是**会话当前库**。部署脚本是一个文件一条连接、按 NNN 顺序投放
     （`mysql <业务库> < migrations/NNN_x.sql`），一旦某文件以 `USE ai_db;` 收尾，
     若连接被复用或脚本按分号拆分执行，后续本该落在业务库的语句会**静默落进 ai_db**。
   - 为什么非当前库的对象禁止裸写：裸 `UPDATE ai_sample` 会打到会话当前库（业务库 `liquor_inventory`），
     而该表在 `ai_db` ⇒ ERROR 1146 ⇒ 部署脚本白名单（1060/1061/1050/1091）不含 1146 ⇒ **每次部署红**
     （run 37665016905 实证，见中央归档
     `projects/ai/archive/repo-docs-20261107/docs/reports/` 下的 R101 卡）。
   - 库名由 `003_ai_db_evolution.sql` 第 1 条 `CREATE DATABASE IF NOT EXISTS ai_db` 固定。
     私有库改名须改该行 + 全仓全部命中点，审计命令：`rg -n "ai_db\." migrations/`。
   - ⚠️ `@ai_db` 这个会话变量在本仓的语义是 **`DATABASE()`（= 业务库）**（见 004/005/008/009/010/011），
     **不是** ai_db。跨库段不要拿它当私有库名用。
   - **缺表语义区别对待**：DDL 脚本（003/007）缺表 = 结构不完整 ⇒ 必须报错让部署红；
     DML 回填脚本（013）缺表 ⇒ 打印「跳过」并 EXIT=0，不阻断部署，由就绪探针终判结构；
     **存在性断言脚本（001）**缺表 ⇒ 打印「该由管理系统仓 121 建表；AI 底座不建表」并 EXIT=0
     （它不是 DDL，只是把"归属"讲清楚；两个分支都打印，运维可见，不构成假绿）。

## 三、执行方式

- 本地开发：`mysql -u<user> -p<pass> <db> < migrations/001_ai_tables.sql`
- 服务器部署：`deploy/ai-base-deploy.sh` 启动前自动执行本目录未应用迁移（按 NNN 序号记录到 `schema_migrations` 表，P1-1 落地）。

## 四、表清单（规划）

| 迁移段 | 表 | 归属 | 状态 |
|---|---|---|---|
| ~~001~~ | t_ai_audit_log | **管理系统仓** | 🚫 **本仓已撤销建表**（2026-10-08，凌舟 R101 裁定）。`001_audit_log.sql` 改为**存在性断言**：表在业务库中存在 ⇒ 打印「已存在，跳过建表（归属：管理系统仓 121_ai_base_tables.sql）」；不存在 ⇒ 打印「该表应由管理系统仓 121_ai_base_tables.sql 建立；AI 底座不建表」。两分支均 `EXIT=0`（断言语义，非 DDL）。建表职责唯一落点：`wen-ssystem/docs/migrations/121_ai_base_tables.sql:58`（16 列与实体一致）。**顺序依赖**：管理系统仓迁移（后端启动期 `runMigrations`）须**先于** AI 底座迁移，当前部署顺序已满足 |
| 001 | t_ai_usage_daily / t_platform_ai_config / t_tenant_ai_config / t_tenant_ai_billing | 业务库 | ✅ 由管理系统仓建表，本仓不重复建（121_ai_base_tables.sql） |
| 001 | t_ai_external_model | 业务库 | ✅ 由管理系统仓建表，本仓不重复建（154_ai_external_model.sql） |
| 002 | t_mcp_token（MCP 对接令牌，P0-3） | 业务库 | ✅ 已建（002_mcp_token.sql） |
| 003 | ai_db 独立库 + ai_experience/ai_correction/ai_sample/ai_evolution_version（认知闭环，P1-1） | ai_db（独立 schema） | ✅ 已建（003_ai_db_evolution.sql）。⚠️ 旧 README 的 001 行写这四个表「待落地」是**错的** —— 它们一直由 003 建，2026-10-08 更正；四表**不在**管理系统仓，属本仓独占 |
| 004 | t_platform_ai_config 增加 ollama_fallback_enabled（本地兜底开关，P1-3） | 业务库 | ✅ 已建（004_platform_ai_config_fallback.sql） |
| 005 | t_ai_session_archive（会话冷备归档）+ t_tenant_ai_billing 补 balance 列（计费扣减，批次1） | 业务库 | ✅ 已建（005_session_archive_billing.sql） |
| 006 | ai_execution_plan（Agent 自主执行计划，第22章） | 业务库 | ✅ 已建（006_ai_execution_plan.sql） |
| 007 | t_platform_ai_config 补 evolution_auto_activate（E5 自治开关）+ ai_evolution_version 补 regression_accuracy/regression_evaluated_at（回归评测落库） | 业务库 + ai_db | ✅ 已建（007_e5_auto_close.sql） |
| 008 | t_ai_employee（岗位档案，含 dispatch_uids 边表）+ t_ai_employee_task（任务留痕）+ t_ai_audit_log 补 employee_uid（审计署名） | 业务库 | ✅ 已建（008_digital_employee.sql） |
| 009 | t_ai_audit_log 补 lane VARCHAR(16) / categories **JSON**（取证埋点，方案 12.4）+ idx_lane 索引 | 业务库 | ✅ 已建（009_audit_lane_categories.sql） |
| 010 | t_ai_employee_task 补 task_type / rating_result（评分回流产品化）+ t_ai_audit_log 补 triage_lane / triage_categories（意图分诊埋点） | 业务库 | ✅ 已建（010_rating_and_triage.sql） |
| 014 | t_ai_usage_daily 存量按三列合并 + provider/model 收敛为 NOT NULL DEFAULT 'unknown' + 补齐 `uk_tenant_date_provider (tenant_id, stat_date, provider)`（用量表去重，P0） | 业务库 |✅ 已建（014_usage_daily_unique_key.sql） |
| 015 | t_ai_model_price（AI 分档单价：prompt/completion 元/千Token，按 provider+model+生效时间留痕；R101-AI-03 的单价来源，R101-AI-07） | 业务库 | ✅ 已建（015_ai_model_price.sql） |
| 016 | t_ai_idempotency（写工具幂等键：`uk_ai_idempotency (tenant_id, tool_name, idem_key)` 唯一键 + `idx_ai_idempotency_cleanup` 清理索引；Redis SET NX 为前置闸门，本表为「至多一次落单」最终防线，R101-AI-21） | 业务库 | ✅ 已建（016_ai_idempotency.sql） |
| 017 | t_ai_dead_letter（bestEffort 死信落库：`op` + `created_at` 索引，保留 30 天分批清理；`setDefaultDeadLetterSink` 生产注册端，R101-AI-22） | 业务库 | ✅ 已建（017_ai_dead_letter.sql） |
| 027 | t_ai_capability_candidate / _version / _evaluation / _review / _binding / _audit（总台能力市场六表：候选→版本→评测→审核→绑定 + append-only 审计链；`uk_cap_candidate_tenant_key`、`uk_cap_version_candidate_ver`、`uk_cap_binding_scope` 三唯一键；spec_hash/dataset_hash 为 CHAR(64) 防篡改与口径漂移；AI-AGENT-CENTRAL-CAPABILITY-MARKET-01） | 业务库 | ✅ 已建（027_capability_market.sql） |

> 注：本表清单在 018–026 期间未逐条补登（历史缺口，不追溯改写）。027 起恢复登记。
> 桌面端（standalone）对应增量**本卡未交付**：`migrations-sqlite/**` 不在本卡 allowedPaths 内，
> 按红线不越界写入；增量内容已在证据目录留档（`deferred-sqlite-007_capability_market.*`），
> 待后继卡把 `migrations-sqlite/**` 纳入授权后落地。

> ⚠️ **014 的顺序依赖（P0，R6）**：写入侧 `src/bridge/audit-logger.ts` 的 `upsertDailyUsage`
> 用 `INSERT ... ON DUPLICATE KEY UPDATE` 汇总日用量，**去重能力完全依赖本迁移建立的唯一键**；
> 键建立前该UPSERT 退化为纯 INSERT，表按请求数膨胀（用量报表与超阈值告警静默失真）。
> ⇒ 本迁移**必须先于任何依赖该唯一键的写入路径生效**，不得移到服务启动之后，
> 也不得在唯一键缺失期间放行流量。
> 当前部署顺序（管理系统仓迁移含 121 建表 → AI 底座迁移 → 服务启动后写入）满足该约束。
> ⚠️ 014 执行前**必须先备份** `t_ai_usage_daily`（合并步骤会 DELETE 多余行，
> 数值已先 SUM 合并回保留行，但备份是唯一回滚手段）。

> **列归属约定**：`lane` / `categories` 只由 009 声明（与实体 `type:'json'` 对齐）；
> `triage_lane` / `triage_categories` 只由 010 声明。两文件**不得重复声明同一列**——
> 重复且类型不一致时，谁先执行决定最终列类型（2026-10-03 已修正，见 010 文件头）。

> ⚠️ **顺序依赖的必然结果（2026-10-08 撤销 001 建表后新增）**：
> 001 撤销建表 ⇒ `t_ai_audit_log` 的建表职责**只在管理系统仓 121**。
> 因此在**管理系统仓 121 未先执行**的库上按序重放本目录时，008/009/010 会因
> `ALTER TABLE t_ai_audit_log` 找不到表而报 **ERROR 1146**（这三个脚本只判定
> **列**是否存在，不判定表是否存在）。
> 这是**设计内的正确行为**，不是回归：008/009/010 是 DDL，缺表 = 结构不完整，必须让部署红。
> ⇒ **部署/初始化顺序必须是：管理系统仓 `runMigrations`（含 121）→ AI 底座迁移**。
> 实测（MySQL 8.0.28）：先 121 后全量，连跑两遍均 0 失败、`t_ai_audit_log` 终态 21 列；
> 若跳过 121 直接重放，008/009/010 报 1146（与 004/005/007/012/014 同类跨仓依赖缺失）。
> 应急修复：先执行 `wen-ssystem/docs/migrations/121_ai_base_tables.sql`，再重放本目录。

## 五、生产补齐（2026-09-27 首次，2026-10-05 仍未执行 —— 已第 3 次复测）

**探测结论（对生产实测，非推断）**：生产 AI 底座进程健康，但**迁移只执行到 006**，007 及之后全部未应用。

**2026-10-05 第三次复测**（改用就绪探针 `/api/health/ready` 自动化枚举，不再靠逐接口试）：

```json
{"status":"degraded","summary":{"missingTables":2,"missingColumns":32}}
```

| 库 | 缺失 |
|---|---|
| main（`liquor_inventory`） | 缺表 2：`t_ai_employee`、`t_ai_employee_task`；缺列 30 |
| `ai_db` | 缺列 2：`ai_evolution_version.regression_accuracy` / `regression_evaluated_at` |

缺失项100% 对应 007/008/009/010/011 声明的列，**逐一核对无遗漏、无多余**：

| 迁移 | 生产缺失 |
|---|---|
| 007 | `t_platform_ai_config.evolution_auto_activate`、`ai_evolution_version.regression_accuracy` / `regression_evaluated_at` |
| 008 | `t_ai_employee`、`t_ai_employee_task` 两张表 + `t_ai_audit_log.employee_uid` |
| 009 | `t_ai_audit_log.lane` / `categories` |
| 010 | `t_ai_employee_task.task_type` / `rating_result`、`t_ai_audit_log.triage_lane` / `triage_categories` |
| 011 | `t_ai_employee_task.tenant_id` |

**历史探测记录**：

| 端点 | 生产实测 | 根因 |
|---|---|---|
| `GET /ai-api/api/health` | ✅ 200 `{"status":"ok","service":"zhixiang-ai-base"}` | 进程正常 |
| `GET /ai-api/api/health/ready` | ⚠️200但 `status: degraded`（缺 2 表 32 列） | 探针已上线，结构未跟上 |
| `POST /api/chat`（持有效 JWT） | ❌ 500 `Unknown column 'PlatformAiConfigEntity.evolution_auto_activate' in 'field list'` | **007 未执行**，走 AiConfigService 即崩，**所有对话全挂** |
| `GET /api/ai/employees`（持有效 JWT） | ❌ 500 `Table 'liquor_inventory.t_ai_employee' doesn't exist` | **008 未执行**，数字员工功能生产完全不可用 |
| `GET /api/chat/models`、`/api/chat/confirmations`、`/api/ai/agent/plans` | ✅ 200 | 依赖 001–006，已应用 |
| `POST /api/admin/auth/demo-login` | ⚠️ 200（空 body 即返回 `SUPER_ADMIN` 令牌） | **P0 安全问题**，见 `projects/ai/archive/repo-docs-20261107/docs/规范/生产安全核查.md` |

> **2026-10-05 复测结论**：状态与 2026-09-27 首次、2026-10-03 第二次**完全一致**，期间无人执行补齐。
> 根因是部署流水线（`deploy/ai-base-deploy.sh`）**只拉代码构建、不跑迁移**，属流程缺口而非遗漏。
> 治本方案：把迁移纳入部署流水线（需跨仓改管理系统 `deploy/ai-base-deploy.sh`）。

即：**部署（代码）已完成，但数据库结构没跟上，服务实际不可用**。

**补齐命令**（在数据库所在机器执行，业务库为 `liquor_inventory`，AI 私有库为 `ai_db`）：

```bash
# 业务库：007 的 t_platform_ai_config 段 + 008 + 009 + 010 + 011（严格按序）
mysql -u<user> -p liquor_inventory < migrations/007_e5_auto_close.sql
mysql -u<user> -p liquor_inventory < migrations/008_digital_employee.sql
mysql -u<user> -p liquor_inventory < migrations/009_audit_lane_categories.sql
mysql -u<user> -p liquor_inventory < migrations/010_rating_and_triage.sql
mysql -u<user> -p liquor_inventory < migrations/011_employee_task_tenant.sql
```

> 007 分两段：`t_platform_ai_config` 在业务库，另一段脚本内已显式写成 `ai_db.ai_evolution_version`，
> 因此对业务库执行一次即可（前提是 MySQL 账号对 `ai_db` 也有权限；如无权限则单独对 ai_db 执行该段）。
> 五个脚本均已改为幂等（information_schema 判定），**可安全重复执行**，重复跑只会输出"已存在，跳过"。

> ⚠️ **执行顺序（2026-10-05 补充）**：必须严格按**007 → 008 → 009 → 010 → 011** 顺序。
> 010 依赖 008 建的 `t_ai_employee_task`；011 同样依赖 008（按 `employee_id` 关联 `t_ai_employee` 回填历史行）。
> 009 必须早于 010（`lane`/`categories` 由 009 声明为 JSON，与实体一致；010 不再声明这两列）。

> ⚠️ **MySQL 8.0 语法红线**：加列/加索引**不能用** `ADD COLUMN IF NOT EXISTS` / `ADD INDEX IF NOT EXISTS`
> —— 那是 MariaDB 语法，MySQL 8.0 会直接语法报错。正确写法见 007 / 008 末段 / 009 现行版本
> （`information_schema` 判定 + `PREPARE` 动态 SQL）。

**验证**：

```bash
# 一键核验（推荐）：就绪探针会自动枚举缺失表/列，status 变ready 即补齐完成
curl -s https://saas.onepan.cn/ai-api/api/health/ready
# 关注 summary.missingTables / summary.missingColumns 归零，status 从 degraded 转 ok
```

补齐后再跑性能/能力基准（`scripts/perf-bench.js`、`tool-bench.js`）才有意义 —— 未补齐时 bench 拿到的全是错误响应
（TTFB 看着很快、但 tokens/迭代/工具调用全为 0，是假数据）。

## 六、根因分析：为什么迁移会"停滞 6 天"（2026-10-03 调查）

前五节讲"怎么补"，这一节讲"**为什么一直没补**"——不解决根因，下次新增迁移还会重演。

**调查结论**：本仓**没有任何执行迁移的入口**。

| 排查项 | 结果 |
|---|---|
| 本仓有无部署脚本 | ❌ 无（仅 `scripts/dev-stack-restart.sh` 等本地开发脚本） |
| 有无 npm script 跑迁移 | ❌ 无（`package.json` 只有 build/start/lint/test 系） |
| 有无 CI 配置引用 `migrations/` | ❌ 无 |
| 部署流水线做了什么 | 由**管理系统仓**的 `auto-deploy.sh` → `deploy/ai-base-deploy.sh` 负责，本仓只被当作"代码包"拉取编译重启 |
| 结果 | **代码每次发布自动部署，数据库迁移需人工执行**，而这一步没有任何提示/校验/阻断，于是被漏掉 |

**这解释了三个此前想不通的现象**：

1. **为什么 `/api/health` 一直 200**——健康检查只验证进程存活，不校验表结构，迁移缺失完全不可见。
2. **为什么代码侧工作持续推进、生产却零进展**——两条链路完全解耦，代码发版不触发迁移。
3. **为什么拖了 6 天**——因为没人会"想起来"去执行它；没有失败信号提醒，就一直搁着。

**根治方向（需跨仓，需你决策）**：

- **方案 A（推荐）：把迁移纳入部署流水线**。在管理系统的 `deploy/ai-base-deploy.sh` 末尾加一步"按序执行未应用的迁移"，并把执行结果纳入部署自检（失败则回滚/告警）。本仓配合：新增迁移时同步更新一个 `migrations/APPLIED.md` 标记文件，脚本据此判断哪些需要执行。
- **方案 B（低成本兜底）：加启动自检**。本仓可在启动时探测关键表/列是否存在，缺失时**打印醒目告警并把 `/api/health` 状态置为 `degraded`**（而非崩溃，避免生产挂掉），配合外部监控告警。可立即落地，但只是"更早发现"，不解决"没人执行"。
- **方案 C：维持现状 + 人工补齐**。仅当部署流水线的负责人明确表示"迁移由 DBA 统一管控"时才成立——那么需要在部署文档里写清"新增迁移后必须通知 DBA"，否则仍会漏。

> 当前采取的是「B 的雏形 + C 的操作手册」：README 本节即操作手册，脚本侧改造（本仓可做）见下。

## 七、已落地：迁移状态自检端点 `GET /api/health/ready`（2026-10-04）

由于部署脚本跨仓，本仓先把"**迁移是否已应用**"变成**可观测的**（而不是靠人去想）。方案 B 已实现：

```
GET /api/health/ready
→ { status: "ready" | "degraded",
    databases: [{ scope, expectedTables, expectedColumns, missingTables, missingColumns, ... }],
    summary: { missingTables, missingColumns },
    message?: "修复指引（degraded 时）" }
响应头：X-AI-Readiness: ready | degraded
```

**实现要点**（`src/ops/readiness.service.ts`）：

| 设计 | 做法 | 为什么 |
|---|---|---|
| 期望清单 | 从 `DataSource.entityMetadatas` **自动派生**（表名 + `columns[].databaseName`） | 新增实体/加字段后自动纳入检查，无需维护任何清单——从根上消除"清单与代码脱节"（内联 DTO 失效、迁移与实体不一致都是同一类病根） |
| 采集方式 | 每个库**一条** `information_schema.COLUMNS` + `TABLE_SCHEMA = DATABASE()` | 20 张表只 1 次往返（不是 20 次 `SHOW COLUMNS`）；`DATABASE()` 天然限定自身库，主库与 `ai_db` 互不误判 |
| 缺失计数 | `summary` 用**真实总数**，明细超 50 条才截断 | 报警数字必须可信——否则 60 个缺列被报成 50，运维会低估故障范围 |
| 状态码 | `degraded` **仍返 200** | 5xx 会被容器编排/pm2 判为进程故障而重启，而重启补不上缺失的列，只会把"数据层不完整"放大成"服务不可用" |
| 结果缓存 | **默认不缓存**（`AI_READINESS_TTL_MS=0`），只保留 inFlight 并发去重 | 见下方"踩过的坑" |
| 不可达 | DataSource 未注入/未初始化/查询失败 → 明确 `degraded` + error | 探针绝不能谎报 ready |

**踩过的坑（真实降级验证发现，单测无法暴露）**：

用"临时 DROP 一列 → 立即探测"的真实破坏性验证（而非只跑单测）才发现：

1. **v1 结果 TTL 缓存 30s** → 删列后立即探测**仍报 ready**，故障后 30 秒内完全静默，恰好在最需要报警的时刻丢掉信号。
2. **v2 改成"只缓存 ready、不缓存 degraded"** → 单测全绿，但**实测依旧漏报**：ready 缓存生效期间根本不进探测逻辑，删列后照样直接返回旧结论。
   （教训：**单测证明不了缓存期内的行为**，必须有真实降级验证。）
3. **定案：默认不缓存**。理由是**缓存与本探针的职责本质矛盾**——探针存在的意义就是"立刻发现结构漂移"，任何 TTL 都必然制造盲区；而实测单次全量探测仅 **27~45ms**，远低于漏报一次迁移事故的代价。
   仅保留 inFlight 并发去重：并发请求共享同一次探测，省掉 N 倍 DB 负载且**不引入任何陈旧数据**。

**实测验收结果**（本地真实 MySQL，默认配置）：

| 场景 | 结果 |
|---|---|
| 结构完整 | `ready`，主库 17 表/188 列 + `ai_db` 4 表/36 列，耗时 27ms |
| 连续探测 | `cached=false`（默认不缓存） |
| DROP `t_ai_audit_log.triage_lane` 后立即探测 | `degraded`，精确报出 `t_ai_audit_log.triage_lane`，`summary.missingColumns=1` |
| 恢复该列后 | 自动回 `ready` |

**代码**：`src/ops/readiness.service.ts` + 21 条单测（`readiness.service.spec.ts`）+ 端点 `src/app.controller.ts`。
**接入方式**：外部监控或流水线自检检查此端点，读 `status` 字段或 `X-AI-Readiness` 响应头。

> 仍待你决策：是否需要把 `/api/health` 也切成按 `ready` 返回状态？**目前刻意未改** —— `/api/health` 保持"仅表示进程存活"的原语义，避免影响现有监控与 pm2 判定；两个端点职责分离（存活 vs 就绪）也是 Kubernetes 惯例。

