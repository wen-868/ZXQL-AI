-- 026 学习回路：纠错/采纳/评分事件回流 + 经验回流与效果回采
-- AI-AGENT-LEARNING-LOOP-01（parent: AI-AGENT-PERSONAL-MEMORY-01）
-- 目标：在个人记忆闭环之上接通学习回路，把纠错/采纳/评分事件沉淀为可评测的经验回流记录，
--       并支持效果回采（命中/成功/失败计数 + 效果分），形成闭环数据链路
-- 幂等：information_schema 判定 + PREPARE 动态 SQL
-- 业务库侧，裸写表名；注释内不得出现分号

-- 一、t_ai_learning_log 补事件回流维度（tenant + user 双维、信号类型、评分、去重键）
SET @ll_user_id_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_learning_log'
     AND COLUMN_NAME = 'user_id'
);
SET @ll_user_id_ddl := IF(
  @ll_user_id_exists = 0,
  'ALTER TABLE t_ai_learning_log ADD COLUMN user_id VARCHAR(64) NULL COMMENT ''员工/用户ID（可选，启用即双维隔离）'' AFTER tenant_id',
  'SELECT 1'
);
PREPARE ll_uid_stmt FROM @ll_user_id_ddl;
EXECUTE ll_uid_stmt;
DEALLOCATE PREPARE ll_uid_stmt;

SET @ll_signal_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_learning_log'
     AND COLUMN_NAME = 'signal_type'
);
SET @ll_signal_ddl := IF(
  @ll_signal_exists = 0,
  'ALTER TABLE t_ai_learning_log ADD COLUMN signal_type VARCHAR(32) NULL COMMENT ''事件信号：correction/adoption/rating/experience''',
  'SELECT 1'
);
PREPARE ll_sig_stmt FROM @ll_signal_ddl;
EXECUTE ll_sig_stmt;
DEALLOCATE PREPARE ll_sig_stmt;

SET @ll_score_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_learning_log'
     AND COLUMN_NAME = 'score'
);
SET @ll_score_ddl := IF(
  @ll_score_exists = 0,
  'ALTER TABLE t_ai_learning_log ADD COLUMN score DECIMAL(5,2) NULL COMMENT ''评分（0-100，rating 信号用）''',
  'SELECT 1'
);
PREPARE ll_score_stmt FROM @ll_score_ddl;
EXECUTE ll_score_stmt;
DEALLOCATE PREPARE ll_score_stmt;

SET @ll_source_ref_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_learning_log'
     AND COLUMN_NAME = 'source_ref'
);
SET @ll_source_ref_ddl := IF(
  @ll_source_ref_exists = 0,
  'ALTER TABLE t_ai_learning_log ADD COLUMN source_ref VARCHAR(128) NULL COMMENT ''事件来源引用（会话ID/记忆键/经验ID）''',
  'SELECT 1'
);
PREPARE ll_src_stmt FROM @ll_source_ref_ddl;
EXECUTE ll_src_stmt;
DEALLOCATE PREPARE ll_src_stmt;

SET @ll_dedup_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_learning_log'
     AND COLUMN_NAME = 'dedup_key'
);
SET @ll_dedup_ddl := IF(
  @ll_dedup_exists = 0,
  'ALTER TABLE t_ai_learning_log ADD COLUMN dedup_key VARCHAR(160) NULL COMMENT ''事件去重键（同键不重复回流）''',
  'SELECT 1'
);
PREPARE ll_dedup_stmt FROM @ll_dedup_ddl;
EXECUTE ll_dedup_stmt;
DEALLOCATE PREPARE ll_dedup_stmt;

