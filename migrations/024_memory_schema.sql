-- 024 记忆 schema 补全：个人与长期记忆 userId/customerId 维度、索引、配额、隔离、可删除/纠错约束
-- AI-AGENT-MEMORY-SCHEMA-01
-- 目标：episodic/archival 必须包含 tenantId、userId、可选 customerId；建立索引、配额、隔离和可删除/纠错约束
-- 幂等：information_schema 判定 + PREPARE 动态 SQL
-- 业务库侧（liquor_inventory/zxql_ms_verify_s5），裸写表名
-- 注释内不得出现分号

-- 一、t_ai_ltm_profile 补 user_id/customer_id/软删/纠错/审计/过期字段
SET @profile_user_id_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_profile'
     AND COLUMN_NAME = 'user_id'
);
SET @profile_user_id_ddl := IF(
  @profile_user_id_exists = 0,
  'ALTER TABLE t_ai_ltm_profile ADD COLUMN user_id VARCHAR(64) NULL COMMENT ''用户ID（可选）'' AFTER tenant_id',
  'SELECT 1'
);
PREPARE profile_uid_stmt FROM @profile_user_id_ddl;
EXECUTE profile_uid_stmt;
DEALLOCATE PREPARE profile_uid_stmt;

SET @profile_cust_id_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_profile'
     AND COLUMN_NAME = 'customer_id'
);
SET @profile_cust_id_ddl := IF(
  @profile_cust_id_exists = 0,
  'ALTER TABLE t_ai_ltm_profile ADD COLUMN customer_id VARCHAR(64) NULL COMMENT ''客户ID（可选，运营客户端）'' AFTER user_id',
  'SELECT 1'
);
PREPARE profile_cid_stmt FROM @profile_cust_id_ddl;
EXECUTE profile_cid_stmt;
DEALLOCATE PREPARE profile_cid_stmt;

SET @profile_deleted_at_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_profile'
     AND COLUMN_NAME = 'deleted_at'
);
SET @profile_deleted_at_ddl := IF(
  @profile_deleted_at_exists = 0,
  'ALTER TABLE t_ai_ltm_profile ADD COLUMN deleted_at DATETIME(3) NULL COMMENT ''软删时间（NULL=未删）''',
  'SELECT 1'
);
PREPARE profile_del_stmt FROM @profile_deleted_at_ddl;
EXECUTE profile_del_stmt;
DEALLOCATE PREPARE profile_del_stmt;

SET @profile_correction_of_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_profile'
     AND COLUMN_NAME = 'correction_of'
);
SET @profile_correction_of_ddl := IF(
  @profile_correction_of_exists = 0,
  'ALTER TABLE t_ai_ltm_profile ADD COLUMN correction_of BIGINT UNSIGNED NULL COMMENT ''纠错来源ID（指向被纠错的记录）''',
  'SELECT 1'
);
PREPARE profile_corr_stmt FROM @profile_correction_of_ddl;
EXECUTE profile_corr_stmt;
DEALLOCATE PREPARE profile_corr_stmt;

SET @profile_audit_trace_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_profile'
     AND COLUMN_NAME = 'audit_trace_id'
);
SET @profile_audit_trace_ddl := IF(
  @profile_audit_trace_exists = 0,
  'ALTER TABLE t_ai_ltm_profile ADD COLUMN audit_trace_id VARCHAR(64) NULL COMMENT ''审计追踪ID''',
  'SELECT 1'
);
PREPARE profile_at_stmt FROM @profile_audit_trace_ddl;
EXECUTE profile_at_stmt;
DEALLOCATE PREPARE profile_at_stmt;

SET @profile_expires_at_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_profile'
     AND COLUMN_NAME = 'expires_at'
);
SET @profile_expires_at_ddl := IF(
  @profile_expires_at_exists = 0,
  'ALTER TABLE t_ai_ltm_profile ADD COLUMN expires_at DATETIME(3) NULL COMMENT ''过期时间（NULL=永不过期）''',
  'SELECT 1'
);
PREPARE profile_exp_stmt FROM @profile_expires_at_ddl;
EXECUTE profile_exp_stmt;
DEALLOCATE PREPARE profile_exp_stmt;

-- 二、t_ai_ltm_episodic 补 user_id/customer_id/软删/纠错/审计/过期字段
SET @episodic_user_id_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_episodic'
     AND COLUMN_NAME = 'user_id'
);
SET @episodic_user_id_ddl := IF(
  @episodic_user_id_exists = 0,
  'ALTER TABLE t_ai_ltm_episodic ADD COLUMN user_id VARCHAR(64) NULL COMMENT ''用户ID（可选）'' AFTER tenant_id',
  'SELECT 1'
);
PREPARE episodic_uid_stmt FROM @episodic_user_id_ddl;
EXECUTE episodic_uid_stmt;
DEALLOCATE PREPARE episodic_uid_stmt;

