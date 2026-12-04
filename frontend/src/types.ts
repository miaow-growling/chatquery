// Wire types matching the Rust `commands.rs` DTOs.

export interface ConnSummary {
  id: string;
  name: string;
  db_type: "mysql" | "redis";
  host: string;
  port: number;
  user: string;
  database: string;
  /// First-class group id this connection belongs to (ADR-016). null = ungrouped.
  group_id: string | null;
}

export interface ConnInput {
  id: string;
  name: string;
  db_type: string;
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  group_id: string | null;
  // --- SSL / TLS (#4) ---
  ssl_mode: string;
  ssl_ca: string;
  client_cert: string;
  client_key: string;
  // --- SSH tunnel / bastion (#5) ---
  ssh_host: string;
  ssh_port: number;
  ssh_user: string;
  ssh_auth_kind: string;
  ssh_password: string;
  ssh_private_key: string;
}

/// Left-tree model (ADR-016): environments → groups → connections. Empty
/// containers appear naturally with empty `connections` arrays.
export interface TreeModel {
  environments: EnvNode[];
}

export interface EnvNode {
  id: string;
  name: string;
  order: number;
  /// Database type this environment is bound to (ADR-022). Missing on legacy
  /// data ⇒ treat as "mysql".
  db_type?: "mysql" | "redis";
  groups: GroupNode[];
}

export function getEnvEffectiveType(env: EnvNode): "mysql" | "redis" {
  let hasRedis = false;
  let hasMysql = false;
  for (const g of env.groups || []) {
    for (const c of g.connections || []) {
      if (c.db_type === "redis") hasRedis = true;
      else if (c.db_type === "mysql") hasMysql = true;
    }
  }
  if (hasRedis && !hasMysql) return "redis";
  if (hasMysql && !hasRedis) return "mysql";
  return env.db_type === "redis" ? "redis" : "mysql";
}

export interface GroupNode {
  id: string;
  name: string;
  order: number;
  connections: ConnSummary[];
}

export type QueryOutput =
    | {
      kind: "table";
      columns: string[];
      rows: string[][];
      truncated: boolean;
      total?: number;
      page?: number;
      pageSize?: number;
      /// Primary-key column names (browse path only). Empty => no stable row
      /// identity, so the UI must not allow edits.
      primaryKeys?: string[];
      /// Rows affected by a write statement (UPDATE/INSERT/DELETE/...).
      /// Present for writes so the UI can show "N rows affected" feedback.
      affected?: number;
      /// AUTO_INCREMENT id of the last INSERT, when the write produced one.
      lastInsertId?: number;
    }
  | {
      kind: "redis";
      command: string;
      lines: string[];
      note: string;
      truncated: boolean;
      /// Structured value view (ADR-025 Phase A1). Present when browsing a
      /// single key; absent for ad-hoc queries.
      value?: RedisValueView;
      /// Seconds until expiry (ADR-025 Phase A1). None = persistent.
      ttl?: number;
      /// Approximate memory usage in bytes (ADR-025 Phase A1).
      size?: number;
    };

/// A statement flagged by the write guardrail: an UPDATE/DELETE without a
/// top-level WHERE/LIMIT that would touch every row of a table.
export interface WriteRisk {
  /// "updateAll" | "deleteAll"
  kind: "updateAll" | "deleteAll";
  /// One-line, capped rendering of the offending statement.
  preview: string;
}

// ---------------------------------------------------------------------------
// Redis structured types (ADR-025 Phase A)
// ---------------------------------------------------------------------------

export type RedisValueView =
  | { type: "string"; value: string }
  | { type: "hash"; entries: HashEntry[] }
  | { type: "list"; entries: ListEntry[]; truncated: boolean }
  | { type: "set"; members: string[]; truncated: boolean }
  | { type: "zset"; entries: ZsetEntry[]; truncated: boolean }
  | { type: "none" };

export interface HashEntry {
  field: string;
  value: string;
}

export interface ListEntry {
  index: number;
  value: string;
}

export interface ZsetEntry {
  member: string;
  score: number;
}

/// Lightweight metadata for a key returned by `list_redis_keys_meta`
/// (ADR-025 Phase A2).
export interface KeyMeta {
  key: string;
  key_type: string;
  ttl?: number;
  size?: number;
}

export interface RedisDbInfo {
  db: number;
  keys: number;
}

export interface ColumnInfo {
  name: string;
  data_type: string;
  key: string;
  nullable: string;
  default: string | null;
  /// Column comment from INFORMATION_SCHEMA (② completion enhancement).
  comment?: string;
}

