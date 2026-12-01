-- 028 会话归档管理：标题/归档/软删/更新时间 + 检索索引
-- AI-SESSION-ARCHIVE-MANAGEMENT-01（parent: WORKBENCH-PROTOTYPE-12-AI-SESSION-TRUTH-01-F1）
-- 目标：补齐会话归档/恢复/删除/重命名的持久化字段，替换前端 fail-closed「未生效」呈现
-- 幂等：information_schema 判定 + PREPARE 动态 SQL
-- 业务库侧，裸写表名；注释内不得出现分号

-- 一、t_ai_session_archive 补管理字段
SET @sa_title_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_session_archive'
     AND COLUMN_NAME = 'title'
);
SET @sa_title_ddl := IF(
  @sa_title_exists = 0,
  'ALTER TABLE t_ai_session_archive ADD COLUMN title VARCHAR(200) NULL COMMENT ''会话标题''',
  'SELECT 1'
);
PREPARE sa_title_stmt FROM @sa_title_ddl;
EXECUTE sa_title_stmt;
DEALLOCATE PREPARE sa_title_stmt;

SET @sa_archived_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_session_archive'
     AND COLUMN_NAME = 'archived'
);
SET @sa_archived_ddl := IF(
  @sa_archived_exists = 0,
  'ALTER TABLE t_ai_session_archive ADD COLUMN archived TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''是否已归档（0/1）''',
  'SELECT 1'
);
PREPARE sa_archived_stmt FROM @sa_archived_ddl;
EXECUTE sa_archived_stmt;
DEALLOCATE PREPARE sa_archived_stmt;

SET @sa_archived_at_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_session_archive'
     AND COLUMN_NAME = 'archived_at'
);
SET @sa_archived_at_ddl := IF(
  @sa_archived_at_exists = 0,
  'ALTER TABLE t_ai_session_archive ADD COLUMN archived_at DATETIME(3) NULL COMMENT ''归档时间''',
  'SELECT 1'
);
PREPARE sa_archived_at_stmt FROM @sa_archived_at_ddl;
EXECUTE sa_archived_at_stmt;
DEALLOCATE PREPARE sa_archived_at_stmt;

SET @sa_deleted_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_session_archive'
     AND COLUMN_NAME = 'deleted'
);
SET @sa_deleted_ddl := IF(
  @sa_deleted_exists = 0,
  'ALTER TABLE t_ai_session_archive ADD COLUMN deleted TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''是否已软删（0/1）''',
  'SELECT 1'
);
PREPARE sa_deleted_stmt FROM @sa_deleted_ddl;
EXECUTE sa_deleted_stmt;
DEALLOCATE PREPARE sa_deleted_stmt;

SET @sa_deleted_at_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_session_archive'
     AND COLUMN_NAME = 'deleted_at'
);
SET @sa_deleted_at_ddl := IF(
  @sa_deleted_at_exists = 0,
  'ALTER TABLE t_ai_session_archive ADD COLUMN deleted_at DATETIME(3) NULL COMMENT ''软删时间''',
  'SELECT 1'
);
PREPARE sa_deleted_at_stmt FROM @sa_deleted_at_ddl;
EXECUTE sa_deleted_at_stmt;
DEALLOCATE PREPARE sa_deleted_at_stmt;

SET @sa_updated_at_exists := (
  SELECT COUNT(1) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_session_archive'
     AND COLUMN_NAME = 'updated_at'
);
SET @sa_updated_at_ddl := IF(
  @sa_updated_at_exists = 0,
  'ALTER TABLE t_ai_session_archive ADD COLUMN updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) COMMENT ''最后更新时间''',
  'SELECT 1'
);
PREPARE sa_updated_at_stmt FROM @sa_updated_at_ddl;
EXECUTE sa_updated_at_stmt;
DEALLOCATE PREPARE sa_updated_at_stmt;

-- 二、管理检索索引：按 (tenant, session) 定位，含删除位
SET @idx_sa_tenant_session_exists := (
  SELECT COUNT(1) FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_session_archive'
     AND INDEX_NAME = 'idx_archive_tenant_session'
);
SET @idx_sa_tenant_session_ddl := IF(
  @idx_sa_tenant_session_exists = 0,
  'CREATE INDEX idx_archive_tenant_session ON t_ai_session_archive(tenant_id, session_id, deleted)',
  'SELECT 1'
);
PREPARE idx_sa_tenant_session_stmt FROM @idx_sa_tenant_session_ddl;
EXECUTE idx_sa_tenant_session_stmt;
DEALLOCATE PREPARE idx_sa_tenant_session_stmt;

-- 三、归档态检索索引：按 (tenant, archived, deleted) 列表筛选
SET @idx_sa_archived_exists := (
  SELECT COUNT(1) FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 't_ai_session_archive'
     AND INDEX_NAME = 'idx_archive_tenant_archived'
);
SET @idx_sa_archived_ddl := IF(
  @idx_sa_archived_exists = 0,
  'CREATE INDEX idx_archive_tenant_archived ON t_ai_session_archive(tenant_id, archived, deleted)',
  'SELECT 1'
);
PREPARE idx_sa_archived_stmt FROM @idx_sa_archived_ddl;
EXECUTE idx_sa_archived_stmt;
DEALLOCATE PREPARE idx_sa_archived_stmt;