-- 二、学习经验回流表：经验写入 + 效果回采计数
CREATE TABLE IF NOT EXISTS t_ai_learning_experience (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '主键ID',
  tenant_id VARCHAR(36) NOT NULL COMMENT '租户ID',
  user_id VARCHAR(64) NULL COMMENT '员工/用户ID（可选，启用即双维隔离）',
  exp_type VARCHAR(32) NOT NULL COMMENT '经验类型：correction/adoption/rating/experience',
  source_kind VARCHAR(32) NOT NULL COMMENT '来源类别：personal_memory/episodic/archival/manual',
  source_ref VARCHAR(128) NULL COMMENT '来源引用（记忆键/情节ID/事件ID）',
  memory_key VARCHAR(128) NULL COMMENT '关联的个人记忆键',
  payload JSON NULL COMMENT '经验内容',
  confidence DECIMAL(3,2) NULL COMMENT '置信度 0.00-1.00',
  hit_count INT NOT NULL DEFAULT 0 COMMENT '效果回采：命中次数',
  success_count INT NOT NULL DEFAULT 0 COMMENT '效果回采：正向次数',
  fail_count INT NOT NULL DEFAULT 0 COMMENT '效果回采：负向次数',
  effect_score DECIMAL(5,2) NULL COMMENT '效果分（-100 到 100，正向减负向归一）',
  status VARCHAR(16) NOT NULL DEFAULT 'active' COMMENT '状态：active/retired',
  correction_of BIGINT UNSIGNED NULL COMMENT '纠错来源ID（指向被纠错的经验）',
  audit_trace_id VARCHAR(64) NULL COMMENT '审计追踪ID',
  expires_at DATETIME(3) NULL COMMENT '过期时间（NULL=永不过期）',
  deleted_at DATETIME(3) NULL COMMENT '软删时间（NULL=未删）',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
  PRIMARY KEY (id),
  KEY idx_learning_exp_tenant_user (tenant_id, user_id),
  KEY idx_learning_exp_type (exp_type),
  KEY idx_learning_exp_source (source_kind, source_ref),
  KEY idx_learning_exp_status (status, deleted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='AI 学习经验回流与效果回采';

-- 三、事件回流检索索引：按 (tenant, user, signal) 定位事件流
SET @idx_ll_tenant_user_signal_exists := (
  SELECT COUNT(1) FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_learning_log'
     AND INDEX_NAME = 'idx_learning_tenant_user_signal'
);
SET @idx_ll_tenant_user_signal_ddl := IF(
  @idx_ll_tenant_user_signal_exists = 0,
  'CREATE INDEX idx_learning_tenant_user_signal ON t_ai_learning_log(tenant_id, user_id, signal_type)',
  'SELECT 1'
);
PREPARE idx_ll_sig_stmt FROM @idx_ll_tenant_user_signal_ddl;
EXECUTE idx_ll_sig_stmt;
DEALLOCATE PREPARE idx_ll_sig_stmt;

-- 四、事件去重索引：同一 dedup_key 不重复回流
SET @idx_ll_dedup_exists := (
  SELECT COUNT(1) FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_learning_log'
     AND INDEX_NAME = 'idx_learning_dedup'
);
SET @idx_ll_dedup_idx_ddl := IF(
  @idx_ll_dedup_exists = 0,
  'CREATE INDEX idx_learning_dedup ON t_ai_learning_log(tenant_id, dedup_key)',
  'SELECT 1'
);
PREPARE idx_ll_dedup_stmt FROM @idx_ll_dedup_idx_ddl;
EXECUTE idx_ll_dedup_stmt;
DEALLOCATE PREPARE idx_ll_dedup_stmt;

-- 五、经验检索索引：按 (tenant, user, status) 取有效经验
SET @idx_learning_exp_tenant_user_status_exists := (
  SELECT COUNT(1) FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_learning_experience'
     AND INDEX_NAME = 'idx_learning_exp_tenant_user_status'
);
SET @idx_learning_exp_tenant_user_status_ddl := IF(
  @idx_learning_exp_tenant_user_status_exists = 0,
  'CREATE INDEX idx_learning_exp_tenant_user_status ON t_ai_learning_experience(tenant_id, user_id, status, deleted_at)',
  'SELECT 1'
);
PREPARE idx_lexp_stmt FROM @idx_learning_exp_tenant_user_status_ddl;
EXECUTE idx_lexp_stmt;
DEALLOCATE PREPARE idx_lexp_stmt;