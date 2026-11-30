-- 025 个人记忆：事实抽取来源、作用域、置信度、抽取时间 + 个人记忆检索索引
-- AI-AGENT-PERSONAL-MEMORY-01（parent: AI-AGENT-MEMORY-SCHEMA-01）
-- 目标：在 024 的 tenant/user 双维基础上，补齐个人记忆所需的来源可追、作用域可分、置信度可评、抽取时间可查
-- 幂等：information_schema 判定 + PREPARE 动态 SQL
-- 业务库侧，裸写表名；注释内不得出现分号

-- 一、t_ai_ltm_profile 补个人记忆四列
SET @pm_scope_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_profile'
     AND COLUMN_NAME = 'scope'
);
SET @pm_scope_ddl := IF(
  @pm_scope_exists = 0,
  'ALTER TABLE t_ai_ltm_profile ADD COLUMN scope VARCHAR(32) NOT NULL DEFAULT ''tenant'' COMMENT ''作用域：personal/tenant/global''',
  'SELECT 1'
);
PREPARE pm_scope_stmt FROM @pm_scope_ddl;
EXECUTE pm_scope_stmt;
DEALLOCATE PREPARE pm_scope_stmt;

SET @pm_confidence_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_profile'
     AND COLUMN_NAME = 'confidence'
);
SET @pm_confidence_ddl := IF(
  @pm_confidence_exists = 0,
  'ALTER TABLE t_ai_ltm_profile ADD COLUMN confidence DECIMAL(3,2) NULL COMMENT ''置信度 0.00-1.00''',
  'SELECT 1'
);
PREPARE pm_conf_stmt FROM @pm_confidence_ddl;
EXECUTE pm_conf_stmt;
DEALLOCATE PREPARE pm_conf_stmt;

SET @pm_source_ref_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_profile'
     AND COLUMN_NAME = 'source_ref'
);
SET @pm_source_ref_ddl := IF(
  @pm_source_ref_exists = 0,
  'ALTER TABLE t_ai_ltm_profile ADD COLUMN source_ref VARCHAR(128) NULL COMMENT ''事实来源引用（会话ID/事件ID）''',
  'SELECT 1'
);
PREPARE pm_src_stmt FROM @pm_source_ref_ddl;
EXECUTE pm_src_stmt;
DEALLOCATE PREPARE pm_src_stmt;

SET @pm_extracted_at_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_profile'
     AND COLUMN_NAME = 'extracted_at'
);
SET @pm_extracted_at_ddl := IF(
  @pm_extracted_at_exists = 0,
  'ALTER TABLE t_ai_ltm_profile ADD COLUMN extracted_at DATETIME(3) NULL COMMENT ''事实抽取时间''',
  'SELECT 1'
);
PREPARE pm_ext_stmt FROM @pm_extracted_at_ddl;
EXECUTE pm_ext_stmt;
DEALLOCATE PREPARE pm_ext_stmt;

-- 二、个人记忆检索索引：按 (tenant, user, scope) 定位个人事实
SET @idx_pm_tenant_user_scope_exists := (
  SELECT COUNT(1) FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_profile'
     AND INDEX_NAME = 'idx_ltm_profile_tenant_user_scope'
);
SET @idx_pm_tenant_user_scope_ddl := IF(
  @idx_pm_tenant_user_scope_exists = 0,
  'CREATE INDEX idx_ltm_profile_tenant_user_scope ON t_ai_ltm_profile(tenant_id, user_id, scope)',
  'SELECT 1'
);
PREPARE idx_pm_scope_stmt FROM @idx_pm_tenant_user_scope_ddl;
EXECUTE idx_pm_scope_stmt;
DEALLOCATE PREPARE idx_pm_scope_stmt;

-- 三、过期清理索引：按 expires_at 找过期事实
SET @idx_pm_expires_exists := (
  SELECT COUNT(1) FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_ltm_profile'
     AND INDEX_NAME = 'idx_ltm_profile_expires'
);
SET @idx_pm_expires_ddl := IF(
  @idx_pm_expires_exists = 0,
  'CREATE INDEX idx_ltm_profile_expires ON t_ai_ltm_profile(expires_at)',
  'SELECT 1'
);
PREPARE idx_pm_exp_stmt FROM @idx_pm_expires_ddl;
EXECUTE idx_pm_exp_stmt;
DEALLOCATE PREPARE idx_pm_exp_stmt;
