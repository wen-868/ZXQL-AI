-- 029 能力解析审计：每次 Capability Resolver 解析的可审计快照
-- AI-AGENT-CAPABILITY-DISTRIBUTION-01（parent: AI-AGENT-CENTRAL-CAPABILITY-MARKET-01）
-- 目标：中央/租户/员工/记忆/知识五层能力合并入运行时，解析结果 append-only 可审计
-- 幂等：CREATE TABLE IF NOT EXISTS + information_schema 判定
-- 业务库侧，裸写表名；注释内不得出现分号

CREATE TABLE IF NOT EXISTS t_ai_capability_resolution (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键ID',
  tenant_id VARCHAR(36) NOT NULL COMMENT '租户ID',
  employee_id VARCHAR(64) NULL COMMENT '员工/用户ID（可选，启用即双维隔离）',
  audit_trace_id CHAR(64) NOT NULL COMMENT '审计追踪ID',
  input_hash CHAR(64) NOT NULL COMMENT '解析输入哈希（SHA256）',
  catalog_version VARCHAR(16) NOT NULL COMMENT '内置能力目录版本',
  source_counts JSON NULL COMMENT '各层来源计数',
  version_refs JSON NULL COMMENT '解析引用的能力版本',
  merged JSON NULL COMMENT '合并后的能力清单（含禁用与跳过原因）',
  capability_count INT NOT NULL DEFAULT 0 COMMENT '生效能力数',
  disabled_count INT NOT NULL DEFAULT 0 COMMENT '被禁用能力数',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '解析时间',
  PRIMARY KEY (id),
  KEY idx_cap_resolution_tenant (tenant_id, employee_id, created_at),
  KEY idx_cap_resolution_trace (audit_trace_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 能力解析审计快照';