SET @episodic_cust_id_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_episodic'
     AND COLUMN_NAME = 'customer_id'
);
SET @episodic_cust_id_ddl := IF(
  @episodic_cust_id_exists = 0,
  'ALTER TABLE t_ai_ltm_episodic ADD COLUMN customer_id VARCHAR(64) NULL COMMENT ''客户ID（可选，运营客户端）'' AFTER user_id',
  'SELECT 1'
);
PREPARE episodic_cid_stmt FROM @episodic_cust_id_ddl;
EXECUTE episodic_cid_stmt;
DEALLOCATE PREPARE episodic_cid_stmt;

SET @episodic_deleted_at_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_episodic'
     AND COLUMN_NAME = 'deleted_at'
);
SET @episodic_deleted_at_ddl := IF(
  @episodic_deleted_at_exists = 0,
  'ALTER TABLE t_ai_ltm_episodic ADD COLUMN deleted_at DATETIME(3) NULL COMMENT ''软删时间（NULL=未删）''',
  'SELECT 1'
);
PREPARE episodic_del_stmt FROM @episodic_deleted_at_ddl;
EXECUTE episodic_del_stmt;
DEALLOCATE PREPARE episodic_del_stmt;

SET @episodic_correction_of_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_episodic'
     AND COLUMN_NAME = 'correction_of'
);
SET @episodic_correction_of_ddl := IF(
  @episodic_correction_of_exists = 0,
  'ALTER TABLE t_ai_ltm_episodic ADD COLUMN correction_of BIGINT UNSIGNED NULL COMMENT ''纠错来源ID''',
  'SELECT 1'
);
PREPARE episodic_corr_stmt FROM @episodic_correction_of_ddl;
EXECUTE episodic_corr_stmt;
DEALLOCATE PREPARE episodic_corr_stmt;

SET @episodic_audit_trace_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_episodic'
     AND COLUMN_NAME = 'audit_trace_id'
);
SET @episodic_audit_trace_ddl := IF(
  @episodic_audit_trace_exists = 0,
  'ALTER TABLE t_ai_ltm_episodic ADD COLUMN audit_trace_id VARCHAR(64) NULL COMMENT ''审计追踪ID''',
  'SELECT 1'
);
PREPARE episodic_at_stmt FROM @episodic_audit_trace_ddl;
EXECUTE episodic_at_stmt;
DEALLOCATE PREPARE episodic_at_stmt;

SET @episodic_expires_at_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_episodic'
     AND COLUMN_NAME = 'expires_at'
);
SET @episodic_expires_at_ddl := IF(
  @episodic_expires_at_exists = 0,
  'ALTER TABLE t_ai_ltm_episodic ADD COLUMN expires_at DATETIME(3) NULL COMMENT ''过期时间（NULL=永不过期）''',
  'SELECT 1'
);
PREPARE episodic_exp_stmt FROM @episodic_expires_at_ddl;
EXECUTE episodic_exp_stmt;
DEALLOCATE PREPARE episodic_exp_stmt;

-- 三、t_ai_ltm_archival 补 user_id/customer_id/软删/纠错/审计/过期字段
SET @archival_user_id_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_archival'
     AND COLUMN_NAME = 'user_id'
);
SET @archival_user_id_ddl := IF(
  @archival_user_id_exists = 0,
  'ALTER TABLE t_ai_ltm_archival ADD COLUMN user_id VARCHAR(64) NULL COMMENT ''用户ID（可选）'' AFTER tenant_id',
  'SELECT 1'
);
PREPARE archival_uid_stmt FROM @archival_user_id_ddl;
EXECUTE archival_uid_stmt;
DEALLOCATE PREPARE archival_uid_stmt;

SET @archival_cust_id_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_archival'
     AND COLUMN_NAME = 'customer_id'
);
SET @archival_cust_id_ddl := IF(
  @archival_cust_id_exists = 0,
  'ALTER TABLE t_ai_ltm_archival ADD COLUMN customer_id VARCHAR(64) NULL COMMENT ''客户ID（可选，运营客户端）'' AFTER user_id',
  'SELECT 1'
);
PREPARE archival_cid_stmt FROM @archival_cust_id_ddl;
EXECUTE archival_cid_stmt;
DEALLOCATE PREPARE archival_cid_stmt;

SET @archival_deleted_at_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_archival'
     AND COLUMN_NAME = 'deleted_at'
);
SET @archival_deleted_at_ddl := IF(
  @archival_deleted_at_exists = 0,
  'ALTER TABLE t_ai_ltm_archival ADD COLUMN deleted_at DATETIME(3) NULL COMMENT ''软删时间（NULL=未删）''',
  'SELECT 1'
);
PREPARE archival_del_stmt FROM @archival_deleted_at_ddl;
EXECUTE archival_del_stmt;
DEALLOCATE PREPARE archival_del_stmt;

SET @archival_correction_of_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_archival'
     AND COLUMN_NAME = 'correction_of'
);
SET @archival_correction_of_ddl := IF(
  @archival_correction_of_exists = 0,
  'ALTER TABLE t_ai_ltm_archival ADD COLUMN correction_of BIGINT UNSIGNED NULL COMMENT ''纠错来源ID''',
  'SELECT 1'
);
PREPARE archival_corr_stmt FROM @archival_correction_of_ddl;
EXECUTE archival_corr_stmt;
DEALLOCATE PREPARE archival_corr_stmt;

