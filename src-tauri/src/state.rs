use chatquery::config::LlmConfig;
use chatquery::db::connection::ConnectionStore;
use chatquery::db::mysql::Schema;
use chatquery::llm::control::TurnControl;
use chatquery::mcp::host::McpHostManager;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

/// Shared application state managed by Tauri.
///
/// `ConnectionStore` owns the encrypted SQLite store; the schema cache is a
/// bounded per-connection map (ADR-006: we only keep what the user has
/// actually opened). `mcp` is optional and lazily spawns child processes.
pub struct AppState {
    pub store: Arc<Mutex<ConnectionStore>>,
    pub schema_cache: Mutex<HashMap<String, Schema>>,
    /// LLM config is now mutable at runtime (settings page can change vendor /
    /// key / model without a restart) — hence behind a Mutex. Loaded from the
    /// encrypted config file at startup, falling back to env vars.
    pub llm: Mutex<LlmConfig>,
    pub mcp: Option<Arc<McpHostManager>>,
    /// In-flight LLM turns, keyed by turn id (ADR-AI-4). A turn registers on
    /// start and removes itself when the stream closes, so `cancel_turn` and
    /// `resolve_confirm` can reach a run that is already underway. Bounded by
    /// concurrency, not time — entries never outlive their turn.
    pub turns: Mutex<HashMap<String, TurnControl>>,
    /// 每个会话（conv_id）当前进行中的 turn_id（super-agent P2 并行任务模型）：
    /// 同一会话一次一个任务、跨会话并行。turn 结束时由事件桥按值匹配移除，
    /// 避免误删接棒的新任务。
    pub conv_turns: Mutex<HashMap<String, String>>,
    /// 全局并行任务上限（super-agent WorkerSlots 的桌面版）。acquire 失败
    /// 直接拒绝新任务而不是排队——桌面场景用户需要立刻知道忙不过来。
    /// `Arc` 使命令层可以 clone 后 `try_acquire_owned`。
    pub turn_slots: Arc<tokio::sync::Semaphore>,
}
