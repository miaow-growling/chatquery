use chatquery::crypto;
use chatquery::db::connection::{ConnectionConfig, DbType};
use chatquery::db::container::ContainerKind;
use chatquery::db::importexport::{
    export_template as export_template_yaml, export_yaml, import_yaml, ImportResult,
};
use chatquery::db::mysql::{
    quote_ident, ColumnInfo, ExplainVisual, ForeignKeyInfo, QueryResult, Schema, TableMeta,
    TableStructure,
};
use chatquery::db::redis::{KeyMeta, RedisValueView};
use chatquery::llm::control::TurnControl;
use chatquery::model::BackendMsg;
use chatquery::model::{
    ChatMessage, ConversationRef, ConversationSummary, NewChatMessage, SqlReference,
    StoredChatMessage,
};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::time::timeout;

use crate::state::AppState;

/// 单条 ad-hoc 查询的服务端兜底超时（秒）。当 UI 没传 `timeout_secs`
/// 时用这个值。UI 在设置页可改，传过来的值覆盖这里。慢查询 / 卡死的
/// 网络不会让前端 IPC 永久挂起，超时以 Err 返回。
const DEFAULT_QUERY_TIMEOUT_SECS: u64 = 300;

// ---------------------------------------------------------------------------
// Frontend-facing DTOs (the Rust backend types are not all Serialize, so we
// translate at the boundary — keeps the wire contract stable and explicit).
// ---------------------------------------------------------------------------

/// Connection summary sent to the UI. Deliberately excludes `password` — the
/// secret stays in Rust and is never round-tripped to the frontend. Grouping
/// is now expressed as `group_id` (a first-class container, ADR-016); the UI
/// resolves the environment by walking containers.
#[derive(Serialize)]
pub struct ConnSummary {
    pub id: String,
    pub name: String,
    pub db_type: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub database: String,
    #[serde(default)]
    pub group_id: Option<String>,
}

/// Mutable connection input from the UI form.
#[derive(Deserialize)]
pub struct ConnInput {
    pub id: String,
    pub name: String,
    pub db_type: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub password: String,
    pub database: String,
    /// Group this connection belongs to (first-class container id). `None`
    /// means ungrouped.
    #[serde(default)]
    pub group_id: Option<String>,
    // --- SSL / TLS (#4) ---------------------------------------------------
    #[serde(default)]
    pub ssl_mode: String,
    #[serde(default)]
    pub ssl_ca: String,
    #[serde(default)]
    pub client_cert: String,
    #[serde(default)]
    pub client_key: String,
    // --- SSH tunnel / bastion (#5) ----------------------------------------
    #[serde(default)]
    pub ssh_host: String,
    #[serde(default)]
    pub ssh_port: u16,
    #[serde(default)]
    pub ssh_user: String,
    #[serde(default)]
    pub ssh_auth_kind: String,
    #[serde(default)]
    pub ssh_password: String,
    #[serde(default)]
    pub ssh_private_key: String,
}

/// A logged or saved query returned to the UI. `name` is None for auto-logged
/// history entries and Some for user-named snippets.
///
/// 历史按版本组返回：`versions` 是同一查询 tab 更早的迭代版本（时间倒序，
/// 组头本身不含在内），命名片段 / 无组旧数据为空。
#[derive(Serialize)]
pub struct QueryItem {
    pub id: String,
    pub name: Option<String>,
    pub sql: String,
    pub conn_id: Option<String>,
    pub db: Option<String>,
    pub created: i64,
    pub group_id: Option<String>,
    pub versions: Vec<QueryItem>,
}

/// 发一条「手动执行」审计事件（写操作全量留痕）。best-effort：审计失败不
/// 影响执行结果。仅 MySQL；写判定复用 mysql::is_read_query 的反向语义
/// （INSERT/UPDATE/DELETE/REPLACE/DDL/SET 等都算写）。
fn audit_manual(
    state: &State<'_, AppState>,
    conn_id: &str,
    db: Option<&str>,
    sql: &str,
    result: Option<&str>,
) {
    let conn_name = state
        .store
        .lock()
        .unwrap()
        .list()
        .iter()
        .find(|c| c.id == conn_id)
        .map(|c| c.name.clone())
        .unwrap_or_else(|| conn_id.to_string());
    let _ = state
        .store
        .lock()
        .unwrap()
        .add_audit(conn_id, &conn_name, db, sql, "manual", result);
}

fn to_cfg(i: ConnInput) -> ConnectionConfig {
    ConnectionConfig {
        id: i.id,
        name: i.name,
        db_type: if i.db_type == "redis" {
            DbType::Redis
        } else {
            DbType::Mysql
        },
        host: i.host,
        port: i.port,
        user: i.user,
        password: i.password,
        database: i.database,
        group_id: i.group_id,
        ssl_mode: i.ssl_mode,
        ssl_ca: i.ssl_ca,
        client_cert: i.client_cert,
        client_key: i.client_key,
        ssh_host: i.ssh_host,
        ssh_port: i.ssh_port,
        ssh_user: i.ssh_user,
        ssh_auth_kind: i.ssh_auth_kind,
        ssh_password: i.ssh_password,
        ssh_private_key: i.ssh_private_key,
    }
}

/// Map a stored connection to its wire summary.
fn to_summary(c: &ConnectionConfig) -> ConnSummary {
    ConnSummary {
        id: c.id.clone(),
        name: c.name.clone(),
        db_type: match c.db_type {
            DbType::Mysql => "mysql",
            DbType::Redis => "redis",
        }
        .to_string(),
        host: c.host.clone(),
        port: c.port,
        user: c.user.clone(),
        database: c.database.clone(),
        group_id: c.group_id.clone(),
    }
}

/// Tagged union so the frontend can pattern-match the result shape.
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum QueryOutput {
    Table {
        columns: Vec<String>,
        rows: Vec<Vec<String>>,
        truncated: bool,
        /// Total rows when known (browse path). None for arbitrary SQL so the
        /// UI knows not to render a pager.
        #[serde(default)]
        total: Option<usize>,
        /// Current 0-based page and page size (browse path).
        #[serde(default)]
        page: usize,
        #[serde(default)]
        page_size: usize,
        /// Primary-key column names (browse path only). Empty when there's no
        /// stable row identity, in which case the UI must disable editing.
        #[serde(default)]
        primary_keys: Vec<String>,
        /// Rows affected by a write statement (UPDATE/INSERT/DELETE/...).
        /// Some for writes so the UI can show "N rows affected" feedback.
        #[serde(default)]
        affected: Option<u64>,
        /// AUTO_INCREMENT id of the last INSERT, when the write produced one.
        #[serde(default)]
        last_insert_id: Option<u64>,
    },
    Redis {
        command: String,
        lines: Vec<String>,
        note: String,
        truncated: bool,
        /// Structured value view (ADR-025 Phase A1). Populated by browse_redis_key.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<RedisValueView>,
        /// Seconds until expiry (ADR-025 Phase A1).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ttl: Option<i64>,
        /// Approximate memory usage in bytes (ADR-025 Phase A1).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        size: Option<u64>,
    },
}

