//! Worker roles for the multi-agent (Path C) topology.
//!
//! An Orchestrator plans a complex task, then delegates each plan step to a
//! *worker* — a narrowly-scoped agent carrying a role-specific system prompt
//! and (in future) a scoped tool subset. Each worker runs its own ReAct loop
//! in an isolated context window, so a long multi-step task never pollutes a
//! single conversation with thousands of tokens of intermediate tool output.
//!
//! Today both worker roles share the same tool set; the only difference is the
//! system prompt's framing and the emitted `[Explorer]` / `[Executor]` label
//! the UI shows. The registry split is deliberately wired but left open for
//! when we add write/optimize tools that only some roles should hold.

use crate::llm::tools::ToolScope;

/// The role an `Agent` plays in a turn.
///
/// `Orchestrator` is the default (single-agent) role; `Explorer` and
/// `Executor` are the delegated workers spun up by a complex-task turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerKind {
    Orchestrator,
    Explorer,
    Executor,
}

impl WorkerKind {
    /// Short label shown to the user in streamed output, e.g. `[Explorer]`.
    pub fn label(&self) -> &'static str {
        match self {
            WorkerKind::Orchestrator => "Orchestrator",
            WorkerKind::Explorer => "Explorer",
            WorkerKind::Executor => "Executor",
        }
    }

    /// The capability ceiling for this role. Explorer is read-only because
    /// its whole job is discovery — it must never mutate the database it is
    /// exploring, no matter what the plan asked for.
    pub fn scope(self) -> ToolScope {
        match self {
            WorkerKind::Orchestrator => ToolScope::Full,
            WorkerKind::Explorer => ToolScope::ReadOnly,
            WorkerKind::Executor => ToolScope::Full,
        }
    }

    /// Role-specific prefix appended to the shared system prompt. Empty for the
    /// Orchestrator because it uses the standard single-agent prompt.
    pub fn system_prefix(&self) -> &'static str {
        match self {
            WorkerKind::Orchestrator => "",
            WorkerKind::Explorer => "\
你是本次任务的「探索者」(Explorer)。你的职责是只读地摸清数据库结构和数据规模：\
列出表、查看表结构、采样少量数据、统计行数。\
【硬性限制】你的工具集是只读的——你无法执行任何写操作。若步骤需要修改数据，\
请把该发现作为结论交回，由执行者（Executor）完成，你不要尝试写入。\n",
            WorkerKind::Executor => "\
你是本次任务的「执行者」(Executor)。你严格按照 Orchestrator 给定的计划步骤执行查询取数。\
只使用 execute_query 工具；优先只读查询。不要偏离计划，不要臆造表名或列名。\
把查询结果清晰地整理出来。\n",
        }
    }
}

/// 步骤文本是否包含写意图或破坏性操作意图。
/// 用于防止关键词扫描将写步骤误判为只读 Explorer，导致任务被硬拦截卡死。
pub fn step_looks_mutating(step: &str) -> bool {
    const MUTATING: &[&str] = &[
        "插入", "新增", "写入", "更新", "删除", "清空", "修改", "建表",
        "创建表", "改表", "建索引", "批量写", "导入", "导出到",
        "insert", "update", "delete", "create table", "alter", "drop", "truncate",
    ];
    let lower = step.to_lowercase();
    MUTATING.iter().any(|w| step.contains(w) || lower.contains(w))
}

/// Cheap, zero-LLM heuristic: does this plan step need exploration (read-only
/// discovery) or execution (actually fetching/computing the answer)?
///
/// 具备写意图纠偏：只要步骤包含写操作词汇，一律归为 Executor。
pub fn classify_step(step: &str) -> WorkerKind {
    if step_looks_mutating(step) {
        return WorkerKind::Executor;
    }
    const EXPLORE_WORDS: &[&str] = &[
        "探索", "探查", "了解", "查看", "结构", "规模", "列出", "列举", "采样",
        "确认", "摸清", "有哪些", "是什么", "统计行数", "检查",
    ];
    if EXPLORE_WORDS.iter().any(|w| step.contains(w)) {
        return WorkerKind::Explorer;
    }
    let s = step.to_lowercase();
    if s.contains("show") || s.contains("describe") {
        return WorkerKind::Explorer;
    }
    WorkerKind::Executor
}