export interface TableMeta {
  name: string;
  is_view: boolean;
  /// Table comment from INFORMATION_SCHEMA (e.g. Chinese description)
  comment?: string;
}

export interface TableInfo {
  name: string;
  columns: ColumnInfo[];
}

export interface Schema {
  tables: TableInfo[];
}

export interface StatusInfo {
  llm_enabled: boolean;
  mask_enabled: boolean;
}

/// Current LLM config shown in the settings UI. `api_key` is intentionally
/// omitted — the form shows a blank field and only sends a new key.
export interface LlmConfigDto {
  vendor: string;
  base_url: string;
  model: string;
  provider: string;
  enabled: boolean;
}

/// A selectable vendor preset for the settings dropdown.
export interface VendorPreset {
  id: string;
  label: string;
  provider: string;
  base_url: string;
  category: "coding_plan" | "api" | string;
  note?: string;
}

/// User-defined model alias — a (vendor, base_url, model) shortcut that
/// can be applied to the active LlmConfig in one click. Created in the
/// settings → models panel; surfaced in the composer model dropdown.
export interface ModelEntryDto {
  name: string;
}

/// User-managed vendor profile — independent base_url / api_key / protocol /
/// model list, persisted in `vendor_profiles.json`. Each profile can be
/// applied to the active LlmConfig via the composer dropdown.
export interface VendorProfileDto {
  id: string;
  name: string;
  base_url: string;
  /// Short hint of the api_key (e.g. "sk-••••abcd") so the UI can show
  /// whether a key is set without ever round-tripping the secret.
  api_key_hint: string;
  api_format: "openai" | "anthropic" | string;
  enabled: boolean;
  models: ModelEntryDto[];
}

/// Settings form payload sent to `save_llm_config`. `api_key` empty = keep
/// the stored key.
export interface LlmConfigInput {
  vendor: string;
  base_url: string;
  model: string;
  api_key: string;
}

/// A logged or saved query from the `queries` table. `name` is null for
/// auto-logged history entries and set for user-named snippets.
export interface QueryItem {
  id: string;
  name: string | null;
  sql: string;
  conn_id: string | null;
  db: string | null;
  /// Unix seconds.
  created: number;
  /// 所属版本组（查询 tab 的虚拟 ID）。命名片段 / 旧数据为 null。
  group_id?: string | null;
  /// 同一查询更早的迭代版本（时间倒序，不含本条）。命名片段 / 旧数据为空。
  versions?: QueryItem[];
}

export interface McpInstallInfo {
  executable_path: string;
  symlink_path: string | null;
  is_symlink_ready: boolean;
  claude_json: string;
  cursor_json: string;
  claude_config_path: string;
  cursor_config_path: string;
}

export interface ChatMessage {
  role: "user" | "assistant" | "tool" | "system";
  content: string;
}

/// SQL attached to a chat turn from the query editor (ADR: Chat 引用 SQL).
/// Carries its own provenance — the *editor tab's* connection and database,
/// which may differ from the one the chat panel is bound to. Field names are
/// snake_case to match the Rust `SqlReference` on the wire.
export interface SqlReference {
  conn_id: string;
  /// Id of the editor tab the SQL was referenced from, so a chat `ref` card
  /// can jump back to it. `null` when not applicable (e.g. TUI).
  tab_id: string | null;
  db: string | null;
  /// `statement` = one statement snapped to `;` boundaries; `selection` = selected text; `full` = whole tab.
  scope: "statement" | "selection" | "full";
  sql: string;
}

/// A chat-log entry. Superset of `ChatMessage`: the log can also hold a `plan`
/// card or a `ref` card, both UI-only, which must be stripped before the
/// history is sent back to the model (the Rust `ChatRole` has no such variant).
/// The `ref` card exists for transparency — it shows exactly which SQL the
/// model received, so an answer can never be attributed to SQL the user
/// didn't knowingly attach.
export type ChatItem =
  | (ChatMessage & {
      usage?: TokenUsage;
      dbBinding?: ChatDbBinding;
      plan?: string[];
      tools?: string[];
    })
  | {
      role: "plan";
      content: string;
      steps: string[];
      usage?: TokenUsage;
      dbBinding?: ChatDbBinding;
    }
  | {
      role: "ref";
      content: string;
      refs: SqlReference[];
      usage?: TokenUsage;
      dbBinding?: ChatDbBinding;
    };

/// The connection / database context a chat turn ran against. Captured on
/// every assistant reply so the message remembers which DB its SQL targets —
/// importing SQL from that message jumps straight to that connection/db,
/// even across app restarts (persisted in the message's `meta`).
export interface ChatDbBinding {
  conn_id: string;
  db: string | null;
}