#[derive(Serialize)]
pub struct StatusInfo {
    pub llm_enabled: bool,
    pub mask_enabled: bool,
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

// --- Tree model (environments → groups → connections) ----------------------

#[derive(Serialize)]
pub struct GroupNode {
    pub id: String,
    pub name: String,
    pub order: i64,
    pub connections: Vec<ConnSummary>,
}

#[derive(Serialize)]
pub struct EnvNode {
    pub id: String,
    pub name: String,
    pub order: i64,
    /// Database type this environment is bound to (ADR-022). Empty/missing on
    /// disk is serialized as "mysql" for forward-compatible rendering.
    pub db_type: String,
    pub groups: Vec<GroupNode>,
}

#[derive(Serialize)]
pub struct TreeModel {
    pub environments: Vec<EnvNode>,
}

/// Full left-tree model: environments (ordered) → groups (ordered) →
/// connections under each group. Empty containers are included naturally.
/// Connections with no `group_id` are collected under a synthetic "未分组"
/// environment appended last. `list_connections` is superseded by this.
#[tauri::command]
pub fn list_tree(state: State<AppState>) -> TreeModel {
    let store = state.store.lock().unwrap();
    let containers = store.list_containers();
    let conns = store.list();
    let mut environments: Vec<EnvNode> = Vec::new();

    for env in containers.iter().filter(|c| c.kind == ContainerKind::Env) {
        let mut groups: Vec<GroupNode> = Vec::new();
        for g in containers.iter().filter(|c| {
            c.kind == ContainerKind::Group && c.parent.as_deref() == Some(&env.id)
        }) {
            let group_conns: Vec<ConnSummary> = conns
                .iter()
                .filter(|c| c.group_id.as_deref() == Some(&g.id))
                .map(to_summary)
                .collect();
            groups.push(GroupNode {
                id: g.id.clone(),
                name: g.name.clone(),
                order: g.ord,
                connections: group_conns,
            });
        }
        let effective_type = match env.db_type {
            Some(DbType::Redis) => "redis".to_string(),
            _ => {
                let has_mysql = groups.iter().any(|g| g.connections.iter().any(|c| c.db_type == "mysql"));
                let has_redis = groups.iter().any(|g| g.connections.iter().any(|c| c.db_type == "redis"));
                if has_redis && !has_mysql {
                    "redis".to_string()
                } else {
                    "mysql".to_string()
                }
            }
        };
        environments.push(EnvNode {
            id: env.id.clone(),
            name: env.name.clone(),
            order: env.ord,
            db_type: effective_type,
            groups,
        });
    }

    // Ungrouped connections → synthetic "未分组" environment.
    let ungrouped: Vec<ConnSummary> = conns
        .iter()
        .filter(|c| c.group_id.is_none())
        .map(to_summary)
        .collect();
    if !ungrouped.is_empty() {
        environments.push(EnvNode {
            id: "__ungrouped".to_string(),
            name: "未分组".to_string(),
            order: i64::MAX,
            db_type: "mysql".to_string(),
            groups: vec![GroupNode {
                id: "__ungrouped".to_string(),
                name: String::new(),
                order: 0,
                connections: ungrouped,
            }],
        });
    }

    TreeModel { environments }
}

#[tauri::command]
pub fn add_connection(state: State<AppState>, cfg: ConnInput) -> Result<(), String> {
    let new_cfg = to_cfg(cfg);
    let mut store = state.store.lock().unwrap();

    // 检查重复连接：同分组同类型下，名称重复或物理端点完全相同
    let dup = store.list().iter().find(|c| {
        c.db_type == new_cfg.db_type
            && c.group_id == new_cfg.group_id
            && (c.name.trim() == new_cfg.name.trim()
                || (!new_cfg.host.trim().is_empty()
                    && c.host.trim() == new_cfg.host.trim()
                    && c.port == new_cfg.port
                    && c.user.trim() == new_cfg.user.trim()
                    && c.database.trim() == new_cfg.database.trim()))
    });

    if let Some(existing) = dup {
        let reason = if existing.name.trim() == new_cfg.name.trim() {
            "连接名称已存在"
        } else {
            "目标主机、端口与数据库端点完全一致"
        };
        return Err(format!(
            "当前分组下已存在连接「{}」（{}），请勿重复添加",
            existing.name, reason
        ));
    }

    store.add(new_cfg).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn update_connection(state: State<AppState>, cfg: ConnInput) -> Result<(), String> {
    let mut merged = to_cfg(cfg);
    // Empty sensitive fields on edit mean "keep the existing ones" (we never
    // send the real password/SSL keys back to the UI, so the form can't
    // repopulate them — saving blank must not wipe stored config).
    if let Some(existing) = state
        .store
        .lock()
        .unwrap()
        .list()
        .iter()
        .find(|c| c.id == merged.id)
    {
        if merged.password.is_empty() {
            merged.password = existing.password.clone();
        }
        if merged.ssl_ca.is_empty() {
            merged.ssl_ca = existing.ssl_ca.clone();
        }
        if merged.client_cert.is_empty() {
            merged.client_cert = existing.client_cert.clone();
        }
        if merged.client_key.is_empty() {
            merged.client_key = existing.client_key.clone();
        }
        if merged.ssh_password.is_empty() {
            merged.ssh_password = existing.ssh_password.clone();
        }
        if merged.ssh_private_key.is_empty() {
            merged.ssh_private_key = existing.ssh_private_key.clone();
        }
    }
    state
        .store
        .lock()
        .unwrap()
        .update(merged)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_connection(state: State<AppState>, id: String) -> Result<(), String> {
    state
        .store
        .lock()
        .unwrap()
        .remove(&id)
        .map_err(|e| e.to_string())
}

// --- Container (environment / group) CRUD (ADR-016) -------------------------

#[tauri::command]
pub fn create_environment(
    state: State<AppState>,
    name: String,
    db_type: Option<String>,
) -> Result<String, String> {
    // ADR-022: environments are bound to a single db_type so they can be
    // placed under the correct root even when empty. Unknown/missing ⇒ MySQL.
    let db_type = match db_type.as_deref() {
        Some("redis") => Some(DbType::Redis),
        _ => Some(DbType::Mysql),
    };
    state
        .store
        .lock()
        .unwrap()
        .create_env(&name, db_type)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn create_group(
    state: State<AppState>,
    env_id: String,
    name: String,
) -> Result<String, String> {
    state
        .store
        .lock()
        .unwrap()
        .create_group(&env_id, &name)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn rename_container(
    state: State<AppState>,
    id: String,
    name: String,
) -> Result<(), String> {
    state
        .store
        .lock()
        .unwrap()
        .rename_container(&id, &name)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_container(state: State<AppState>, id: String) -> Result<(), String> {
    state
        .store
        .lock()
        .unwrap()
        .delete_container(&id)
        .map_err(|e| e.to_string())
}

// --- Query history / saved snippets ----------------------------------------

#[tauri::command]
pub fn log_query(
    state: State<AppState>,
    conn_id: Option<String>,
    db: Option<String>,
    sql: String,
    group_id: Option<String>,
    limit: Option<usize>,
) -> Result<(), String> {
    let store = state.store.lock().unwrap();
    store
        .log_query(
            conn_id.as_deref(),
            db.as_deref(),
            &sql,
            group_id.as_deref(),
        )
        .map_err(|e| e.to_string())?;
    if let Some(lim) = limit {
        let _ = store.prune_queries_history(lim);
    }
    Ok(())
}

fn item_from_row(r: chatquery::store::QueryRow, group_id: Option<String>) -> QueryItem {
    QueryItem {
        id: r.id,
        name: r.name,
        sql: r.sql,
        conn_id: r.conn_id,
        db: r.db,
        created: r.created,
        group_id,
        versions: Vec::new(),
    }
}

#[tauri::command]
pub fn list_queries(
    state: State<AppState>,
    limit: Option<usize>,
) -> Result<Vec<QueryItem>, String> {
    state
        .store
        .lock()
        .unwrap()
        .list_query_groups(limit.unwrap_or(200))
        .map(|groups| {
            groups
                .into_iter()
                .map(|g| {
                    let group_id = g.group_id;
                    let mut item = item_from_row(g.head, group_id.clone());
                    item.versions = g
                        .versions
                        .into_iter()
                        .map(|v| item_from_row(v, group_id.clone()))
                        .collect();
                    item
                })
                .collect()
        })
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn prune_queries(
    state: State<AppState>,
    limit: usize,
) -> Result<usize, String> {
    state
        .store
        .lock()
        .unwrap()
        .prune_queries_history(limit)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_query(
    state: State<AppState>,
    id: Option<String>,
    name: String,
    sql: String,
    conn_id: Option<String>,
    db: Option<String>,
) -> Result<String, String> {
    state
        .store
        .lock()
        .unwrap()
        .save_query(id.as_deref(), &name, &sql, conn_id.as_deref(), db.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_query(
    state: State<AppState>,
    id: String,
    group_id: Option<String>,
) -> Result<(), String> {
    state
        .store
        .lock()
        .unwrap()
        .delete_query(&id, group_id.as_deref())
        .map_err(|e| e.to_string())
}

// --- Knowledge base (ADR-AI-6) ---------------------------------------------

#[derive(Serialize)]
pub struct KbBindingDto {
    pub conn_id: String,
    pub database: Option<String>,
}

#[derive(Serialize)]
pub struct KbDocDto {
    pub id: String,
    pub name: String,
    pub content: String,
    pub created: i64,
    pub updated: i64,
    pub bindings: Vec<KbBindingDto>,
}

#[derive(Deserialize)]
pub struct KbBindingInput {
    pub conn_id: String,
    #[serde(default)]
    pub database: Option<String>,
}

#[tauri::command]
pub fn add_kb_doc(
    state: State<AppState>,
    name: String,
    content: String,
) -> Result<String, String> {
    state
        .store
        .lock()
        .unwrap()
        .add_kb_doc(&name, &content)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn update_kb_doc(
    state: State<AppState>,
    id: String,
    name: String,
    content: String,
) -> Result<(), String> {
    state
        .store
        .lock()
        .unwrap()
        .update_kb_doc(&id, &name, &content)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_kb_docs(state: State<AppState>) -> Result<Vec<KbDocDto>, String> {
    let store = state.store.lock().unwrap();
    let docs = store.list_kb_docs().map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(docs.len());
    for d in docs {
        let bindings = store.get_kb_bindings(&d.id).map_err(|e| e.to_string())?;
        out.push(KbDocDto {
            id: d.id,
            name: d.name,
            content: d.content,
            created: d.created,
            updated: d.updated,
            bindings: bindings
                .into_iter()
                .map(|b| KbBindingDto {
                    conn_id: b.conn_id,
                    database: b.database,
                })
                .collect(),
        });
    }
    Ok(out)
}

#[tauri::command]
pub fn delete_kb_doc(state: State<AppState>, id: String) -> Result<(), String> {
    state
        .store
        .lock()
        .unwrap()
        .delete_kb_doc(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_kb_bindings(
    state: State<AppState>,
    kb_id: String,
    bindings: Vec<KbBindingInput>,
) -> Result<(), String> {
    let bs: Vec<(String, Option<String>)> = bindings
        .into_iter()
        .map(|b| (b.conn_id, b.database))
        .collect();
    state
        .store
        .lock()
        .unwrap()
        .set_kb_bindings(&kb_id, &bs)
        .map_err(|e| e.to_string())
}

// --- Data Assistants (数据助手) -----------------------------------------------

#[derive(Deserialize)]
pub struct AssistantDbBindingInput {
    pub conn_id: String,
    #[serde(default)]
    pub database: Option<String>,
}

#[derive(Deserialize)]
pub struct DataAssistantInput {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub avatar: Option<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default)]
    pub bound_databases: Vec<AssistantDbBindingInput>,
    #[serde(default)]
    pub bound_knowledge_base_ids: Vec<String>,
}

#[tauri::command]
pub fn list_data_assistants(
    state: State<AppState>,
) -> Result<Vec<chatquery::model::DataAssistant>, String> {
    state
        .store
        .lock()
        .unwrap()
        .list_data_assistants()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_data_assistant(
    state: State<AppState>,
    id: String,
) -> Result<Option<chatquery::model::DataAssistant>, String> {
    state
        .store
        .lock()
        .unwrap()
        .get_data_assistant(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_data_assistant(
    state: State<AppState>,
    input: DataAssistantInput,
) -> Result<chatquery::model::DataAssistant, String> {
    if input.name.trim().is_empty() {
        return Err("助手名称不能为空".to_string());
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let id = if input.id.trim().is_empty() {
        chatquery::db::container::gen_id("ast")
    } else {
        input.id
    };
    let bound_databases = input
        .bound_databases
        .into_iter()
        .map(|b| chatquery::model::AssistantDbBinding {
            conn_id: b.conn_id,
            database: b.database.filter(|s| !s.trim().is_empty()),
        })
        .collect();
    let assistant = chatquery::model::DataAssistant {
        id,
        name: input.name.trim().to_string(),
        avatar: input.avatar,
        description: input.description.trim().to_string(),
        system_prompt: input.system_prompt,
        bound_databases,
        bound_knowledge_base_ids: input.bound_knowledge_base_ids,
        created: now,
        updated: now,
    };
    state
        .store
        .lock()
        .unwrap()
        .save_data_assistant(&assistant)
        .map_err(|e| e.to_string())?;
    Ok(assistant)
}

#[tauri::command]
pub fn delete_data_assistant(state: State<AppState>, id: String) -> Result<(), String> {
    state
        .store
        .lock()
        .unwrap()
        .delete_data_assistant(&id)
        .map_err(|e| e.to_string())
}

// --- Conversations (docs/chat-conversation-design.md) ------------------------
// 会话是一等实体：有 id/标题/绑定连接/时间戳，消息落 SQLite。前端只负责
// 展示与加载；TUI/未来客户端复用同一套命令。

#[tauri::command]
pub fn list_conversations(
    state: State<AppState>,
) -> Result<Vec<ConversationSummary>, String> {
    state
        .store
        .lock()
        .unwrap()
        .list_conversations()
        .map_err(|e| e.to_string())
}

/// Create a conversation bound to `(conn_id, db)`（数据库主工作区分组键，
/// None = 未绑定）and return its id.
#[tauri::command]
pub fn create_conversation(
    state: State<AppState>,
    conn_id: Option<String>,
    db: Option<String>,
    title: Option<String>,
) -> Result<String, String> {
    state
        .store
        .lock()
        .unwrap()
        .create_conversation(conn_id.as_deref(), db.as_deref(), title.as_deref())
        .map_err(|e| e.to_string())
}

/// 会话绑定跟随更新（数据库主工作区）：用户在会话里切换连接/库后，把
/// 会话迁移到新的 (conn_id, db) 分组。
#[tauri::command]
pub fn update_conversation_db(
    state: State<AppState>,
    id: String,
    conn_id: Option<String>,
    db: Option<String>,
) -> Result<bool, String> {
    state
        .store
        .lock()
        .unwrap()
        .update_conversation_binding(id.as_str(), conn_id.as_deref(), db.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn rename_conversation(
    state: State<AppState>,
    id: String,
    title: String,
) -> Result<(), String> {
    state
        .store
        .lock()
        .unwrap()
        .rename_conversation(&id, &title)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_conversation(state: State<AppState>, id: String) -> Result<(), String> {
    state
        .store
        .lock()
        .unwrap()
        .delete_conversation(&id)
        .map_err(|e| e.to_string())
}

#[derive(Serialize)]
pub struct ConversationDetail {
    pub info: ConversationSummary,
    pub messages: Vec<StoredChatMessage>,
}

/// One conversation's info + messages (ascending seq). `offset`/`limit` default
/// to 0 / 100 so a bare call returns the tail that fits the chat panel.
#[tauri::command]
pub fn get_conversation(
    state: State<AppState>,
    id: String,
    offset: Option<u32>,
    limit: Option<u32>,
) -> Result<ConversationDetail, String> {
    let store = state.store.lock().unwrap();
    let (info, messages) = store
        .get_conversation(&id, offset.unwrap_or(0) as i64, limit.unwrap_or(100) as i64)
        .map_err(|e| e.to_string())?;
    Ok(ConversationDetail { info, messages })
}

/// Append messages to a conversation. `id`/`seq` are backend-generated; the
/// role whitelist + content length cap are enforced in the store layer.
#[tauri::command]
pub fn append_chat_messages(
    state: State<AppState>,
    conv_id: String,
    messages: Vec<NewChatMessage>,
) -> Result<(), String> {
    state
        .store
        .lock()
        .unwrap()
        .append_chat_messages(&conv_id, &messages)
        .map_err(|e| e.to_string())
}

// --- EXPLAIN (execution plan) ------------------------------------------------
#[tauri::command]
pub async fn explain_query(
    state: State<'_, AppState>,
    conn_id: String,
    query: String,
    db: String,
) -> Result<QueryOutput, String> {
    let cfg = {
        let store = state.store.lock().unwrap();
        store
            .list()
            .iter()
            .find(|c| c.id == conn_id)
            .cloned()
    }
    .ok_or_else(|| "连接未找到".to_string())?;

    match cfg.db_type {
        DbType::Mysql => {
            let sql = format!("EXPLAIN {}", query);
            let target_db: Option<&str> = if db.is_empty() { None } else { Some(db.as_str()) };
            let r: QueryResult = chatquery::db::mysql::query(&cfg, &sql, target_db, false)
                .await
                .map_err(|e| e.to_string())?;
            Ok(QueryOutput::Table {
                columns: r.columns,
                rows: r.rows,
                truncated: r.truncated,
                total: None,
                page: 0,
                page_size: 0,
                primary_keys: vec![],
                affected: None,
                last_insert_id: None,
            })
        }
        DbType::Redis => Ok(QueryOutput::Redis {
            command: "EXPLAIN".to_string(),
            lines: vec![],
            note: "EXPLAIN 仅支持 SQL 连接（MySQL）".to_string(),
            truncated: false,
            value: None,
            ttl: None,
            size: None,
        }),
    }
}

#[tauri::command]
pub async fn test_connection(cfg: ConnInput) -> Result<bool, String> {
    let c = to_cfg(cfg);
    let res = match c.db_type {
        DbType::Mysql => chatquery::db::mysql::test(&c).await,
        DbType::Redis => chatquery::db::redis::test(&c).await,
    };
    match res {
        Ok(()) => Ok(true),
        Err(e) => Err(e.to_string()),
    }
}

/// Static (no DB access) pre-execution check: scan `query` for UPDATE/DELETE
/// statements lacking a top-level WHERE/LIMIT. The UI calls this before
/// `execute_query` so it can pop a confirm dialog; the backend re-checks on
/// execute as the last line of defense.
#[tauri::command]
pub fn guard_write_sql(query: String) -> Vec<chatquery::sql_guard::WriteRisk> {
    chatquery::sql_guard::analyze_write_sql(&query)
}

#[tauri::command]
pub async fn execute_query(
    state: State<'_, AppState>,
    conn_id: String,
    query: String,
    db: String,
    page: u32,
    page_size: u32,
    // Set by the UI after the user confirmed unguarded UPDATE/DELETE in the
    // confirm dialog. Backend rejects whole-table writes without it.
    allow_risky: Option<bool>,
    // Per-call override of the query timeout (seconds). UI reads this from
    // the user's settings preference (settings → 通用) and passes it on
    // every invoke, so the value can be hot-tweaked. `None` falls back to
    // `DEFAULT_QUERY_TIMEOUT_SECS`. 2026-08-17.
    timeout_secs: Option<u64>,
) -> Result<QueryOutput, String> {
    let cfg = {
        let store = state.store.lock().unwrap();
        store
            .list()
            .iter()
            .find(|c| c.id == conn_id)
            .cloned()
    }
    .ok_or_else(|| "连接未找到".to_string())?;

    let secs = timeout_secs.unwrap_or(DEFAULT_QUERY_TIMEOUT_SECS);
    let res = timeout(std::time::Duration::from_secs(secs), async {
        match cfg.db_type {
            DbType::Mysql => {
                let target_db: Option<&str> =
                    if db.is_empty() { None } else { Some(db.as_str()) };
                let r: QueryResult = chatquery::db::mysql::query_paged(
                    &cfg,
                    &query,
                    target_db,
                    page as usize,
                    page_size as usize,
                    allow_risky.unwrap_or(false),
                )
                .await
                .map_err(|e| e.to_string())?;
                Ok::<QueryOutput, String>(QueryOutput::Table {
                    columns: r.columns,
                    rows: r.rows,
                    truncated: r.truncated,
                    total: r.total,
                    page: page as usize,
                    page_size: page_size as usize,
                    primary_keys: vec![],
                    affected: r.affected,
                    last_insert_id: r.last_insert_id,
                })
            }
            DbType::Redis => {
                let r = chatquery::db::redis::query(&cfg, &query)
                    .await
                    .map_err(|e| e.to_string())?;
                Ok::<QueryOutput, String>(QueryOutput::Redis {
                    command: r.command,
                    lines: r.lines,
                    note: r.note,
                    truncated: r.truncated,
                    value: r.value,
                    ttl: r.ttl,
                    size: r.size,
                })
            }
        }
    })
    .await;

    match res {
        Ok(inner) => {
            // 写操作全量留痕：手动执行（编辑器 / 聊天按钮）也进审计日志。
            // AI 的写库已经由护栏链路记录（write-approved 等），不走这里，
            // 不会重复计数。
            if cfg.db_type == DbType::Mysql && !chatquery::db::mysql::is_read_query(&query) {
                let target_db = if db.is_empty() { None } else { Some(db.as_str()) };
                let result_desc = match &inner {
                    Ok(QueryOutput::Table { affected, last_insert_id, .. }) => {
                        let mut desc = format!("影响 {} 行", affected.unwrap_or(0));
                        if let Some(lid) = last_insert_id {
                            if *lid > 0 {
                                desc.push_str(&format!(", 自增ID {}", lid));
                            }
                        }
                        desc
                    }
                    Err(e) => format!("执行失败: {}", e),
                    _ => "执行完成".to_string(),
                };
                audit_manual(&state, &conn_id, target_db, &query, Some(&result_desc));
            }
            inner
        }
        Err(_) => {
            if cfg.db_type == DbType::Mysql && !chatquery::db::mysql::is_read_query(&query) {
                let target_db = if db.is_empty() { None } else { Some(db.as_str()) };
                audit_manual(&state, &conn_id, target_db, &query, Some("查询超时"));
            }
            Err(format!("查询超时（服务端限制 {} 秒）", secs))
        }
    }
}

#[tauri::command]
pub async fn get_schema(
    state: State<'_, AppState>,
    conn_id: String,
    db: Option<String>,
) -> Result<Schema, String> {
    load_schema_cached(&state, &conn_id, db.as_deref()).await
}

/// Load a connection's schema for a specific database, served from the bounded
/// per-(connection, database) cache. `db = None` resolves to the connection's
/// default database. Powers editor autocomplete and AI completion.
async fn load_schema_cached(
    state: &State<'_, AppState>,
    conn_id: &str,
    db: Option<&str>,
) -> Result<Schema, String> {
    let key = format!("{}::{}", conn_id, db.unwrap_or("DEFAULT"));
    if let Some(s) = state.schema_cache.lock().unwrap().get(&key) {
        return Ok(s.clone());
    }
    let cfg = resolve_cfg(state, conn_id).ok_or_else(|| "连接未找到".to_string())?;
    let schema = match cfg.db_type {
        DbType::Mysql => chatquery::db::mysql::schema(&cfg, db)
            .await
            .map_err(|e| e.to_string())?,
        DbType::Redis => Schema { tables: vec![] },
    };
    state
        .schema_cache
        .lock()
        .unwrap()
        .insert(key, schema.clone());
    Ok(schema)
}

/// Fetch a vendor's remote model catalog (`GET {base}/models`). The draft
/// api_key wins; when empty (the settings form hides the saved key), the
/// stored profile's key for `vendor_id` is used, so the combobox works
/// without re-typing the key.
#[tauri::command]
pub async fn list_remote_models(
    base_url: String,
    api_key: String,
    api_format: String,
    vendor_id: Option<String>,
) -> Result<Vec<String>, String> {
    let mut key = api_key.trim().to_string();
    if key.is_empty() {
        if let Some(vid) = vendor_id.as_deref() {
            if let Some(p) = chatquery::config::load_vendor_profiles()
                .into_iter()
                .find(|p| p.id == vid)
            {
                key = p.api_key;
            }
        }
    }
    if key.is_empty() {
        return Err("未配置 API 密钥，无法拉取模型列表".into());
    }
    if base_url.trim().is_empty() {
        return Err("接口地址为空".into());
    }
    chatquery::llm::client::list_models(&base_url, &key, api_format == "anthropic")
        .await
        .map_err(|e| e.to_string())
}

/// Resolve a stored connection config by id (cloned out of the lock so we
/// don't hold the MutexGuard across an await — std Mutex + async is a footgun).
fn resolve_cfg(state: &State<AppState>, conn_id: &str) -> Option<ConnectionConfig> {
    state
        .store
        .lock()
        .unwrap()
        .list()
        .iter()
        .find(|c| c.id == conn_id)
        .cloned()
}

// --- Schema tree navigation (lazy, bounded per ADR-006) ---------------------

#[tauri::command]
pub async fn list_databases(
    state: State<'_, AppState>,
    conn_id: String,
) -> Result<Vec<String>, String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    chatquery::db::mysql::list_databases(&cfg)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn list_redis_dbs(
    state: State<'_, AppState>,
    conn_id: String,
) -> Result<Vec<chatquery::db::redis::RedisDbInfo>, String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    chatquery::db::redis::list_dbs(&cfg)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn list_tables(
    state: State<'_, AppState>,
    conn_id: String,
    database: String,
) -> Result<Vec<TableMeta>, String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    chatquery::db::mysql::list_tables(&cfg, &database)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn search_tables(
    state: State<'_, AppState>,
    conn_id: String,
    database: String,
    like: Option<String>,
    limit: usize,
) -> Result<Vec<TableMeta>, String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    chatquery::db::mysql::search_tables(&cfg, &database, like.as_deref(), limit)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn search_catalog(
    state: State<'_, AppState>,
    conn_id: String,
    query: String,
    limit: usize,
) -> Result<Vec<chatquery::db::mysql::CatalogSearchResult>, String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    chatquery::db::mysql::search_catalog(&cfg, &query, limit)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn list_redis_keys(
    state: State<'_, AppState>,
    conn_id: String,
    db: u8,
    pattern: String,
    limit: usize,
) -> Result<Vec<String>, String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    chatquery::db::redis::list_keys(&cfg, db, &pattern, limit)
        .await
        .map_err(|e| e.to_string())
}

/// List Redis keys with metadata (type, TTL, memory usage) via pipeline
/// (ADR-025 Phase A2). One round-trip per page instead of N×3.
#[tauri::command]
pub async fn list_redis_keys_meta(
    state: State<'_, AppState>,
    conn_id: String,
    db: u8,
    pattern: String,
    limit: usize,
) -> Result<Vec<KeyMeta>, String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    chatquery::db::redis::list_keys_meta(&cfg, db, &pattern, limit)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn list_columns(
    state: State<'_, AppState>,
    conn_id: String,
    database: String,
    table: String,
) -> Result<Vec<ColumnInfo>, String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    chatquery::db::mysql::list_columns(&cfg, &database, &table)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn browse_table(
    state: State<'_, AppState>,
    conn_id: String,
    database: String,
    table: String,
    page: usize,
    page_size: usize,
) -> Result<QueryOutput, String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    let r = chatquery::db::mysql::browse(&cfg, &database, &table, page, page_size)
        .await
        .map_err(|e| e.to_string())?;
    Ok(QueryOutput::Table {
        columns: r.columns,
        rows: r.rows,
        truncated: r.truncated,
        total: r.total,
        page,
        page_size,
        primary_keys: r.primary_keys,
        affected: None,
        last_insert_id: None,
    })
}

/// Write back edited cells of a single table row (ADR-018). `pk` is the row's
/// original primary-key values (the snapshot used to locate it); `set` is the
/// new column values. The backend folds these into one parameterized `UPDATE`
/// inside a transaction via `mysql::apply_edit`. No primary keys => the caller
/// must not send this (the UI disables editing in that case).
#[derive(Deserialize)]
pub struct PkPair {
    pub col: String,
    pub val: String,
}

#[derive(Deserialize)]
pub struct SetPair {
    pub col: String,
    pub val: String,
}

#[tauri::command]
pub async fn apply_edit(
    state: State<'_, AppState>,
    conn_id: String,
    database: String,
    table: String,
    pk: Vec<PkPair>,
    set: Vec<SetPair>,
) -> Result<(), String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    let pk: Vec<(String, String)> = pk.into_iter().map(|p| (p.col, p.val)).collect();
    let set: Vec<(String, String)> = set.into_iter().map(|s| (s.col, s.val)).collect();
    if set.is_empty() {
        return Ok(());
    }
    chatquery::db::mysql::apply_edit(&cfg, &database, &table, pk.clone(), set.clone())
        .await
        .map_err(|e| e.to_string())?;
    let audit_sql = format!(
        "UPDATE {}.{} SET {} WHERE {}",
        quote_ident(&database),
        quote_ident(&table),
        set.iter().map(|(c, v)| format!("{}={}", quote_ident(c), v)).collect::<Vec<_>>().join(", "),
        pk.iter().map(|(c, v)| format!("{}={}", quote_ident(c), v)).collect::<Vec<_>>().join(" AND ")
    );
    audit_manual(&state, &conn_id, Some(&database), &audit_sql, Some("影响 1 行"));
    Ok(())
}

/// Insert a new row (ADR-019). `values` is the list of column/value pairs the
/// user explicitly typed; columns not included fall back to DB defaults. Reuses
/// the `SetPair` DTO from apply_edit since the shape is identical.
#[tauri::command]
pub async fn insert_row(
    state: State<'_, AppState>,
    conn_id: String,
    database: String,
    table: String,
    values: Vec<SetPair>,
) -> Result<(), String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    let values: Vec<(String, String)> = values.into_iter().map(|s| (s.col, s.val)).collect();
    if values.is_empty() {
        return Ok(());
    }
    chatquery::db::mysql::insert_row(&cfg, &database, &table, values.clone())
        .await
        .map_err(|e| e.to_string())?;
    let audit_sql = format!(
        "INSERT INTO {}.{} ({}) VALUES ({})",
        quote_ident(&database),
        quote_ident(&table),
        values.iter().map(|(c, _)| quote_ident(c)).collect::<Vec<_>>().join(", "),
        values.iter().map(|(_, v)| v.clone()).collect::<Vec<_>>().join(", ")
    );
    audit_manual(&state, &conn_id, Some(&database), &audit_sql, Some("插入 1 行"));
    Ok(())
}

/// Delete a single row by its primary-key snapshot (ADR-019). Reuses `PkPair`.
#[tauri::command]
pub async fn delete_row(
    state: State<'_, AppState>,
    conn_id: String,
    database: String,
    table: String,
    pk: Vec<PkPair>,
) -> Result<(), String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    let pk: Vec<(String, String)> = pk.into_iter().map(|p| (p.col, p.val)).collect();
    chatquery::db::mysql::delete_row(&cfg, &database, &table, pk.clone())
        .await
        .map_err(|e| e.to_string())?;
    let audit_sql = format!(
        "DELETE FROM {}.{} WHERE {}",
        quote_ident(&database),
        quote_ident(&table),
        pk.iter().map(|(c, v)| format!("{}={}", quote_ident(c), v)).collect::<Vec<_>>().join(" AND ")
    );
    audit_manual(&state, &conn_id, Some(&database), &audit_sql, Some("删除 1 行"));
    Ok(())
}

/// Fetch the full structure of a table: column details (with full type and
/// extra), index list, and the CREATE TABLE DDL. Powers the "表结构" view
/// (ADR-020). MySQL only — Redis has no schema to describe.
#[tauri::command]
pub async fn describe_table(
    state: State<'_, AppState>,
    conn_id: String,
    database: String,
    table: String,
) -> Result<TableStructure, String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    chatquery::db::mysql::describe_table(&cfg, &database, &table)
        .await
        .map_err(|e| e.to_string())
}

/// Exact row count for one table, fired only by the explicit "精确统计" click
/// in the structure view's 数据体量 tab. Full scan on big InnoDB tables, so it
/// shares the per-call query timeout (settings → 通用, default 300s) instead
/// of hanging the IPC forever.
#[tauri::command]
pub async fn table_row_count(
    state: State<'_, AppState>,
    conn_id: String,
    database: String,
    table: String,
    timeout_secs: Option<u64>,
) -> Result<u64, String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    if cfg.db_type != DbType::Mysql {
        return Err("仅 MySQL 连接支持精确行数统计".to_string());
    }
    let secs = timeout_secs.unwrap_or(DEFAULT_QUERY_TIMEOUT_SECS).max(1);
    match timeout(
        std::time::Duration::from_secs(secs),
        chatquery::db::mysql::count_rows(&cfg, &database, &table),
    )
    .await
    {
        Ok(Ok(n)) => Ok(n),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err(format!("统计超时（>{secs}s）")),
    }
}

/// List all foreign-key relationships in a database (ADR-021). Powers the ER /
/// table-relationship view. MySQL only — Redis has no schema to describe.
#[tauri::command]
pub async fn list_relationships(
    state: State<'_, AppState>,
    conn_id: String,
    database: String,
) -> Result<Vec<ForeignKeyInfo>, String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    chatquery::db::mysql::list_relationships(&cfg, &database)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn browse_redis_key(
    state: State<'_, AppState>,
    conn_id: String,
    db: u8,
    key: String,
) -> Result<QueryOutput, String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    let r = chatquery::db::redis::browse_key(&cfg, db, &key)
        .await
        .map_err(|e| e.to_string())?;
    Ok(QueryOutput::Redis {
        command: r.command,
        lines: r.lines,
        note: r.note,
        truncated: r.truncated,
        value: r.value,
        ttl: r.ttl,
        size: r.size,
    })
}

#[tauri::command]
pub async fn delete_redis_key(
    state: State<'_, AppState>,
    conn_id: String,
    db: u8,
    key: String,
) -> Result<u64, String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    chatquery::db::redis::delete_key(&cfg, db, &key)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn php_unserialize(data: String) -> Result<String, String> {
    use std::process::Command;
    let script = std::env::current_dir()
        .map_err(|e| e.to_string())?
        .join("php_unserialize.py");
    let mut child = Command::new("python3")
        .arg(&script)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("启动 Python 失败: {}", e))?;
    if let Some(mut stdin) = child.stdin.take() {
        use std::io::Write;
        let _ = stdin.write_all(data.as_bytes());
    }
    let output = child
        .wait_with_output()
        .map_err(|e| format!("Python 进程错误: {}", e))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("PHP 解析失败: {}", stderr.trim()));
    }
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    Ok(stdout.trim().to_string())
}

#[tauri::command]
pub fn get_status(state: State<AppState>) -> StatusInfo {
    StatusInfo {
        llm_enabled: state.llm.lock().unwrap().enabled(),
        mask_enabled: chatquery::mask::masking_enabled(),
    }
}

/// Non-secret view of the current LLM config for the settings UI. The api_key
/// is deliberately NOT returned — the form shows an empty field and only sends
/// a new key when the user types one (empty input = keep the stored key).
#[derive(Serialize)]
pub struct LlmConfigDto {
    pub vendor: String,
    pub base_url: String,
    pub model: String,
    pub provider: String,
    pub enabled: bool,
}

#[tauri::command]
pub fn get_llm_config(state: State<AppState>) -> LlmConfigDto {
    let llm = state.llm.lock().unwrap();
    LlmConfigDto {
        vendor: llm.vendor.clone(),
        base_url: llm.base_url.clone(),
        model: llm.model.clone(),
        provider: llm.provider.as_str().to_string(),
        enabled: llm.enabled(),
    }
}

/// A selectable vendor preset surfaced in the settings dropdown.
#[derive(Serialize)]
pub struct VendorPresetDto {
    pub id: String,
    pub label: String,
    pub provider: String,
    pub base_url: String,
    pub category: String,
    pub note: String,
}

#[tauri::command]
pub fn get_vendor_presets() -> Vec<VendorPresetDto> {
    chatquery::config::VENDOR_PRESETS
        .iter()
        .map(|p| VendorPresetDto {
            id: p.id.to_string(),
            label: p.label.to_string(),
            provider: p.provider.as_str().to_string(),
            base_url: p.base_url.to_string(),
            category: p.category.to_string(),
            note: p.note.to_string(),
        })
        .collect()
}

/// Mutable LLM config input from the settings UI.
#[derive(Deserialize)]
pub struct LlmConfigInput {
    pub vendor: String,
    pub base_url: String,
    pub model: String,
    /// Empty = keep the currently stored key (don't overwrite with blank).
    #[serde(default)]
    pub api_key: String,
}

#[tauri::command]
pub fn save_llm_config(
    state: State<AppState>,
    input: LlmConfigInput,
) -> Result<(), String> {
    let provider = chatquery::config::provider_for_vendor(&input.vendor);
    let existing = state.llm.lock().unwrap().api_key.clone();
    let api_key = if input.api_key.is_empty() {
        existing
    } else {
        input.api_key
    };
    let cfg = chatquery::config::LlmConfig {
        provider,
        vendor: input.vendor,
        base_url: input.base_url,
        api_key,
        model: input.model,
    };
    cfg.save()?;
    *state.llm.lock().unwrap() = cfg;
    Ok(())
}

// =============================================================================
// Vendor profiles — user-managed list of LLM providers, each with its own
// base_url / api_key / api_format / model list. Replacing the older
// ModelAlias scheme which had a single shared LlmConfig api_key. The
// composer dropdown now lists "vendor → model" pairs from these profiles.
// =============================================================================

#[derive(Serialize, Deserialize)]
pub struct ModelEntryDto {
    pub name: String,
}

#[derive(Serialize)]
pub struct VendorProfileDto {
    pub id: String,
    pub name: String,
    pub base_url: String,
    /// Always empty in DTOs (we never round-trip the secret over the bridge).
    #[serde(default)]
    pub api_key_hint: String,
    pub api_format: String,
    pub enabled: bool,
    pub models: Vec<ModelEntryDto>,
}

#[derive(Deserialize)]
pub struct VendorProfileInput {
    /// Empty for new profiles, set for updates.
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub base_url: String,
    /// Empty on update = keep the previously stored key. Frontend should
    /// pre-load the existing key when editing and send the same value back.
    #[serde(default)]
    pub api_key: String,
    #[serde(default = "default_format")]
    pub api_format: String,
    #[serde(default)]
    pub models: Vec<ModelEntryDto>,
}

fn default_format() -> String {
    "openai".to_string()
}

fn dto_from_profile(p: &chatquery::config::VendorProfile) -> VendorProfileDto {
    let hint = if p.api_key.is_empty() {
        String::new()
    } else {
        let len = p.api_key.chars().count();
        if len <= 4 {
            "•".repeat(len)
        } else {
            let head: String = p.api_key.chars().take(2).collect();
            let tail: String = p
                .api_key
                .chars()
                .rev()
                .take(2)
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            format!("{}{}{}", head, "•".repeat(len - 4), tail)
        }
    };
    VendorProfileDto {
        id: p.id.clone(),
        name: p.name.clone(),
        base_url: p.base_url.clone(),
        api_key_hint: hint,
        api_format: p.api_format.clone(),
        enabled: p.enabled,
        models: p.models.iter().map(|m| ModelEntryDto { name: m.name.clone() }).collect(),
    }
}

#[tauri::command]
pub fn list_vendor_profiles(state: State<AppState>) -> Vec<VendorProfileDto> {
    // First-run migration: if profiles.json is empty but the legacy
    // LlmConfig has a vendor, copy it into a single default profile.
    let legacy = state.llm.lock().unwrap().clone();
    chatquery::config::migrate_legacy_llm_config(&legacy);

    // Reconcile: after migration, LlmConfig.vendor may still hold the
    // OLD preset id (e.g. "tokenhub"), while the migrated profile has a
    // freshly-generated id (e.g. "v1a2b3..."). If we leave them out of
    // sync, the frontend's `llmCfg.vendor === current.id` check in
    // auto-save will never fire and saved keys never reach the runtime
    // LlmConfig — every chat request still uses the old key and gets
    // 401. Fix it here by matching on base_url (the most stable link
    // between legacy LlmConfig and the migrated profile) and rewriting
    // LlmConfig.vendor + api_key in place. Persist to disk so the fix
    // survives restart.
    //
    // We also re-sync api_key when the id already matches. Reason: at
    // startup `LlmConfig::load` may have produced an empty api_key
    // (e.g. llm.json's api_key_enc was empty from a prior broken save),
    // even though vendor_profiles.json holds the real key. Without
    // re-syncing, in-memory state.llm.api_key stays empty and every
    // chat 401s — the user-visible "已配" status in the settings UI
    // looks fine because it reads the encrypted field, not the
    // decrypted value.
    {
        let profiles = chatquery::config::load_vendor_profiles();
        let mut current = state.llm.lock().unwrap();
        let id_match = profiles.iter().any(|p| p.id == current.vendor);
        let matched = if !id_match && !current.vendor.is_empty() {
            profiles
                .iter()
                .find(|p| p.base_url == current.base_url)
                .and_then(|p| {
                    if current.model.is_empty()
                        || p.models.iter().any(|m| m.name == current.model)
                    {
                        Some(p)
                    } else {
                        None
                    }
                })
        } else {
            profiles.iter().find(|p| p.id == current.vendor)
        };
        if let Some(p) = matched {
            let vendor_was_remapped = !id_match;
            if vendor_was_remapped {
                eprintln!(
                    "reconcile: remapping LlmConfig.vendor '{}' -> '{}' (matched on base_url)",
                    current.vendor, p.id
                );
                current.vendor = p.id.clone();
            }
            // Always re-sync api_key — the on-disk vendor profile is the
            // source of truth (the user types into the settings form, the
            // key lands in vendor_profiles.json; LlmConfig.api_key is
            // only refreshed by apply_vendor_profile or this reconcile).
            if current.api_key != p.api_key {
                eprintln!(
                    "reconcile: re-syncing LlmConfig.api_key (was {} chars, now {} chars)",
                    current.api_key.len(),
                    p.api_key.len()
                );
                current.api_key = p.api_key.clone();
            }
            let _ = current.save();
        }
    }

    chatquery::config::load_vendor_profiles()
        .iter()
        .map(dto_from_profile)
        .collect()
}

#[tauri::command]
pub fn save_vendor_profile(input: VendorProfileInput) -> Result<VendorProfileDto, String> {
    if input.name.trim().is_empty() {
        return Err("名称不能为空".into());
    }
    let mut profiles = chatquery::config::load_vendor_profiles();
    let models: Vec<chatquery::config::ModelEntry> = input
        .models
        .iter()
        .map(|m| chatquery::config::ModelEntry { name: m.name.clone() })
        .collect();
    if input.id.is_empty() {
        // Insert — refuse to clobber a profile with the same name to keep
        // the user's mental model stable. They can edit by saving with the
        // same id.
        if profiles.iter().any(|p| p.name == input.name) {
            return Err(format!("已存在同名供应商「{}」", input.name));
        }
        let enabled = !input.api_key.is_empty();
        let p = chatquery::config::VendorProfile {
            id: chatquery::config::new_vendor_profile_id(),
            name: input.name,
            base_url: input.base_url,
            api_key: input.api_key,
            api_format: input.api_format,
            enabled,
            models,
        };
        profiles.push(p.clone());
        chatquery::config::save_vendor_profiles(&profiles)?;
        Ok(dto_from_profile(&p))
    } else {
        let pos = profiles
            .iter()
            .position(|p| p.id == input.id)
            .ok_or_else(|| format!("未找到 id={} 的供应商", input.id))?;
        let existing = profiles[pos].clone();
        // Empty api_key in update payload = "keep the stored key" (UX parity
        // with the LlmConfigInput form where users type to replace and
        // leave blank to keep).
        let key_changed = !input.api_key.is_empty();
        let api_key = if key_changed {
            input.api_key
        } else {
            existing.api_key
        };
        let p = chatquery::config::VendorProfile {
            id: input.id,
            name: input.name,
            base_url: input.base_url,
            api_key,
            api_format: input.api_format,
            enabled: !profiles[pos].api_key.is_empty() || key_changed,
            models,
        };
        profiles[pos] = p.clone();
        chatquery::config::save_vendor_profiles(&profiles)?;
        Ok(dto_from_profile(&p))
    }
}

#[tauri::command]
pub fn delete_vendor_profile(id: String) -> Result<(), String> {
    let mut profiles = chatquery::config::load_vendor_profiles();
    let before = profiles.len();
    profiles.retain(|p| p.id != id);
    if profiles.len() == before {
        return Err(format!("未找到 id={} 的供应商", id));
    }
    chatquery::config::save_vendor_profiles(&profiles)
}

/// Apply a vendor profile + chosen model to the active LlmConfig. The
/// profile's api_key is copied into LlmConfig (overwriting any prior key).
/// The provider enum is derived from `api_format` — no need to look up
/// VENDOR_PRESETS.
#[tauri::command]
pub fn apply_vendor_profile(
    state: State<AppState>,
    id: String,
    model: String,
) -> Result<(), String> {
    let profiles = chatquery::config::load_vendor_profiles();
    let p = profiles
        .iter()
        .find(|p| p.id == id)
        .ok_or_else(|| format!("未找到 id={} 的供应商", id))?;
    if model.trim().is_empty() {
        return Err("model 不能为空".into());
    }
    if !p.models.iter().any(|m| m.name == model) {
        return Err(format!("该供应商没有名为「{}」的 model", model));
    }
    let mut current = state.llm.lock().unwrap();
    current.vendor = p.id.clone();
    current.base_url = p.base_url.clone();
    current.api_key = p.api_key.clone();
    current.model = model;
    current.provider = if p.api_format == "anthropic" {
        chatquery::config::LlmProvider::Anthropic
    } else {
        chatquery::config::LlmProvider::OpenAi
    };
    current.save()?;
    Ok(())
}

/// Monotonic turn counter. Combined with the process-start instant this gives
/// ids that are unique for the lifetime of the app without a uuid dependency.
static TURN_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_turn_id() -> String {
    let n = TURN_SEQ.fetch_add(1, Ordering::Relaxed);
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("t{}-{}", ms, n)
}

/// 当前 Unix 毫秒（任务实体时间戳用）。
fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 并行任务上限（super-agent WorkerSlots 桌面版）。同一会话内仍然一次
/// 一个任务（`AppState.conv_turns`），跨会话并行，全局最多这么多——
/// 既是 API 限速保护，也保证任务面板不会被刷屏。
const MAX_PARALLEL_TURNS: usize = 3;

/// Chat 事件统一信封（super-agent P2）：每个 chat-* 事件都带 turn_id 与
/// conv_id，前端据此路由——当前打开的会话流式渲染，后台会话只更新任务
/// 状态，不再出现「切走会话后 token 串流进新视图」的老问题。
#[derive(Serialize, Clone)]
pub struct TurnEventPayload<T> {
    pub turn_id: String,
    pub conv_id: Option<String>,
    pub data: T,
}

/// `chat-done` 的终态载荷：任务结束原因由事件桥统一判定后随事件下发，
/// 前端不再需要自行猜测。
#[derive(Serialize, Clone)]
pub struct TurnEndPayload {
    pub turn_id: String,
    pub conv_id: Option<String>,
    pub status: String,
    pub error: Option<String>,
}

/// `agent_tasks` 行的前端 DTO（任务面板）。
#[derive(Serialize, Clone)]
pub struct AgentTaskDto {
    pub id: String,
    pub conv_id: Option<String>,
    pub title: String,
    pub user_query: String,
    pub status: String,
    pub result: String,
    pub error: Option<String>,
    pub created: i64,
    pub updated: i64,
    pub finished: Option<i64>,
}

impl From<&chatquery::store::AgentTask> for AgentTaskDto {
    fn from(t: &chatquery::store::AgentTask) -> Self {
        AgentTaskDto {
            id: t.id.clone(),
            conv_id: t.conv_id.clone(),
            title: t.title.clone(),
            user_query: t.user_query.clone(),
            status: t.status.clone(),
            result: t.result.clone(),
            error: t.error.clone(),
            created: t.created,
            updated: t.updated,
            finished: t.finished,
        }
    }
}

/// 从本轮 history 取最后一条用户消息：全文（任务重跑回填用）+ 120 字预览
/// （任务列表标题）。
fn last_user_text(messages: &[ChatMessage]) -> (String, String) {
    use chatquery::model::ChatRole;
    let full = messages
        .iter()
        .rev()
        .find(|m| m.role == ChatRole::User)
        .map(|m| m.content.trim().to_string())
        .unwrap_or_default();
    let title = if full.chars().count() > 120 {
        let s: String = full.chars().take(120).collect();
        format!("{}...", s)
    } else {
        full.clone()
    };
    (full, title)
}

/// 更新任务状态并广播 task-update（读取最新行保证事件与库一致）。
fn set_task_status(app: &AppHandle, task_id: &str, status: &str) {
    let updated = {
        let state = app.state::<AppState>();
        let store = state.store.lock().unwrap();
        store
            .storage()
            .update_agent_task_status(task_id, status)
            .unwrap_or(false)
    };
    if updated {
        emit_task_update(app, task_id);
    }
}

/// 任务终态收口并广播。
fn finish_task(app: &AppHandle, task_id: &str, status: &str, result: &str, error: Option<&str>) {
    let updated = {
        let state = app.state::<AppState>();
        let store = state.store.lock().unwrap();
        store
            .storage()
            .finish_agent_task(task_id, status, result, error)
            .unwrap_or(false)
    };
    if updated {
        emit_task_update(app, task_id);
    }
}

fn emit_task_update(app: &AppHandle, task_id: &str) {
    let task = {
        let state = app.state::<AppState>();
        let store = state.store.lock().unwrap();
        store.storage().get_agent_task(task_id).ok().flatten()
    };
    if let Some(t) = task {
        let _ = app.emit("task-update", AgentTaskDto::from(&t));
    }
}

/// Run one LLM turn. The model streams tokens (and emits tool notices) which
/// we forward to the frontend as Tauri events — mirroring the old TUI's
/// `BackendMsg` channel, but over the webview's event bus. Results sent to the
/// model are still masked on the cloud path (see `llm::tools::exec_builtin`).
///
/// Returns the turn id. The UI needs it to cancel the turn (`cancel_turn`) or
/// to answer a write confirmation (`resolve_confirm`) — both of which target a
/// run that is still in flight, so the id must be handed back synchronously,
/// before any streaming begins.
///
/// `refs` carries SQL the user attached from the query editor for this turn
/// (ADR: Chat 引用 SQL). It is optional and defaults to empty, so older callers
/// — and the TUI — keep working unchanged.
///
/// `conv_id` is the conversation this turn belongs to (P0 persistence context;
/// the UI uses it to append messages via `append_chat_messages`).
/// `conv_refs` carries cross-conversation references (@-mentions, P1); the
/// injection itself is wired in `llm/session.rs` (#226).
#[tauri::command]
pub async fn chat_turn(
    app: AppHandle,
    state: State<'_, AppState>,
    conn_id: String,
    db: Option<String>,
    messages: Vec<ChatMessage>,
    refs: Option<Vec<SqlReference>>,
    conv_id: Option<String>,
    conv_refs: Option<Vec<ConversationRef>>,
    assistant_id: Option<String>,
) -> Result<String, String> {
    // 并行任务模型（super-agent P2）：同会话一次一个任务、跨会话并行、
    // 全局上限 MAX_PARALLEL_TURNS。会话互斥记录在 AppState.conv_turns，
    // 由本 turn 的事件桥在通道排空后释放；全局槽位是信号量 permit，
    // 随 runner 任务存活。turn_id 在此提前生成，使互斥表能直接引用它。
    let turn_id = next_turn_id();
    let conv_key = conv_id.clone().unwrap_or_default();
    {
        let mut conv_turns = state.conv_turns.lock().unwrap();
        if let Some(running) = conv_turns.get(&conv_key) {
            return Err(format!(
                "该会话已有任务进行中（{}），请等它结束、点「停止」，或切换到其他会话继续提问。",
                running
            ));
        }
        conv_turns.insert(conv_key.clone(), turn_id.clone());
    }
    let turn_permit = match state.turn_slots.clone().try_acquire_owned() {
        Ok(p) => p,
        Err(_) => {
            state.conv_turns.lock().unwrap().remove(&conv_key);
            return Err(format!(
                "并行任务已达上限（{}），请等某个任务完成或手动取消后再试。",
                MAX_PARALLEL_TURNS
            ));
        }
    };

    // 助手解析与数据库继承降级：
    // 1. 若指定了数据助手，加载其设定与知识库
    // 2. 数据库选择策略：若助手绑定了数据库，优先使用助手绑定的连接与具体数据库；若未绑定，回退到当前会话连接与库
    // 3. 若最终连接依然为空，拦截并提示用户指定数据库
    let (effective_conn_id, effective_db, assistant_ctx) = {
        let store = state.store.lock().unwrap();
        if let Some(aid) = assistant_id.as_deref().filter(|s| !s.trim().is_empty()) {
            if let Ok(Some(ast)) = store.get_data_assistant(aid) {
                let bound_kb_docs = store
                    .get_kb_docs_by_ids(&ast.bound_knowledge_base_ids)
                    .unwrap_or_default()
                    .into_iter()
                    .map(|d| (d.name, d.content))
                    .collect::<Vec<_>>();

                let (resolved_conn, resolved_db) = if !ast.bound_databases.is_empty() {
                    let first = &ast.bound_databases[0];
                    let specific_db = first.database.clone().or_else(|| db.clone());
                    (first.conn_id.clone(), specific_db)
                } else {
                    (conn_id.clone(), db.clone())
                };

                let ctx = chatquery::llm::session::AssistantContext {
                    id: ast.id,
                    name: ast.name,
                    system_prompt: ast.system_prompt,
                    bound_databases: ast.bound_databases,
                    bound_kb_docs,
                };
                (resolved_conn, resolved_db, Some(ctx))
            } else {
                (conn_id.clone(), db.clone(), None)
            }
        } else {
            (conn_id.clone(), db.clone(), None)
        }
    };

    if effective_conn_id.trim().is_empty() {
        state.conv_turns.lock().unwrap().remove(&conv_key);
        drop(turn_permit);
        return Err("当前数据助手未关联数据库，且当前会话尚未选择数据库。请在会话中选择数据库或在助手设置中关联数据库。".to_string());
    }

    let refs = refs.unwrap_or_default();
    // P1 跨会话引用（@-mention）：从 store 读取目标会话的尾部消息，渲染成
    // 背景上下文块后随本轮注入（docs/chat-conversation-design.md §6.2）。
    // 渲染发生在取锁作用域内、await 之前，锁在作用域结束即释放。
    let conv_ctx: Option<String> = {
        let store = state.store.lock().unwrap();
        let conv_refs = conv_refs.unwrap_or_default();
        if conv_refs.is_empty() {
            None
        } else {
            chatquery::llm::session::render_conv_refs(&conv_refs, |r: &ConversationRef| {
                // message 级引用定位单条：放宽窗口以覆盖更早的消息。
                let window = if r.scope == "message" { 400 } else { 60 };
                store
                    .get_recent_conv(&r.conv_id, window)
                    .ok()
                    .flatten()
                    .map(|(title, msgs)| {
                        let pairs = msgs
                            .into_iter()
                            .map(|m| (m.role, m.content))
                            .collect::<Vec<_>>();
                        (title, pairs)
                    })
            })
        }
    };
    // P0 会话持久化上下文：前端用它调 append_chat_messages；此处无需使用。
    // clone 一份给 runner，任务实体与事件信封还要用 conv_id。
    let _conv_id = conv_id.clone();
    let conns: Vec<ConnectionConfig> = state.store.lock().unwrap().list().to_vec();
    let llm = state.llm.lock().unwrap().clone();
    let mcp = state.mcp.clone();

    // Build the knowledge-base loader closure (ADR-AI-6): it reads docs bound
    // to the active connection/db from the store. The `Arc` keeps it 'static
    // so it can cross into the spawned LLM future; a TUI turn passes a no-op.
    let store = Arc::clone(&state.store);
    let kb_loader: chatquery::llm::KbLoader = Arc::new(move |conn_id: &str, db: Option<&str>| {
        let store = store.lock().unwrap();
        match store.get_injected_kb_docs(conn_id, db) {
            Ok(docs) => docs.into_iter().map(|d| (d.name, d.content)).collect(),
            Err(_) => Vec::new(),
        }
    });

    let store_mem = Arc::clone(&state.store);
    let mem_loader: chatquery::llm::MemoryLoader = Arc::new(move |conn_id: &str, db: Option<&str>| {
        let store = store_mem.lock().unwrap();
        match store.get_injected_memories(conn_id, db, 10) {
            Ok(mems) => mems.into_iter().map(|m| m.content).collect(),
            Err(_) => Vec::new(),
        }
    });

    let store_save = Arc::clone(&state.store);
    let mem_saver: chatquery::llm::MemorySaver = Arc::new(
        move |conn_id: &str, db: Option<&str>, content: &str, source: &str, user_raw: &str| {
            let store = store_save.lock().unwrap();
            let _ = store.add_memory(conn_id, db, content, source, user_raw);
        },
    );

    // Audit sink (ADR-AI-1 决策3): persist write-guardrail decisions to the
    // store. Mirrors `kb_loader` — the `Arc` keeps it 'static for the future.
    // A TUI turn passes a no-op sink.
    let store_audit = Arc::clone(&state.store);
    let audit: chatquery::llm::AuditSink = Arc::new(move |e: &chatquery::llm::AuditEvent| {
        let _ = store_audit.lock().unwrap().add_audit(
            &e.conn_id,
            &e.conn_name,
            e.db.as_deref(),
            &e.sql,
            e.decision,
            e.result.as_deref(),
        );
    });

    // Structured per-turn trace (ADR-AI-7): append to app_log_dir / agent-trace.jsonl.
    // JSON Lines format for zero external dependencies and easy grep / jq diagnosis.
    // Failures are swallowed: tracing must never interrupt the user turn.
    let trace_dir = app.path().app_log_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    let trace_file_lock = std::sync::Arc::new(std::sync::Mutex::new(()));
    let trace_sink: chatquery::llm::TraceSink = Arc::new(move |t: &chatquery::llm::TurnTrace| {
        let _guard = trace_file_lock.lock().ok();
        let _ = std::fs::create_dir_all(&trace_dir);
        if let Ok(line) = serde_json::to_string(t) {
            let path = trace_dir.join("agent-trace.jsonl");
            if let Ok(mut f) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
            {
                use std::io::Write;
                let _ = writeln!(f, "{}", line);
            }
        }
    });

    let ctl = TurnControl::new(turn_id.clone());
    state
        .turns
        .lock()
        .unwrap()
        .insert(turn_id.clone(), ctl.clone());

    // 任务实体落库（super-agent Ticket 化）：每个 turn 都是可查询、可恢复
    // 的持久任务，任务面板据此只把「需要人的」状态摆到用户面前。
    let (user_full, user_title) = last_user_text(&messages);
    let task = chatquery::store::AgentTask {
        id: turn_id.clone(),
        conv_id: conv_id.clone(),
        title: user_title,
        user_query: user_full,
        status: "working".to_string(),
        result: String::new(),
        error: None,
        created: now_ms() / 1000,
        updated: now_ms() / 1000,
        finished: None,
    };
    {
        let store = state.store.lock().unwrap();
        let _ = store.storage().add_agent_task(&task);
    }
    let _ = app.emit("task-update", AgentTaskDto::from(&task));

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<BackendMsg>();

    // Drive the LLM turn. Terminal errors and completion both travel through
    // `tx` (not a direct emit) so they stay ordered behind the tokens already
    // queued in the channel — otherwise `chat-done` can overtake the tail of
    // the stream and the UI commits a truncated message.
    let runner_ctl = ctl.clone();
    tauri::async_runtime::spawn(async move {
        // 持有全局并行槽位直到 turn 结束（runner 结束即释放）。
        let _turn_slot = turn_permit;
        let r = chatquery::llm::session::run_turn(
            &llm,
            conns,
            mcp,
            &messages,
            &refs,
            conv_ctx,
            _conv_id.clone(),
            &effective_conn_id,
            effective_db.as_deref(),
            &tx,
            runner_ctl.clone(),
            kb_loader,
            mem_loader,
            mem_saver,
            audit,
            assistant_ctx,
            trace_sink,
        )
        .await;
        if let Err(e) = r {
            let _ = tx.send(BackendMsg::Error(e.to_string()));
        }
        let _ = tx.send(BackendMsg::ChatDone);
        // Release any confirmation still waiting on a UI that never answered.
        runner_ctl.cancel();
    });

    // Bridge backend messages -> frontend events. 每个事件都包上
    // turn_id/conv_id 信封供前端路由；同时维护任务实体的状态转换：
    // ChatConfirm → awaiting_confirm，ChatDone → done/failed/cancelled 终态。
    let bridge_turn_id = turn_id.clone();
    let bridge_conv_id = conv_id.clone();
    let bridge_conv_key = conv_key;
    let bridge_ctl = ctl.clone();
    tauri::async_runtime::spawn(async move {
        let mut tokens = String::new();
        let mut last_error: Option<String> = None;
        // 事件信封构造：闭包无法对参数类型泛化，用嵌套 fn。
        fn envelope<T>(turn_id: &str, conv_id: &Option<String>, data: T) -> TurnEventPayload<T> {
            TurnEventPayload {
                turn_id: turn_id.to_string(),
                conv_id: conv_id.clone(),
                data,
            }
        }
        while let Some(msg) = rx.recv().await {
            match msg {
                BackendMsg::ChatToken(s) => {
                    tokens.push_str(&s);
                    let _ = app.emit(
                        "chat-token",
                        envelope(&bridge_turn_id, &bridge_conv_id, s),
                    );
                }
                BackendMsg::ChatTool(s) => {
                    let _ = app.emit("chat-tool", envelope(&bridge_turn_id, &bridge_conv_id, s));
                }
                BackendMsg::ChatPlan(steps) => {
                    let _ = app.emit(
                        "chat-plan",
                        envelope(&bridge_turn_id, &bridge_conv_id, steps),
                    );
                }
                BackendMsg::ChatConfirm(req) => {
                    set_task_status(&app, &bridge_turn_id, "awaiting_confirm");
                    let _ = app.emit(
                        "chat-confirm",
                        envelope(&bridge_turn_id, &bridge_conv_id, req),
                    );
                }
                BackendMsg::ChatUsage(u) => {
                    let _ = app.emit("chat-usage", envelope(&bridge_turn_id, &bridge_conv_id, u));
                }
                BackendMsg::ChatDone => {
                    // 终态判定集中在事件桥：见到 Error → failed；用户/超时
                    // 取消（ctl 标记）→ cancelled；否则 done。
                    let status = if last_error.is_some() {
                        "failed"
                    } else if bridge_ctl.is_cancelled() {
                        "cancelled"
                    } else {
                        "done"
                    };
                    finish_task(
                        &app,
                        &bridge_turn_id,
                        status,
                        &tokens,
                        last_error.as_deref(),
                    );
                    let _ = app.emit(
                        "chat-done",
                        TurnEndPayload {
                            turn_id: bridge_turn_id.clone(),
                            conv_id: bridge_conv_id.clone(),
                            status: status.to_string(),
                            error: last_error.clone(),
                        },
                    );
                }
                BackendMsg::Error(s) => {
                    last_error = Some(s.clone());
                    let _ = app.emit("chat-error", envelope(&bridge_turn_id, &bridge_conv_id, s));
                }
                _ => {}
            }
        }
        // Channel closed => the turn is over. Drop its control handle so the
        // registry doesn't grow across a long session, and free the
        // conversation slot —按值匹配，避免误删接棒的新任务。
        let state = app.state::<AppState>();
        state.turns.lock().unwrap().remove(&bridge_turn_id);
        let mut conv_turns = state.conv_turns.lock().unwrap();
        if conv_turns
            .get(&bridge_conv_key)
            .map(|t| t == &bridge_turn_id)
            .unwrap_or(false)
        {
            conv_turns.remove(&bridge_conv_key);
        }
    });

    Ok(turn_id)
}

/// Read the write-guardrail audit trail (ADR-AI-1 决策3). Returns
/// (conn_name, db, sql, decision, result, ts) rows, newest first.
#[tauri::command]
pub async fn list_audit_logs(
    state: State<'_, AppState>,
    limit: Option<i64>,
) -> Result<Vec<(String, Option<String>, String, String, Option<String>, i64)>, String> {
    let store = state.store.lock().unwrap();
    store
        .list_audits(limit.unwrap_or(100))
        .map_err(|e| e.to_string())
}

/// Stop an in-flight LLM turn (ADR-AI-4). Best-effort and idempotent: an
/// unknown or already-finished id is a no-op, not an error.
#[tauri::command]
pub fn cancel_turn(state: State<AppState>, turn_id: String) {
    let ctl = state.turns.lock().unwrap().get(&turn_id).cloned();
    if let Some(c) = ctl {
        c.cancel();
    }
}

/// Answer a pending write confirmation raised by the guardrail. `approved`
/// true runs the statement, false feeds a refusal back to the model.
#[tauri::command]
pub fn resolve_confirm(
    app: AppHandle,
    state: State<AppState>,
    turn_id: String,
    id: String,
    approved: bool,
) {
    let ctl = state.turns.lock().unwrap().get(&turn_id).cloned();
    if let Some(c) = ctl {
        if c.resolve(&id, approved) {
            // 确认已答复：任务从 awaiting_confirm 回到 working，任务面板
            // 不再显示「等待确认」。
            set_task_status(&app, &turn_id, "working");
        }
    }
}

/// 任务面板数据源：最近任务列表（最近更新在前），含进行中、待确认、
/// 终态与中断任务。前端据此渲染「只展示需要人处理的」清单。
#[tauri::command]
pub fn list_agent_tasks(
    state: State<AppState>,
    limit: Option<usize>,
) -> Result<Vec<AgentTaskDto>, String> {
    let store = state.store.lock().unwrap();
    store
        .storage()
        .list_agent_tasks(limit.unwrap_or(100))
        .map(|v| v.iter().map(AgentTaskDto::from).collect())
        .map_err(|e| e.to_string())
}

// --- DB-associated Memories & User Corrections IPC ---

#[tauri::command]
pub fn get_db_memories(
    conn_id: String,
    db: Option<String>,
    state: State<AppState>,
) -> Result<Vec<chatquery::store::DbMemory>, String> {
    let store = state.store.lock().unwrap();
    store
        .list_memories(&conn_id, db.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_db_memory(
    id: String,
    state: State<AppState>,
) -> Result<(), String> {
    let store = state.store.lock().unwrap();
    store.delete_memory(&id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn add_db_memory(
    conn_id: String,
    db: Option<String>,
    content: String,
    state: State<AppState>,
) -> Result<chatquery::store::DbMemory, String> {
    let store = state.store.lock().unwrap();
    store
        .add_memory(&conn_id, db.as_deref(), &content, "manual", &content)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn update_db_memory(
    id: String,
    content: String,
    db: Option<String>,
    state: State<AppState>,
) -> Result<chatquery::store::DbMemory, String> {
    let store = state.store.lock().unwrap();
    store
        .update_memory(&id, &content, db.as_deref())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_all_db_memories(
    limit: Option<usize>,
    state: State<AppState>,
) -> Result<Vec<chatquery::store::DbMemory>, String> {
    let store = state.store.lock().unwrap();
    store
        .list_all_memories(limit.unwrap_or(200))
        .map_err(|e| e.to_string())
}

// --- Encryption key management (#0) ----------------------------------------

/// Non-secret view of the configurable connection key K. `configured` tells
/// the UI whether the user has set a custom key (otherwise K degenerates to
/// the built-in KEK and behaves exactly like the pre-#0 install).
#[derive(Serialize)]
pub struct KeyStatus {
    pub configured: bool,
}

#[tauri::command]
pub fn get_key_status() -> KeyStatus {
    KeyStatus {
        configured: crypto::key_configured(),
    }
}

/// Configure or rotate the connection encryption key K (#0). The field is the
/// user's secret passphrase; K is derived deterministically from it (HKDF) so
/// the same passphrase on another machine yields the same K — that's the
/// cross-machine portability story. All stored connections are re-encrypted
/// atomically to the new K. An empty field resets K back to the default KEK.
#[tauri::command]
pub fn set_encryption_key(
    state: State<AppState>,
    field: String,
) -> Result<(), String> {
    state
        .store
        .lock()
        .unwrap()
        .rotate_key(&field)
        .map_err(|e| e.to_string())
}

// --- Connection import / export (#1, #2) -----------------------------------

/// Export all connections (containers + configs) to a YAML string. `cipher`
/// is `"system-key"` (passwords AES-GCM under K) or `"none"` (plaintext —
/// high-risk, the UI must warn before allowing this).
#[tauri::command]
pub fn export_connections(
    state: State<AppState>,
    cipher: String,
) -> Result<String, String> {
    let store = state.store.lock().unwrap();
    export_yaml(&store, &cipher).map_err(|e| e.to_string())
}

/// Import connections from a YAML string (v2 hierarchical or v1 flat). Returns
/// a summary of what was added / skipped so the UI can show a toast.
#[tauri::command]
pub fn import_connections(
    state: State<AppState>,
    yaml: String,
) -> Result<ImportResult, String> {
    let mut store = state.store.lock().unwrap();
    import_yaml(&mut store, &yaml).map_err(|e| e.to_string())
}

/// A ready-to-fill YAML template (plaintext cipher) for users to hand-edit and
/// re-import. The UI typically offers this as a file download.
#[tauri::command]
pub fn export_template() -> String {
    export_template_yaml()
}

// --- EXPLAIN visualisation (#6) --------------------------------------------

/// Run EXPLAIN on a (SELECT) query and return a parsed execution-plan tree.
/// The UI renders this as a plan tab. Non-SELECT or unsupported server version
/// falls back to a legacy text plan (still returned, format = "legacy").
#[tauri::command]
pub async fn explain_visual(
    state: State<'_, AppState>,
    conn_id: String,
    query: String,
    db: String,
) -> Result<ExplainVisual, String> {
    let cfg = resolve_cfg(&state, &conn_id).ok_or_else(|| "连接未找到".to_string())?;
    if cfg.db_type != DbType::Mysql {
        return Err("EXPLAIN 可视化仅支持 MySQL".to_string());
    }
    let db_ref: Option<&str> = if db.is_empty() { None } else { Some(db.as_str()) };
    chatquery::db::mysql::explain_visual(&cfg, &query, db_ref)
        .await
        .map_err(|e| e.to_string())
}

/// Lightweight streaming channel for Cmd+K inline SQL generation & rewriting.
/// Bypasses heavy multi-step planning and tool execution for instant TTFT.
#[tauri::command]
pub async fn inline_generate_sql(
    state: State<'_, AppState>,
    prompt: String,
    selected_sql: Option<String>,
    conn_id: Option<String>,
    db: Option<String>,
    on_token: tauri::ipc::Channel<String>,
) -> Result<(), String> {
    let llm = state.llm.lock().unwrap().clone();
    if !llm.enabled() {
        return Err("AI 服务未配置或未启用，请先在设置中配置 API Key".into());
    }

    let mut system_prompt = String::from(
        "你是一个极其专业的 SQL 编写专家。\n\
         硬性要求：\n\
         1. 根据用户的需求，直接输出纯 SQL 语句，严禁输出任何 markdown 格式代码围栏（绝对不要使用 ``` 或 ```sql 开头结尾）、严禁输出任何多余解释说明或客套话。\n\
         2. 必须优先且严格使用给定的目标数据库真实表名，严禁凭空盲猜或捏造不存在的表名！\n\
         3. 只输出可直接在数据库中执行的标准 SQL 语句代码本身。\n"
    );

    if let (Some(ref cid), Some(ref db_name)) = (&conn_id, &db) {
        if !db_name.trim().is_empty() {
            system_prompt.push_str(&format!("当前目标数据库：`{}`\n", db_name.trim()));
            if let Some(cfg) = resolve_cfg(&state, cid) {
                if let Ok(tables) = chatquery::db::mysql::search_tables(&cfg, db_name, None, 80).await {
                    if !tables.is_empty() {
                        system_prompt.push_str("【当前数据库已存在的真实数据表及注释】（请务必根据用户需求从中选用正确表名）：\n");
                        for t in tables.iter().take(60) {
                            if let Some(ref c) = t.comment {
                                system_prompt.push_str(&format!("- `{}`: {}\n", t.name, c));
                            } else {
                                system_prompt.push_str(&format!("- `{}`\n", t.name));
                            }
                        }
                        system_prompt.push_str("\n");
                    }
                }
            }

            // 自动加载并注入当前数据库绑定的业务知识库（口径、业务规则、外键关系等）
            let kb_docs = {
                let store = state.store.lock().unwrap();
                store.get_injected_kb_docs(cid, Some(db_name.as_str())).unwrap_or_default()
            };
            if !kb_docs.is_empty() {
                system_prompt.push_str("【当前数据库绑定的业务知识库（业务口径、表关联规则与枚举定义）】（请务必遵循）：\n");
                for doc in kb_docs {
                    system_prompt.push_str(&format!("### {}\n{}\n\n", doc.name, doc.content));
                }
            }
        }
    } else if let Some(ref db_name) = db {
        if !db_name.trim().is_empty() {
            system_prompt.push_str(&format!("当前目标数据库：`{}`\n", db_name.trim()));
        }
    }

    let mut user_prompt = String::new();
    if let Some(ref sel) = selected_sql {
        if !sel.trim().is_empty() {
            user_prompt.push_str(&format!("【当前选中的待改写 SQL】:\n{}\n\n", sel.trim()));
        }
    }
    user_prompt.push_str(&format!("【修改指令 / 需求描述】:\n{}", prompt.trim()));

    let messages = vec![
        ChatMessage::system(system_prompt),
        ChatMessage::user(user_prompt),
    ];

    let mut sink = |delta: &str| {
        let _ = on_token.send(delta.to_string());
    };

    chatquery::llm::client::stream_chat(&llm, &messages, &[], &mut sink)
        .await
        .map_err(|e| e.to_string())?;

    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryStats {
    pub resident_bytes: u64,
    pub resident_mb: f64,
}

/// 获取当前应用进程占用的物理常驻内存（RSS）。
#[tauri::command]
pub fn get_memory_usage() -> Result<MemoryStats, String> {
    let bytes = chatquery::system::get_process_memory_bytes();
    let mb = (bytes as f64) / 1024.0 / 1024.0;
    Ok(MemoryStats {
        resident_bytes: bytes,
        resident_mb: (mb * 10.0).round() / 10.0,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CleanCacheResult {
    pub before_mb: f64,
    pub after_mb: f64,
    pub freed_mb: f64,
}

/// 清理应用缓存：清空表元数据缓存、回收闲置 MySQL 连接池、收缩本地 SQLite 缓存。
#[tauri::command]
pub async fn clean_cache(state: State<'_, AppState>) -> Result<CleanCacheResult, String> {
    let before_bytes = chatquery::system::get_process_memory_bytes();
    let before_mb = (before_bytes as f64) / 1024.0 / 1024.0;

    // 1. 清空元数据缓存
    {
        let mut cache = state.schema_cache.lock().unwrap();
        cache.clear();
    }

    // 2. 清理已结束会话状态
    {
        let mut turns = state.turns.lock().unwrap();
        turns.clear();
    }

    // 3. 释放 MySQL 缓存连接池
    chatquery::db::mysql::clear_mysql_pool_cache();

    // 4. 收缩本地 SQLite 内部内存
    {
        let store = state.store.lock().unwrap();
        let _ = store.storage().shrink_memory();
    }

    tokio::time::sleep(tokio::time::Duration::from_millis(50)).await;

    let after_bytes = chatquery::system::get_process_memory_bytes();
    let after_mb = (after_bytes as f64) / 1024.0 / 1024.0;
    let freed_mb = if before_mb > after_mb {
        ((before_mb - after_mb) * 10.0).round() / 10.0
    } else {
        0.0
    };

    Ok(CleanCacheResult {
        before_mb: (before_mb * 10.0).round() / 10.0,
        after_mb: (after_mb * 10.0).round() / 10.0,
        freed_mb,
    })
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct McpInstallInfo {
    pub executable_path: String,
    pub symlink_path: Option<String>,
    pub is_symlink_ready: bool,
    pub claude_json: String,
    pub cursor_json: String,
    pub claude_config_path: String,
    pub cursor_config_path: String,
}

/// 获取用于外部 Agent (Claude Desktop / Cursor / Cline 等) 的 MCP 安装配置与可用程序路径
#[tauri::command]
pub fn get_mcp_install_info() -> Result<McpInstallInfo, String> {
    #[cfg(unix)]
    let symlink_res = chatquery::cli::install::ensure_cli_symlink().ok().flatten();
    #[cfg(not(unix))]
    let symlink_res: Option<std::path::PathBuf> = None;

    let mut exe_path = String::new();
    let mut symlink_str = None;

    // 1. 优先检查并使用已就绪的 ~/.local/bin/chatquery 软链接
    #[cfg(unix)]
    if let Some(home) = std::env::var_os("HOME") {
        let sym = std::path::PathBuf::from(home).join(".local/bin/chatquery");
        if sym.exists() {
            exe_path = sym.display().to_string();
            symlink_str = Some(sym.display().to_string());
        }
    }

    // 2. 若没有软链接，使用当前应用程序运行的真实绝对二进制路径
    if exe_path.is_empty() {
        if let Some(ref sym) = symlink_res {
            exe_path = sym.display().to_string();
            symlink_str = Some(sym.display().to_string());
        } else if let Ok(current) = std::env::current_exe() {
            exe_path = current.display().to_string();
        } else {
            exe_path = "chatquery".to_string();
        }
    }

    let is_symlink_ready = symlink_str
        .as_ref()
        .map(|p| std::path::Path::new(p).exists())
        .unwrap_or(false);

    let claude_obj = serde_json::json!({
        "mcpServers": {
            "chatquery": {
                "command": exe_path,
                "args": ["mcp"]
            }
        }
    });
    let claude_json = serde_json::to_string_pretty(&claude_obj).unwrap_or_default();

    let cursor_obj = serde_json::json!({
        "mcpServers": {
            "chatquery": {
                "command": exe_path,
                "args": ["mcp"]
            }
        }
    });
    let cursor_json = serde_json::to_string_pretty(&cursor_obj).unwrap_or_default();

    #[cfg(target_os = "macos")]
    let claude_config_path = "~/Library/Application Support/Claude/claude_desktop_config.json".to_string();
    #[cfg(target_os = "windows")]
    let claude_config_path = "%APPDATA%\\Claude\\claude_desktop_config.json".to_string();
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let claude_config_path = "~/.config/Claude/claude_desktop_config.json".to_string();

    let cursor_config_path = ".cursor/mcp.json 或 Cursor Settings -> Features -> MCP".to_string();

    Ok(McpInstallInfo {
        executable_path: exe_path,
        symlink_path: symlink_str,
        is_symlink_ready,
        claude_json,
        cursor_json,
        claude_config_path,
        cursor_config_path,
    })
}

// -----------------------------------------------------------------------------
// Git 加密备份与同步设置 (#GitSync)
// -----------------------------------------------------------------------------

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct GitSyncConfigDto {
    pub git_url: String,
    pub has_key: bool,
    pub sync_connections: bool,
    pub sync_models: bool,
    pub sync_snippets: bool,
    pub sync_history: bool,
    pub last_backup_time: Option<i64>,
    pub last_restore_time: Option<i64>,
    pub last_status: Option<String>,
}

#[derive(serde::Deserialize, Clone, Debug)]
pub struct GitSyncConfigInput {
    pub git_url: String,
    #[serde(default)]
    pub encryption_key: Option<String>,
    pub sync_connections: bool,
    pub sync_models: bool,
    pub sync_snippets: bool,
    pub sync_history: bool,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct SyncResultDto {
    pub success: bool,
    pub message: String,
    pub timestamp: i64,
    pub connections_count: usize,
    pub models_count: usize,
    pub snippets_count: usize,
    pub history_count: usize,
}

#[tauri::command]
pub fn get_git_sync_config() -> Result<GitSyncConfigDto, String> {
    let cfg = chatquery::sync::load_git_sync_config();
    let has_key = !cfg.encryption_key_enc.is_empty();
    Ok(GitSyncConfigDto {
        git_url: cfg.git_url,
        has_key,
        sync_connections: cfg.sync_connections,
        sync_models: cfg.sync_models,
        sync_snippets: cfg.sync_snippets,
        sync_history: cfg.sync_history,
        last_backup_time: cfg.last_backup_time,
        last_restore_time: cfg.last_restore_time,
        last_status: cfg.last_status,
    })
}

#[tauri::command]
pub fn save_git_sync_config(input: GitSyncConfigInput) -> Result<(), String> {
    if !input.git_url.trim().is_empty() {
        chatquery::sync::git::validate_git_url(&input.git_url).map_err(|e| e.to_string())?;
    }
    let mut cfg = chatquery::sync::load_git_sync_config();
    cfg.git_url = input.git_url.trim().to_string();
    cfg.sync_connections = input.sync_connections;
    cfg.sync_models = input.sync_models;
    cfg.sync_snippets = input.sync_snippets;
    cfg.sync_history = input.sync_history;

    if let Some(ref key) = input.encryption_key {
        chatquery::sync::set_encrypted_encryption_key(&mut cfg, key)
            .map_err(|e| e.to_string())?;
    }

    chatquery::sync::save_git_sync_config(&cfg).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn test_git_connection(git_url: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        chatquery::sync::git::test_git_remote(&git_url).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("测试连接任务执行失败: {}", e))?
}

#[tauri::command]
pub async fn backup_to_git(
    _state: State<'_, AppState>,
    encryption_key: Option<String>,
) -> Result<SyncResultDto, String> {
    tokio::task::spawn_blocking(move || {
        let storage = chatquery::store::Storage::open().map_err(|e| e.to_string())?;
        let res = chatquery::sync::execute_backup_to_git(&storage, encryption_key.as_deref())
            .map_err(|e| e.to_string())?;
        Ok(SyncResultDto {
            success: res.success,
            message: res.message,
            timestamp: res.timestamp,
            connections_count: res.connections_count,
            models_count: res.models_count,
            snippets_count: res.snippets_count,
            history_count: res.history_count,
        })
    })
    .await
    .map_err(|e| format!("执行备份任务失败: {}", e))?
}

#[tauri::command]
pub async fn restore_from_git(
    state: State<'_, AppState>,
    encryption_key: Option<String>,
) -> Result<SyncResultDto, String> {
    let res = tokio::task::spawn_blocking(move || {
        let storage = chatquery::store::Storage::open().map_err(|e| e.to_string())?;
        chatquery::sync::execute_restore_from_git(&storage, encryption_key.as_deref())
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("执行恢复任务失败: {}", e))??;

    // 恢复成功后，自动重新加载内存中的连接树和模型配置
    if let Ok(mut store) = state.store.lock() {
        let _ = store.reload();
    }
    if let Ok(mut llm) = state.llm.lock() {
        *llm = chatquery::config::LlmConfig::load();
    }

    Ok(SyncResultDto {
        success: res.success,
        message: res.message,
        timestamp: res.timestamp,
        connections_count: res.connections_count,
        models_count: res.models_count,
        snippets_count: res.snippets_count,
        history_count: res.history_count,
    })
}

#[tauri::command]
pub async fn list_backup_versions() -> Result<Vec<chatquery::sync::BackupVersionDto>, String> {
    tokio::task::spawn_blocking(move || {
        chatquery::sync::list_backup_history(20).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("获取历史版本失败: {}", e))?
}

#[tauri::command]
pub async fn rollback_to_version(
    state: State<'_, AppState>,
    commit_hash: String,
    encryption_key: Option<String>,
) -> Result<SyncResultDto, String> {
    let res = tokio::task::spawn_blocking(move || {
        let storage = chatquery::store::Storage::open().map_err(|e| e.to_string())?;
        chatquery::sync::rollback_to_commit(&storage, &commit_hash, encryption_key.as_deref())
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("执行版本回滚失败: {}", e))??;

    // 回滚成功后，刷新内存连接与模型
    if let Ok(mut store) = state.store.lock() {
        let _ = store.reload();
    }
    if let Ok(mut llm) = state.llm.lock() {
        *llm = chatquery::config::LlmConfig::load();
    }

    Ok(SyncResultDto {
        success: res.success,
        message: res.message,
        timestamp: res.timestamp,
        connections_count: res.connections_count,
        models_count: res.models_count,
        snippets_count: res.snippets_count,
        history_count: res.history_count,
    })
}

// ---------------------------------------------------------------------------
// Database Automation Scripts & Lifecycle Hooks (ADR: 自动化脚本与账号续期)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DbScriptInput {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_script_bool_true")]
    pub enabled: bool,
    #[serde(default)]
    pub script_type: String,
    #[serde(default)]
    pub content: String,
    #[serde(default = "default_script_timeout")]
    pub timeout_secs: u64,
    #[serde(default)]
    pub env_vars: String,
    #[serde(default)]
    pub bound_conn_ids: Vec<String>,
    #[serde(default)]
    pub trigger_on_error: bool,
    #[serde(default)]
    pub error_pattern: String,
    #[serde(default = "default_script_bool_true")]
    pub auto_retry_query: bool,
}

fn default_script_bool_true() -> bool {
    true
}

fn default_script_timeout() -> u64 {
    30
}

#[tauri::command]
pub fn list_db_scripts(state: State<AppState>) -> Result<Vec<chatquery::model::DbScript>, String> {
    state
        .store
        .lock()
        .unwrap()
        .list_db_scripts()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_db_script(
    state: State<AppState>,
    id: String,
) -> Result<Option<chatquery::model::DbScript>, String> {
    state
        .store
        .lock()
        .unwrap()
        .get_db_script(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_db_script(
    state: State<AppState>,
    input: DbScriptInput,
) -> Result<chatquery::model::DbScript, String> {
    if input.name.trim().is_empty() {
        return Err("脚本名称不能为空".to_string());
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let id = if input.id.trim().is_empty() {
        chatquery::db::container::gen_id("script")
    } else {
        input.id
    };

    let item = chatquery::model::DbScript {
        id,
        name: input.name.trim().to_string(),
        description: input.description.trim().to_string(),
        enabled: input.enabled,
        script_type: chatquery::model::ScriptType::from_str(&input.script_type),
        content: input.content,
        timeout_secs: if input.timeout_secs == 0 { 30 } else { input.timeout_secs },
        env_vars: input.env_vars,
        bound_conn_ids: input.bound_conn_ids,
        trigger_on_error: input.trigger_on_error,
        error_pattern: input.error_pattern,
        auto_retry_query: input.auto_retry_query,
        created: now,
        updated: now,
    };

    state
        .store
        .lock()
        .unwrap()
        .save_db_script(&item)
        .map_err(|e| e.to_string())?;
    Ok(item)
}

#[tauri::command]
pub fn delete_db_script(state: State<AppState>, id: String) -> Result<(), String> {
    state
        .store
        .lock()
        .unwrap()
        .delete_db_script(&id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_scripts_for_connection(
    state: State<AppState>,
    conn_id: String,
) -> Result<Vec<chatquery::model::DbScript>, String> {
    state
        .store
        .lock()
        .unwrap()
        .get_scripts_for_connection(&conn_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn run_db_script(
    state: State<'_, AppState>,
    script_id: String,
    conn_id: Option<String>,
    trigger: String,
    error_msg: Option<String>,
) -> Result<chatquery::model::ScriptExecResult, String> {
    let script = {
        let store = state.store.lock().unwrap();
        store.get_db_script(&script_id).map_err(|e| e.to_string())?
    }
    .ok_or_else(|| "脚本未找到".to_string())?;

    let target_conn = if let Some(ref cid) = conn_id {
        let store = state.store.lock().unwrap();
        store.list().iter().find(|c| c.id == *cid).cloned()
    } else {
        None
    };

    let (exec_res, cred_update) = chatquery::script::execute_script(
        &script,
        target_conn.as_ref(),
        &trigger,
        error_msg.as_deref(),
    )
    .await;

    // 动态回传并热更新凭证
    if let (Some(update), Some(mut conn)) = (cred_update, target_conn.clone()) {
        let mut modified = false;
        if let Some(p) = update.password {
            if !p.is_empty() {
                conn.password = p;
                modified = true;
            }
        }
        if let Some(u) = update.user {
            if !u.is_empty() {
                conn.user = u;
                modified = true;
            }
        }
        if let Some(h) = update.host {
            if !h.is_empty() {
                conn.host = h;
                modified = true;
            }
        }
        if let Some(port) = update.port {
            if port > 0 {
                conn.port = port;
                modified = true;
            }
        }

        if modified {
            let mut store = state.store.lock().unwrap();
            let _ = store.update(conn.clone());
            // 失效缓存的旧连接池
            if conn.db_type == DbType::Mysql {
                chatquery::db::mysql::invalidate_pool_cache(&conn, &conn.database);
            }
        }
    } else if let Some(ref conn) = target_conn {
        // 纯接口续期模式（密码未变更）：执行成功后依然主动失效旧池，确保下一次查询建立全新连接
        if exec_res.success && conn.db_type == DbType::Mysql {
            chatquery::db::mysql::invalidate_pool_cache(conn, &conn.database);
        }
    }

    Ok(exec_res)
}

/// 使用操作系统默认浏览器打开外部网页链接
#[tauri::command]
#[allow(dead_code)]
pub fn open_external_url(url: String) -> Result<(), String> {
    let mut trimmed = url.trim().to_string();
    if trimmed.starts_with("www.") {
        trimmed = format!("https://{}", trimmed);
    }
    if !trimmed.starts_with("http://")
        && !trimmed.starts_with("https://")
        && !trimmed.starts_with("mailto:")
    {
        return Err("仅支持打开 http://、https:// 或 mailto: 协议的链接".to_string());
    }

    open::that(&trimmed).map_err(|e| format!("无法使用系统默认浏览器打开链接: {}", e))
}

/// 读取本地记录的 Agent 执行 Trace 列表，支持按会话 ID 过滤，最新的排在最前
#[tauri::command]
pub fn get_agent_traces(
    app: AppHandle,
    conv_id: Option<String>,
) -> Result<Vec<chatquery::llm::TurnTrace>, String> {
    let trace_dir = app.path().app_log_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    let path = trace_dir.join("agent-trace.jsonl");
    if !path.exists() {
        return Ok(Vec::new());
    }
    let content = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let mut traces: Vec<chatquery::llm::TurnTrace> = Vec::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match serde_json::from_str::<chatquery::llm::TurnTrace>(trimmed) {
            Ok(trace) => {
                if let Some(target_conv) = &conv_id {
                    if trace.conv_id.as_deref() == Some(target_conv.as_str()) {
                        traces.push(trace);
                    }
                } else {
                    traces.push(trace);
                }
            }
            Err(e) => {
                eprintln!("[trace parse error] {}: {}", e, trimmed);
            }
        }
    }
    traces.reverse();
    Ok(traces)
}

/// 清空本地 agent-trace.jsonl 追踪日志
#[tauri::command]
pub fn clear_agent_traces(app: AppHandle) -> Result<(), String> {
    let trace_dir = app.path().app_log_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    let path = trace_dir.join("agent-trace.jsonl");
    if path.exists() {
        let _ = std::fs::remove_file(&path);
    }
    Ok(())
}