/// Worker 结构化收尾状态（借鉴 super-agent 的 Worker Report 纪律的精简版）。
/// Worker 在输出末尾以 `[状态:done]` / `[状态:blocked 原因]` /
/// `[状态:failed 原因]` 单独一行收尾；Orchestrator 合并结果时据此区分
/// 「真的完成」与「带着缺口交回」，避免未完成步骤被无声混进综合结论。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerStatus {
    Done,
    Blocked,
    Failed,
}

impl WorkerStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            WorkerStatus::Done => "done",
            WorkerStatus::Blocked => "blocked",
            WorkerStatus::Failed => "failed",
        }
    }
}

/// 从 Worker 输出中解析最后一行 `[状态:…]` 收尾行，返回
/// `(状态+原因, 剥离状态行后的正文)`。没有合法状态行时返回 `(None, 原文)`，
/// 此时调用方按 Done 兜底（老提示词/模型漏写不应导致结果丢失）。
pub fn split_worker_status(result: &str) -> (Option<(WorkerStatus, &str)>, &str) {
    let marker = "[状态:";
    let Some(pos) = result.rfind(marker) else {
        return (None, result);
    };
    let after = &result[pos + marker.len()..];
    let Some(end) = after.find(']') else {
        return (None, result);
    };
    let inner = after[..end].trim();
    let (status, reason) = match inner.find(char::is_whitespace) {
        Some(sp) => (inner[..sp].trim(), inner[sp..].trim()),
        None => (inner, ""),
    };
    let parsed = match status.to_ascii_lowercase().as_str() {
        "done" => Some(WorkerStatus::Done),
        "blocked" => Some(WorkerStatus::Blocked),
        "failed" => Some(WorkerStatus::Failed),
        _ => None,
    };
    let Some(st) = parsed else {
        return (None, result);
    };
    // 剥离状态行本身：去掉它及紧随其后的换行，保留正文给下游步骤与综合。
    let line_start = result[..pos].trim_end().len();
    let mut body = &result[..line_start];
    if let Some(stripped) = body.strip_suffix('\n') {
        body = stripped;
    }
    (Some((st, reason)), body.trim_end())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explorer_scope_is_read_only_and_executor_is_full() {
        assert_eq!(WorkerKind::Explorer.scope(), ToolScope::ReadOnly);
        assert_eq!(WorkerKind::Executor.scope(), ToolScope::Full);
        assert_eq!(WorkerKind::Orchestrator.scope(), ToolScope::Full);
    }

    #[test]
    fn step_looks_mutating_detects_writes() {
        assert!(step_looks_mutating("往 test 表插入一条记录"));
        assert!(step_looks_mutating("更新用户状态为禁用"));
        assert!(step_looks_mutating("DELETE FROM logs WHERE id > 100"));
        assert!(!step_looks_mutating("查看 test 表结构"));
        assert!(!step_looks_mutating("统计订单表总行数"));
    }

    #[test]
    fn classify_step_respects_mutating_override() {
        // 即便包含"检查"，但如果同时包含"删除"，必须归为 Executor
        assert_eq!(
            classify_step("检查并删除无效测试数据"),
            WorkerKind::Executor
        );
        assert_eq!(
            classify_step("查看用户表字段结构"),
            WorkerKind::Explorer
        );
    }

    #[test]
    fn split_worker_status_parses_all_three_states() {
        let (s, body) = split_worker_status("订单表共 12 万行\n[状态:done]");
        assert_eq!(s, Some((WorkerStatus::Done, "")));
        assert_eq!(body, "订单表共 12 万行");

        let (s, _) = split_worker_status("需要用户授权\n[状态:blocked 缺少写权限]");
        assert_eq!(s, Some((WorkerStatus::Blocked, "缺少写权限")));

        let (s, _) = split_worker_status("[状态:failed  连接超时]");
        assert_eq!(s, Some((WorkerStatus::Failed, "连接超时")));
    }

    #[test]
    fn split_worker_status_takes_last_marker_and_tolerates_absence() {
        // 多个标记取最后一个；正文保留第一个
        let (s, body) = split_worker_status("[状态:done]\n中间结论\n[状态:blocked 还差统计]");
        assert_eq!(s, Some((WorkerStatus::Blocked, "还差统计")));
        assert!(body.contains("中间结论"));

        let (s, body) = split_worker_status("没有状态行的普通输出");
        assert_eq!(s, None);
        assert_eq!(body, "没有状态行的普通输出");

        // 非法状态词不当状态行处理
        let (s, _) = split_worker_status("[状态:maybe]");
        assert_eq!(s, None);
    }
}