/// A filter condition for data grid quick filter (Navicat style).
export interface FilterCondition {
  id: string;
  col: string;
  op: string; // '=', '<>', '>', '>=', '<', '<=', 'LIKE', 'NOT LIKE', 'IN', 'IS NULL', 'IS NOT NULL'
  val: string;
  logic?: "AND" | "OR";
  enabled?: boolean;
}

export interface CatalogSearchResult {
  db: string;
  table: string | null;
  is_view: boolean;
  comment: string | null;
}

/// Token accounting for one finished turn (ADR-AI-4 决策3). Arrives on the
/// `chat-usage` event just before `chat-done`. Providers that don't report
/// usage simply never emit it, so treat every field as best-effort.
export interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_tokens?: number;
}

/// One row of the write-guardrail audit trail (ADR-AI-1 决策3), newest first:
/// [连接名, 库, SQL, 判定, 执行结果, 时间戳(秒)].
export type AuditRow = [string, string | null, string, string, string | null, number];

/// A write statement the AI guardrail paused, awaiting the user's verdict
/// (ADR-AI-1 / ADR-AI-4). Answer via `resolveConfirm(turn_id, id, approved)`.
export interface ConfirmRequest {
  id: string;
  turn_id: string;
  connection: string;
  /// 目标库（AI 未显式传库时为自动应用的当前库）；null = 连接默认库。
  db?: string | null;
  sql: string;
  reason: string;
}

/// Payload for the `apply_edit` command (ADR-018): write back one row's edited
/// cells. `pk` locates the row by its ORIGINAL primary-key values; `set` carries
/// the new column values.
export interface EditPayload {
  connId: string;
  database: string;
  table: string;
  pk: Array<{ col: string; val: string }>;
  set: Array<{ col: string; val: string }>;
}

/// A column's full structure detail (ADR-020). Richer than `ColumnInfo`:
/// `column_type` is the full type string (`varchar(255)`, `int unsigned`),
/// and `extra` captures `auto_increment` etc.
export interface ColumnDetail {
  name: string;
  column_type: string;
  nullable: boolean;
  key: string;
  default: string | null;
  extra: string;
  comment?: string | null;
}

/// One (index, column) pair. Multi-column indexes produce multiple entries
/// with increasing `seq`. Group by `name` on the frontend.
export interface IndexInfo {
  name: string;
  column: string;
  unique: boolean;
  seq: number;
}

/// Physical volume of one table, from INFORMATION_SCHEMA.TABLES. `table_rows`
/// is InnoDB's estimate (exact for MyISAM); sizes are byte counts.
export interface TableStats {
  table_type?: string | null;
  engine?: string | null;
  collation?: string | null;
  row_format?: string | null;
  table_rows?: number | null;
  data_length?: number | null;
  index_length?: number | null;
  data_free?: number | null;
  auto_increment?: number | null;
  create_time?: string | null;
  update_time?: string | null;
}

/// Full table structure: columns, indexes, and the CREATE TABLE DDL.
export interface TableStructure {
  columns: ColumnDetail[];
  indexes: IndexInfo[];
  create_sql: string;
  table_comment?: string | null;
  stats?: TableStats | null;
}

/// A foreign-key relationship (ADR-021). Each entry is one column referencing
/// another table's column; a composite FK produces multiple entries sharing
/// the same `constraint_name`.
export interface ForeignKeyInfo {
  constraint_name: string;
  table_name: string;
  column_name: string;
  referenced_table: string;
  referenced_column: string;
}

/// Non-secret view of the configurable connection key K (#0).
export interface KeyStatus {
  /// true = the user has configured a custom key (otherwise K degenerates to
  /// the built-in KEK and behaves exactly like a pre-#0 install).
  configured: boolean;
}

/// Outcome of an import, surfaced to the UI for a summary toast (#1, #2).
export interface ImportResult {
  /// Connections successfully added (ids regenerated, passwords re-encrypted).
  connections_added: number;
  /// Connections updated/deduplicated (existing connection matched and updated).
  connections_updated?: number;
  /// Environments + groups created to host the imported connections.
  containers_added: number;
  /// Names of connections whose (decrypted) password is empty — the user must
  /// fill these in before they can connect.
  passwords_needed: string[];
  /// Names skipped because a required field (name/host/user) was empty.
  skipped: string[];
  /// Non-fatal notices (e.g. a placeholder value was detected).
  warnings: string[];
}