SET @archival_audit_trace_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_archival'
     AND COLUMN_NAME = 'audit_trace_id'
);
SET @archival_audit_trace_ddl := IF(
  @archival_audit_trace_exists = 0,
  'ALTER TABLE t_ai_ltm_archival ADD COLUMN audit_trace_id VARCHAR(64) NULL COMMENT ''审计追踪ID''',
  'SELECT 1'
);
PREPARE archival_at_stmt FROM @archival_audit_trace_ddl;
EXECUTE archival_at_stmt;
DEALLOCATE PREPARE archival_at_stmt;

SET @archival_expires_at_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_archival'
     AND COLUMN_NAME = 'expires_at'
);
SET @archival_expires_at_ddl := IF(
  @archival_expires_at_exists = 0,
  'ALTER TABLE t_ai_ltm_archival ADD COLUMN expires_at DATETIME(3) NULL COMMENT ''过期时间（NULL=永不过期）''',
  'SELECT 1'
);
PREPARE archival_exp_stmt FROM @archival_expires_at_ddl;
EXECUTE archival_exp_stmt;
DEALLOCATE PREPARE archival_exp_stmt;

-- 四、索引（幂等）
SET @idx_profile_user_exists := (
  SELECT COUNT(1) FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_profile'
     AND INDEX_NAME = 'idx_ltm_profile_user'
);
SET @idx_profile_user_ddl := IF(
  @idx_profile_user_exists = 0,
  'CREATE INDEX idx_ltm_profile_user ON t_ai_ltm_profile(user_id)',
  'SELECT 1'
);
PREPARE idx_profile_user_stmt FROM @idx_profile_user_ddl;
EXECUTE idx_profile_user_stmt;
DEALLOCATE PREPARE idx_profile_user_stmt;

SET @idx_episodic_user_exists := (
  SELECT COUNT(1) FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_episodic'
     AND INDEX_NAME = 'idx_ltm_episodic_user'
);
SET @idx_episodic_user_ddl := IF(
  @idx_episodic_user_exists = 0,
  'CREATE INDEX idx_ltm_episodic_user ON t_ai_ltm_episodic(user_id)',
  'SELECT 1'
);
PREPARE idx_episodic_user_stmt FROM @idx_episodic_user_ddl;
EXECUTE idx_episodic_user_stmt;
DEALLOCATE PREPARE idx_episodic_user_stmt;

SET @idx_archival_user_exists := (
  SELECT COUNT(1) FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_archival'
     AND INDEX_NAME = 'idx_ltm_archival_user'
);
SET @idx_archival_user_ddl := IF(
  @idx_archival_user_exists = 0,
  'CREATE INDEX idx_ltm_archival_user ON t_ai_ltm_archival(user_id)',
  'SELECT 1'
);
PREPARE idx_archival_user_stmt FROM @idx_archival_user_ddl;
EXECUTE idx_archival_user_stmt;
DEALLOCATE PREPARE idx_archival_user_stmt;

-- 复合索引：tenant+user 隔离查询
SET @idx_profile_tenant_user_exists := (
  SELECT COUNT(1) FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_profile'
     AND INDEX_NAME = 'idx_ltm_profile_tenant_user'
);
SET @idx_profile_tenant_user_ddl := IF(
  @idx_profile_tenant_user_exists = 0,
  'CREATE INDEX idx_ltm_profile_tenant_user ON t_ai_ltm_profile(tenant_id, user_id)',
  'SELECT 1'
);
PREPARE idx_ptu_stmt FROM @idx_profile_tenant_user_ddl;
EXECUTE idx_ptu_stmt;
DEALLOCATE PREPARE idx_ptu_stmt;

SET @idx_episodic_tenant_user_exists := (
  SELECT COUNT(1) FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_episodic'
     AND INDEX_NAME = 'idx_ltm_episodic_tenant_user'
);
SET @idx_episodic_tenant_user_ddl := IF(
  @idx_episodic_tenant_user_exists = 0,
  'CREATE INDEX idx_ltm_episodic_tenant_user ON t_ai_ltm_episodic(tenant_id, user_id)',
  'SELECT 1'
);
PREPARE idx_etu_stmt FROM @idx_episodic_tenant_user_ddl;
EXECUTE idx_etu_stmt;
DEALLOCATE PREPARE idx_etu_stmt;

SET @idx_archival_tenant_user_exists := (
  SELECT COUNT(1) FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_archival'
     AND INDEX_NAME = 'idx_ltm_archival_tenant_user'
);
SET @idx_archival_tenant_user_ddl := IF(
  @idx_archival_tenant_user_exists = 0,
  'CREATE INDEX idx_ltm_archival_tenant_user ON t_ai_ltm_archival(tenant_id, user_id)',
  'SELECT 1'
);
PREPARE idx_atu_stmt FROM @idx_archival_tenant_user_ddl;
EXECUTE idx_atu_stmt;
DEALLOCATE PREPARE idx_atu_stmt;
