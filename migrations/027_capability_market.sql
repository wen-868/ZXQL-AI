-- 027 总台能力市场：能力候选/版本/评测/审核/绑定 + 来源治理与审计链
-- AI-AGENT-CENTRAL-CAPABILITY-MARKET-01（parent: AI-AGENT-LEARNING-LOOP-01）
-- 目标：建立能力市场的六张表，支撑后续 Capability Resolver 分发：
--   候选（candidate）→ 版本（version）→ 评测（evaluation）→ 审核（review）→ 绑定（binding）
--   全程带来源治理（source_kind/source_ref）与审计链（audit_trace_id 贯穿五表）
-- 幂等：CREATE TABLE IF NOT EXISTS + information_schema 判定 + PREPARE 动态 SQL
-- 业务库侧，裸写表名；注释内不得出现分号
-- 重要：本文件依赖 MySQL 会话变量，必须整文件执行（mysql <db> < 027_xxx.sql）

-- 一、能力候选：市场入口，一条候选代表"某个来源提出的可被评测的能力"
CREATE TABLE IF NOT EXISTS t_ai_capability_candidate (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键ID',
  tenant_id VARCHAR(36) NOT NULL COMMENT '租户ID（default=平台公共能力）',
  capability_key VARCHAR(128) NOT NULL COMMENT '能力键（稳定标识，如 sales.order.create）',
  display_name VARCHAR(128) NOT NULL COMMENT '展示名',
  description TEXT NULL COMMENT '能力说明',
  source_kind VARCHAR(32) NOT NULL COMMENT '来源类别：manual/learning/eval/import',
  source_ref VARCHAR(160) NULL COMMENT '来源引用（经验ID/评测ID/导入批次）',
  source_detail JSON NULL COMMENT '来源明细（可追溯的原始出处快照）',
  status VARCHAR(16) NOT NULL DEFAULT 'draft' COMMENT '状态：draft/submitted/evaluating/approved/rejected/retired',
  latest_version_id BIGINT UNSIGNED NULL COMMENT '当前生效版本ID（指向 t_ai_capability_version）',
  audit_trace_id VARCHAR(64) NULL COMMENT '审计追踪ID（贯穿候选/版本/评测/审核/绑定）',
  created_by VARCHAR(64) NULL COMMENT '创建人（管理端身份）',
  deleted_at DATETIME(3) NULL COMMENT '软删时间（NULL=未删）',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_cap_candidate_tenant_key (tenant_id, capability_key),
  KEY idx_cap_candidate_status (tenant_id, status, deleted_at),
  KEY idx_cap_candidate_source (source_kind, source_ref),
  KEY idx_cap_candidate_trace (audit_trace_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 总台能力市场-能力候选';

-- 二、能力版本：同一候选的不可变版本快照
CREATE TABLE IF NOT EXISTS t_ai_capability_version (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键ID',
  tenant_id VARCHAR(36) NOT NULL COMMENT '租户ID',
  candidate_id BIGINT UNSIGNED NOT NULL COMMENT '所属候选ID',
  version VARCHAR(32) NOT NULL COMMENT '版本号（语义化，如 1.0.0）',
  spec JSON NOT NULL COMMENT '能力规格（工具清单/入参出参契约/提示词引用）',
  spec_hash CHAR(64) NOT NULL COMMENT '规格内容哈希（SHA256，防篡改与去重）',
  source_kind VARCHAR(32) NOT NULL COMMENT '来源类别：manual/learning/eval/import',
  source_ref VARCHAR(160) NULL COMMENT '来源引用',
  status VARCHAR(16) NOT NULL DEFAULT 'staged' COMMENT '状态：staged/candidate/active/deprecated',
  audit_trace_id VARCHAR(64) NULL COMMENT '审计追踪ID',
  created_by VARCHAR(64) NULL COMMENT '创建人',
  deleted_at DATETIME(3) NULL COMMENT '软删时间',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_cap_version_candidate_ver (candidate_id, version),
  KEY idx_cap_version_tenant_status (tenant_id, status, deleted_at),
  KEY idx_cap_version_hash (spec_hash),
  KEY idx_cap_version_trace (audit_trace_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 总台能力市场-能力版本';

-- 三、能力评测：固定集口径的评测结果，引用 version 与固定集
CREATE TABLE IF NOT EXISTS t_ai_capability_evaluation (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键ID',
  tenant_id VARCHAR(36) NOT NULL COMMENT '租户ID',
  candidate_id BIGINT UNSIGNED NOT NULL COMMENT '候选ID',
  version_id BIGINT UNSIGNED NOT NULL COMMENT '被评测版本ID',
  dataset_key VARCHAR(64) NOT NULL COMMENT '固定集键（口径不可变，如 fixed-gold）',
  dataset_hash CHAR(64) NOT NULL COMMENT '固定集内容哈希（防口径漂移）',
  case_total INT NOT NULL DEFAULT 0 COMMENT '用例总数',
  case_passed INT NOT NULL DEFAULT 0 COMMENT '通过用例数',
  case_failed INT NOT NULL DEFAULT 0 COMMENT '失败用例数',
  success_rate DECIMAL(6,4) NULL COMMENT '成功率',
  permission_violations INT NOT NULL DEFAULT 0 COMMENT '越权次数',
  p95_latency_ms INT NULL COMMENT 'P95 延迟毫秒',
  avg_cost_usd DECIMAL(10,6) NULL COMMENT '平均成本（美元）',
  decision VARCHAR(16) NOT NULL DEFAULT 'pending' COMMENT '结论：pending/promote/block',
  decision_reasons JSON NULL COMMENT '结论理由清单',
  result_detail JSON NULL COMMENT '逐用例结果（可追溯）',
  audit_trace_id VARCHAR(64) NULL COMMENT '审计追踪ID',
  created_by VARCHAR(64) NULL COMMENT '创建人',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  PRIMARY KEY (id),
  KEY idx_cap_eval_version (version_id, created_at),
  KEY idx_cap_eval_tenant (tenant_id, dataset_key),
  KEY idx_cap_eval_decision (decision),
  KEY idx_cap_eval_trace (audit_trace_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 总台能力市场-能力评测';

-- 四、能力审核：人工审核留痕，绑定评测结论
CREATE TABLE IF NOT EXISTS t_ai_capability_review (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键ID',
  tenant_id VARCHAR(36) NOT NULL COMMENT '租户ID',
  candidate_id BIGINT UNSIGNED NOT NULL COMMENT '候选ID',
  version_id BIGINT UNSIGNED NOT NULL COMMENT '被审核版本ID',
  evaluation_id BIGINT UNSIGNED NULL COMMENT '依据的评测ID',
  decision VARCHAR(16) NOT NULL COMMENT '审核结论：approved/rejected/changes_requested',
  reason VARCHAR(500) NULL COMMENT '审核意见',
  reviewer_id VARCHAR(64) NULL COMMENT '审核人ID（管理端身份）',
  reviewer_name VARCHAR(64) NULL COMMENT '审核人名称',
  audit_trace_id VARCHAR(64) NULL COMMENT '审计追踪ID',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  PRIMARY KEY (id),
  KEY idx_cap_review_candidate (candidate_id, created_at),
  KEY idx_cap_review_version (version_id),
  KEY idx_cap_review_decision (decision),
  KEY idx_cap_review_trace (audit_trace_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 总台能力市场-能力审核';

-- 五、能力绑定：能力版本与员工/工具作用域的绑定关系
CREATE TABLE IF NOT EXISTS t_ai_capability_binding (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键ID',
  tenant_id VARCHAR(36) NOT NULL COMMENT '租户ID',
  candidate_id BIGINT UNSIGNED NOT NULL COMMENT '候选ID',
  version_id BIGINT UNSIGNED NOT NULL COMMENT '绑定的版本ID',
  bind_type VARCHAR(32) NOT NULL COMMENT '绑定类型：employee/toolset/tenant_default',
  bind_target VARCHAR(128) NOT NULL COMMENT '绑定目标（员工UID/工具集键/tenant）',
  status VARCHAR(16) NOT NULL DEFAULT 'active' COMMENT '状态：active/revoked',
  audit_trace_id VARCHAR(64) NULL COMMENT '审计追踪ID',
  created_by VARCHAR(64) NULL COMMENT '创建人',
  revoked_at DATETIME(3) NULL COMMENT '解绑时间',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_cap_binding_scope (tenant_id, bind_type, bind_target, version_id),
  KEY idx_cap_binding_status (tenant_id, status),
  KEY idx_cap_binding_version (version_id),
  KEY idx_cap_binding_trace (audit_trace_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 总台能力市场-能力绑定';

-- 六、审计链：来源治理与全链路可追溯（append-only，不更新不删除）
CREATE TABLE IF NOT EXISTS t_ai_capability_audit (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键ID',
  tenant_id VARCHAR(36) NOT NULL COMMENT '租户ID',
  audit_trace_id VARCHAR(64) NOT NULL COMMENT '审计追踪ID（贯穿五表的同值）',
  entity_type VARCHAR(32) NOT NULL COMMENT '实体类型：candidate/version/evaluation/review/binding',
  entity_id BIGINT UNSIGNED NOT NULL COMMENT '实体ID',
  action VARCHAR(32) NOT NULL COMMENT '动作：create/submit/evaluate/review/bind/revoke/retire',
  from_status VARCHAR(16) NULL COMMENT '变更前状态',
  to_status VARCHAR(16) NULL COMMENT '变更后状态',
  source_kind VARCHAR(32) NULL COMMENT '来源类别',
  source_ref VARCHAR(160) NULL COMMENT '来源引用',
  operator_id VARCHAR(64) NULL COMMENT '操作人ID',
  operator_name VARCHAR(64) NULL COMMENT '操作人名称',
  detail JSON NULL COMMENT '动作明细（不含敏感信息）',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  PRIMARY KEY (id),
  KEY idx_cap_audit_trace (audit_trace_id),
  KEY idx_cap_audit_entity (entity_type, entity_id),
  KEY idx_cap_audit_tenant_time (tenant_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 总台能力市场-审计链（append-only）';