/// One node of the EXPLAIN execution-plan tree (#6).
export interface ExplainNode {
  /// Table name; subquery nodes are "SUBQUERY" / "DERIVED" etc.
  name: string;
  /// Access type: ALL / index / range / ref / eq_ref / const / system.
  access_type: string;
  /// Estimated rows scanned.
  rows: number;
  /// Node cost (cost_info.query_cost).
  cost: number;
  /// Index actually used (key).
  key: string;
  /// Candidate indexes (possible_keys).
  possible_keys: string[];
  /// Extra info (attached_condition etc.).
  extra: string;
  /// Nested accesses (JOIN / subquery).
  children: ExplainNode[];
}

/// EXPLAIN visualisation result (#6). `format` = "json" (parsed tree) or
/// "legacy" (text plan, when JSON parsing failed / unsupported version).
export interface ExplainVisual {
  format: string;
  nodes: ExplainNode[];
  raw: string | null;
}

/// Knowledge-base document (ADR-AI-6). Plain-text / Markdown content that the
/// AI agent can read when answering queries for bound connections / databases.
export interface KbBindingDto {
  /// Connection id this document is bound to.
  conn_id: string;
  /// null = bound to the whole connection; a name = bound to that database only.
  database: string | null;
}
export interface KbDocDto {
  id: string;
  name: string;
  content: string;
  created: string;
  updated: string;
  bindings: KbBindingDto[];
}
/// Input row for `set_kb_bindings`.
export interface KbBindingInput {
  conn_id: string;
  database: string | null;
}

/// Learned memory / user-correction rule bound to connection and optional database
export interface DbMemoryDto {
  id: string;
  conn_id: string;
  database: string | null;
  content: string;
  source: string;
  user_raw: string;
  created: number;
  updated: number;
}

// ---------------------------------------------------------------------------
// Conversations (docs/chat-conversation-design.md)
// ---------------------------------------------------------------------------

/// One conversation listed by `list_conversations`. `conn_name` is joined
/// from the connections table for display; `last_preview` is the tail of the
/// last message; `pinned` reserved for P2.
export interface ConversationSummary {
  id: string;
  title: string;
  conn_id: string | null;
  conn_name: string | null;
  /// 会话绑定的数据库（数据库主工作区分组键）；null = 未绑定。
  db?: string | null;
  created: number;
  updated: number;
  pinned: boolean;
  last_preview: string;
  msg_count: number;
}

/// Input row for `append_chat_messages`. `id`/`seq` are backend-generated;
/// `role` is whitelisted server-side (user/assistant/tool/system/plan/ref).
/// `meta` carries structured data for decorative cards:
///   ref → { refs: SqlReference[] }; plan → { steps: string[] };
///   assistant → { usage: TokenUsage }.
export interface NewChatMessage {
  role: string;
  content: string;
  meta?: unknown;
}

/// A persisted message as read back by `get_conversation` (ascending `ts`).
export interface StoredChatMessage {
  id: string;
  role: string;
  content: string;
  meta?: unknown;
  ts: number;
}

/// `get_conversation` result: info + messages (ascending).
export interface ConversationDetail {
  info: ConversationSummary;
  messages: StoredChatMessage[];
}

// ---------------------------------------------------------------------------
// Database Automation Scripts & Lifecycle Hooks
// ---------------------------------------------------------------------------

export type ScriptType = "shell" | "webhook" | "python" | "javascript";

export interface DbScript {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  script_type: ScriptType;
  content: string;
  timeout_secs: number;
  env_vars: string;
  bound_conn_ids: string[];
  trigger_on_error: boolean;
  error_pattern: string;
  auto_retry_query: boolean;
  created: number;
  updated: number;
}

export interface DbScriptInput {
  id?: string;
  name: string;
  description?: string;
  enabled?: boolean;
  script_type?: string;
  content?: string;
  timeout_secs?: number;
  env_vars?: string;
  bound_conn_ids?: string[];
  trigger_on_error?: boolean;
  error_pattern?: string;
  auto_retry_query?: boolean;
}

export interface ScriptExecResult {
  success: boolean;
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
  updated_credentials: boolean;
  update_message?: string | null;
}


/// Cross-conversation reference (@-mention, docs/chat-conversation-design.md
/// §6). `scope` is "session" (whole conversation tail) or "message" (one
/// stored message); `message_id` present only for the latter.
export interface ConversationRef {
  conv_id: string;
  scope: "session" | "message";
  message_id: string | null;
}

/// UI-side pending @-mention card (not on the wire): carries display info so
/// the chip can show title + preview without a lookup.
export interface ConvRefCard extends ConversationRef {
  title: string;
  preview: string;
}

export interface AssistantDbBinding {
  conn_id: string;
  database?: string | null;
}

// ---------------------------------------------------------------------------
// Observability Traces (ADR-AI-7)
// ---------------------------------------------------------------------------

export type TerminateReason =
  | "completed"
  | "tool-budget-exhausted"
  | "cancelled"
  | "timeout"
  | "errored";

export interface StepTraceDto {
  iter: number;
  role?: string | null;
  tool: string;
  connection?: string | null;
  query_preview?: string | null;
  summary?: string | null;
  args_hash: number;
  start_offset_ms?: number;
  cost_ms: number;
  result_len: number;
  guarded?: string | null;
}

export interface GenerationTraceDto {
  name: string;
  model: string;
  start_offset_ms: number;
  cost_ms: number;
  usage?: TokenUsage | null;
  input_preview?: string | null;
  output_preview?: string | null;
}

export interface TurnTraceDto {
  turn_id: string;
  conv_id?: string | null;
  user_query?: string | null;
  plan?: string[];
  planning_cost_ms?: number | null;
  synthesis_cost_ms?: number | null;
  created_at?: number;
  role: string;
  steps: StepTraceDto[];
  generations?: GenerationTraceDto[];
  terminate: TerminateReason;
  llm_rounds: number;
  total_ms: number;
  usage?: TokenUsage | null;
  redundant_calls?: string[];
}

/// Chat 事件统一信封（super-agent P2 并行任务）：前端按 conv_id 路由——
/// 当前打开的会话流式渲染，后台会话只更新任务状态。
export interface TurnEventEnvelope<T> {
  turn_id: string;
  conv_id: string | null;
  data: T;
}

/// `chat-done` 终态载荷：status ∈ done | failed | cancelled。
export interface TurnEndPayload {
  turn_id: string;
  conv_id: string | null;
  status: string;
  error: string | null;
}

/// 一次 Agent 轮次作为持久任务实体（任务面板数据源）。
/// status ∈ working | awaiting_confirm | done | failed | cancelled | interrupted。
export interface AgentTaskDto {
  id: string;
  conv_id: string | null;
  title: string;
  user_query: string;
  status: string;
  result: string;
  error: string | null;
  created: number;
  updated: number;
  finished: number | null;
}

/// 数据助手 (Data Assistant)
export interface DataAssistant {
  id: string;
  name: string;
  avatar?: string | null;
  description: string;
  system_prompt: string;
  bound_databases: AssistantDbBinding[];
  bound_knowledge_base_ids: string[];
  created: number;
  updated: number;
}

export interface DataAssistantInput {
  id?: string;
  name: string;
  avatar?: string | null;
  description: string;
  system_prompt: string;
  bound_databases: AssistantDbBinding[];
  bound_knowledge_base_ids: string[];
}

export interface MemoryStats {
  resident_bytes: number;
  resident_mb: number;
}

export interface CleanCacheResult {
  before_mb: number;
  after_mb: number;
  freed_mb: number;
}

/// Git 加密备份与同步配置 (#GitSync)
export interface GitSyncConfigDto {
  git_url: string;
  has_key: boolean;
  sync_connections: boolean;
  sync_models: boolean;
  sync_snippets: boolean;
  sync_history: boolean;
  last_backup_time: number | null;
  last_restore_time: number | null;
  last_status: string | null;
}

export interface GitSyncConfigInput {
  git_url: string;
  encryption_key?: string;
  sync_connections: boolean;
  sync_models: boolean;
  sync_snippets: boolean;
  sync_history: boolean;
}

export interface SyncResultDto {
  success: boolean;
  message: string;
  timestamp: number;
  connections_count: number;
  models_count: number;
  snippets_count: number;
  history_count: number;
}

export interface BackupVersionDto {
  hash: string;
  short_hash: string;
  timestamp: number;
  message: string;
  app_version: string | null;
  included_items: string[];
}

export interface GroupedConnOption {
  label: string;
  conns: ConnSummary[];
}

export function buildGroupedConnOptions(
  tree: TreeModel,
  allConns: ConnSummary[]
): GroupedConnOption[] {
  const groups: GroupedConnOption[] = [];
  const groupedIds = new Set<string>();

  for (const env of tree.environments) {
    for (const g of env.groups) {
      const conns = g.connections;
      if (conns.length > 0) {
        for (const c of conns) {
          groupedIds.add(c.id);
        }
        const label =
          env.name === g.name || g.name === "默认分组"
            ? `🌐 ${env.name}`
            : `🌐 ${env.name} · 📁 ${g.name}`;
        groups.push({ label, conns });
      }
    }
  }

  const ungrouped = allConns.filter((c) => !groupedIds.has(c.id));
  if (ungrouped.length > 0) {
    groups.push({ label: "📁 未分组连接", conns: ungrouped });
  }

  return groups;
}



