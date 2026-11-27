use crate::config::LlmConfig;
use crate::db::connection::{ConnectionConfig, DbType};
use crate::db::mysql;
use crate::error::Result;
use crate::llm::client::{stream_chat, ToolCall};
use crate::llm::control::TurnControl;
use crate::llm::memory::SessionMemory;
use crate::llm::planner::{needs_planning, plan_task, PlanStep};
use crate::llm::policy::{check_statement, PolicyDecision};
use crate::llm::tools::{build_registry, resolve_conn, ToolContext, ToolRegistry, ToolScope};
use crate::llm::trace::{detect_redundant, hash_str};
use crate::llm::worker::{classify_step, split_worker_status, WorkerKind, WorkerStatus};
use crate::llm::{
    AuditEvent, AuditSink, GenerationTrace, KbLoader, MemoryLoader, MemorySaver, StepTrace,
    TerminateReason, TraceSink, TurnTrace,
};
use crate::mcp::host::McpHostManager;
use crate::model::{
    BackendMsg, ChatMessage, ChatRole, ConfirmRequest, ConversationRef, SqlReference, TokenUsage,
    ToolCallBrief,
};
use futures::future::join_all;
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::mpsc::UnboundedSender;

/// Bound the tool-call round trips so a misbehaving model can't loop forever.
/// 默认放宽至 30 次，支持环境变量 `CHATQUERY_MAX_TOOL_ITERS` 自由指定（如设为 50 或更多），
/// 充分满足大型企业数据库中树状层级递归、多级表结构排查、字典代码对照与多阶段 SQL 验证的深度分析需求。
fn get_max_tool_iters() -> usize {
    std::env::var("CHATQUERY_MAX_TOOL_ITERS")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(30)
}

/// How long a write confirmation waits for the user before it self-refuses.
const CONFIRM_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(300);

/// Upper bound on a single turn's wall-clock time (ADR-AI-4 决策2). A stuck
/// stream or runaway worker drops the future instead of wedging the turn.
const TURN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(300);

/// Accumulate token usage across streaming calls; `None` means the provider
/// didn't report usage for that call, so the running total is left unchanged.
fn add_usage(a: TokenUsage, b: Option<TokenUsage>) -> TokenUsage {
    match b {
        Some(b) => TokenUsage {
            prompt_tokens: a.prompt_tokens + b.prompt_tokens,
            completion_tokens: a.completion_tokens + b.completion_tokens,
            total_tokens: a.total_tokens + b.total_tokens,
            cached_tokens: a.cached_tokens + b.cached_tokens,
        },
        None => a,
    }
}

/// A single agent: owns its tool registry, working memory, and (in the
/// multi-agent topology) a `role`. The chat uses one `Agent` for a simple
/// task; a complex task is handled by an Orchestrator that spawns Explorer /
/// Executor workers — each a fresh `Agent` with its own context window and a
/// role-scoped system prompt.
pub struct Agent {
    cfg: LlmConfig,
    conns: Vec<ConnectionConfig>,
    mcp: Option<Arc<McpHostManager>>,
    registry: ToolRegistry,
    memory: SessionMemory,
    role: WorkerKind,
    /// Side channel for cancellation and write-confirmation (ADR-AI-4).
    /// Shared by the orchestrator and every worker it spawns, so cancelling
    /// the turn stops the whole tree.
    ctl: TurnControl,
    /// Injected knowledge-base loader (ADR-AI-6). Lets the agent read docs
    /// bound to the active connection/db without depending on the store.
    kb: KbLoader,
    /// Injected memory loader. Reads persistent memories bound to (conn_id, db).
    mem_loader: MemoryLoader,
    /// Injected memory saver. Persists a learned memory rule to the store.
    mem_saver: MemorySaver,
    /// Audit sink for write-operation guardrail events (ADR-AI-1 决策3).
    audit: AuditSink,
    /// 结构化每轮执行记录 sink
    trace: TraceSink,
    /// 跨 Orchestrator 与子 Worker 共享的已执行步骤收集器
    trace_steps: Arc<std::sync::Mutex<Vec<StepTrace>>>,
    /// 跨 Orchestrator 与子 Worker 共享的 LLM Generation 调用收集器
    trace_generations: Arc<std::sync::Mutex<Vec<GenerationTrace>>>,
    /// 跨 Orchestrator 与子 Worker 共享的 LLM 往返总轮数计数器
    llm_rounds: Arc<std::sync::atomic::AtomicUsize>,
    /// 本轮规划生成的任务计划步骤（若有）
    plan_desc: Arc<std::sync::Mutex<Vec<String>>>,
    /// 本轮任务的起始时间点（用于计算各步骤相对时间偏移）
    turn_started: std::time::Instant,
    /// 规划阶段耗时（毫秒）
    planning_cost_ms: Arc<std::sync::atomic::AtomicU64>,
    /// 综合分析阶段耗时（毫秒）
    synthesis_cost_ms: Arc<std::sync::atomic::AtomicU64>,
    /// 是否由于达到工具迭代预算上限而触发了强制总结
    tool_budget_exhausted: bool,
    /// Cumulative token usage for the turn (ADR-AI-4 决策3).
    usage: TokenUsage,
    /// 数据助手上下文（若本轮激活了数据助手）
    pub assistant: Option<AssistantContext>,
}

#[derive(Debug, Clone, Default)]
pub struct AssistantContext {
    pub id: String,
    pub name: String,
    pub system_prompt: String,
    pub bound_databases: Vec<crate::model::AssistantDbBinding>,
    pub bound_kb_docs: Vec<(String, String)>,
}

impl Agent {
    /// Build the default (single-agent / Orchestrator) agent for a turn.
    pub async fn build(
        cfg: LlmConfig,
        conns: Vec<ConnectionConfig>,
        mcp: Option<Arc<McpHostManager>>,
        conn_id: &str,
        db: Option<&str>,
        ctl: TurnControl,
        kb: KbLoader,
        mem_loader: MemoryLoader,
        mem_saver: MemorySaver,
        audit: AuditSink,
        assistant: Option<AssistantContext>,
        trace: TraceSink,
        trace_steps: Arc<std::sync::Mutex<Vec<StepTrace>>>,
        trace_generations: Arc<std::sync::Mutex<Vec<GenerationTrace>>>,
        llm_rounds: Arc<std::sync::atomic::AtomicUsize>,
        plan_desc: Arc<std::sync::Mutex<Vec<String>>>,
        turn_started: std::time::Instant,
        planning_cost_ms: Arc<std::sync::atomic::AtomicU64>,
        synthesis_cost_ms: Arc<std::sync::atomic::AtomicU64>,
    ) -> Self {
        let registry = build_registry(mcp.as_deref(), ToolScope::Full).await;
        let memory = SessionMemory::new(Some(conn_id.to_string()), db.map(|s| s.to_string()));
        Self {
            cfg,
            conns,
            mcp,
            registry,
            memory,
            role: WorkerKind::Orchestrator,
            ctl,
            kb,
            mem_loader,
            mem_saver,
            audit,
            trace,
            trace_steps,
            trace_generations,
            llm_rounds,
            plan_desc,
            turn_started,
            planning_cost_ms,
            synthesis_cost_ms,
            tool_budget_exhausted: false,
            usage: TokenUsage::default(),
            assistant,
        }
    }

    /// Build a delegated worker with a specific role.
    pub async fn build_worker(
        role: WorkerKind,
        cfg: LlmConfig,
        conns: Vec<ConnectionConfig>,
        mcp: Option<Arc<McpHostManager>>,
        conn_id: &str,
        db: Option<&str>,
        ctl: TurnControl,
        kb: KbLoader,
        mem_loader: MemoryLoader,
        mem_saver: MemorySaver,
        audit: AuditSink,
        trace: TraceSink,
        trace_steps: Arc<std::sync::Mutex<Vec<StepTrace>>>,
        trace_generations: Arc<std::sync::Mutex<Vec<GenerationTrace>>>,
        llm_rounds: Arc<std::sync::atomic::AtomicUsize>,
        plan_desc: Arc<std::sync::Mutex<Vec<String>>>,
        turn_started: std::time::Instant,
        planning_cost_ms: Arc<std::sync::atomic::AtomicU64>,
        synthesis_cost_ms: Arc<std::sync::atomic::AtomicU64>,
    ) -> Self {
        let registry = build_registry(mcp.as_deref(), role.scope()).await;
        let memory = SessionMemory::new(Some(conn_id.to_string()), db.map(|s| s.to_string()));
        Self {
            cfg,
            conns,
            mcp,
            registry,
            memory,
            role,
            ctl,
            kb,
            mem_loader,
            mem_saver,
            audit,
            trace,
            trace_steps,
            trace_generations,
            llm_rounds,
            plan_desc,
            turn_started,
            planning_cost_ms,
            synthesis_cost_ms,
            tool_budget_exhausted: false,
            usage: TokenUsage::default(),
            assistant: None,
        }
    }

    pub async fn run(
        &mut self,
        history: &[ChatMessage],
        refs: &[SqlReference],
        conv_ctx: Option<&str>,
        tx: &UnboundedSender<BackendMsg>,
    ) -> Result<()> {
        // 复杂度路由：复杂任务走多智能体（Orchestrator 规划 → 委派 Worker →
        // 综合）；简单任务零额外开销，直接单 ReAct 循环。
        let last_user = history
            .iter()
            .rev()
            .find(|m| m.role == ChatRole::User)
            .map(|m| m.content.clone())
            .unwrap_or_default();

        // 自动识别用户纠错与负面指责语气，提炼并沉淀为关联当前库/连接的长期记忆
        if let Some(signal) = crate::llm::memory::detect_user_correction(&last_user, history) {
            let conn_id_str = self.memory.current_conn.clone().unwrap_or_default();
            if !conn_id_str.is_empty() {
                let db_str = self.memory.current_db.clone();
                let prior_ast = history
                    .iter()
                    .rev()
                    .find(|m| m.role == ChatRole::Assistant)
                    .map(|m| m.content.as_str());

                // 优先尝试大模型智能提炼精简硬规则
                let distilled = crate::llm::memory::distill_correction_rule(
                    &self.cfg,
                    &signal.user_raw,
                    prior_ast,
                )
                .await;
                // 只有当大模型明确提炼出具备业务价值的陈述句规则时才沉淀；
                // 若大模型判定输入纯属一次性追问、反问或情绪宣泄（返回 None/NONE），
                // 严禁将口语化问句（如“不是，我原来的时限条件呢”）强行作为永久业务规则存入数据库！
                // 仅当启发式规则命中高确定性模式（如字段替换或明确排除项）时才允许保底。
                let final_rule = distilled.or_else(|| {
                    if let Some(cand) = signal.rule_candidate {
                        if cand.starts_with("使用「") || cand.starts_with("查询与处理时，必须排除") {
                            return Some(cand);
                        }
                    }
                    None
                });

                if let Some(rule) = final_rule {
                    let source = if signal.is_harsh {
                        "harsh_correction"
                    } else {
                        "correction"
                    };
                    (self.mem_saver)(
                        &conn_id_str,
                        db_str.as_deref(),
                        &rule,
                        source,
                        &signal.user_raw,
                    );
                    let _ = tx.send(BackendMsg::ChatTool(format!("🧠 已记住：{}", rule)));
                }
            }
        }

        // Editor SQL the user attached to this turn, plus the cross-conversation
        // background block (@-mentions). Rendered once and folded into the
        // *last user message* rather than the system prompt: they are per-turn
        // evidence, and recency is what keeps the model from reasoning about
        // SQL that scrolled out of the conversation.
        let refs_block = render_refs(refs, &self.conns);
        let block = merge_blocks(refs_block.as_deref(), conv_ctx);
        // The planning heuristic sees the user's own words only — a 40-line
        // pasted statement would otherwise make "解释这段 SQL" look like a
        // multi-step research task and buy the user a needless plan + workers.
        let planning_seed = last_user.clone();
        let last_user = prepend_refs(&last_user, block.as_deref());

        if !needs_planning(&planning_seed, history.len()) {
            let system = build_system_prompt(&self.conns, &self.memory, None, &self.kb, &self.mem_loader, self.assistant.as_ref()).await;
            // Lift prior assistant conclusions into the system prompt so the
            // model can see them as *established facts* instead of just one
            // entry in a long message log. Without this, a multi-turn
            // conversation drifts: the model re-runs the same exploration,
            // picks a different connection/library, and contradicts its own
            // earlier statement. The history below still carries the full
            // user/assistant alternation — this block is a prompt-level hint
            // on top of that. 2026-08-17.
            let system = inject_prior_assistant(&system, history);
            let mut messages = Vec::new();
            if !system.is_empty() {
                messages.push(ChatMessage::system(system));
            }
            messages.extend(history.iter().cloned());
            attach_refs_to_last_user(&mut messages, block.as_deref());
            self.react(messages, tx).await?;
            return Ok(());
        }

        // 复杂任务：先规划（失败则安全降级为直接 ReAct）。规划输入带上引用的
        // SQL 与对话历史——否则规划器脱离上下文只能规划出盲目探测步骤。
        self.llm_rounds.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let plan_start = std::time::Instant::now();
        let plan: Vec<PlanStep> = match plan_task(&self.cfg, &last_user, history, &self.conns, &self.memory, &self.kb).await {
            Ok(steps) if !steps.is_empty() => {
                let p_cost = plan_start.elapsed().as_millis() as u64;
                self.planning_cost_ms.store(p_cost, std::sync::atomic::Ordering::SeqCst);
                self.trace_generations.lock().unwrap().push(GenerationTrace {
                    name: "Task Planning".to_string(),
                    model: self.cfg.model.clone(),
                    start_offset_ms: 0,
                    cost_ms: p_cost,
                    usage: None,
                    input_preview: Some(format!("用户任务规划: {}", last_user)),
                    output_preview: Some(steps.iter().map(|s| s.description.as_str()).collect::<Vec<_>>().join("\n")),
                });
                steps
            }
            _ => {
                let p_cost = plan_start.elapsed().as_millis() as u64;
                self.planning_cost_ms.store(p_cost, std::sync::atomic::Ordering::SeqCst);
                let system = build_system_prompt(&self.conns, &self.memory, None, &self.kb, &self.mem_loader, self.assistant.as_ref()).await;
                let system = inject_prior_assistant(&system, history);
                let mut messages = Vec::new();
                if !system.is_empty() {
                    messages.push(ChatMessage::system(system));
                }
                messages.extend(history.iter().cloned());
                attach_refs_to_last_user(&mut messages, block.as_deref());
                self.react(messages, tx).await?;
                return Ok(());
            }
        };

        // Format plan descriptions with stage labels if there are multiple stages
        let has_multiple_stages = plan.iter().any(|s| s.stage > 1);
        let plan_desc: Vec<String> = plan
            .iter()
            .map(|s| {
                if has_multiple_stages {
                    format!("[阶段 {}] {}", s.stage, s.description)
                } else {
                    s.description.clone()
                }
            })
            .collect();

        // The plan travels as its own structured event, not as prose in the
        // token stream — the UI renders it as a distinct card so it reads as
        // "what I'm about to do", not as part of the answer.
        let _ = tx.send(BackendMsg::ChatPlan(plan_desc.clone()));
        *self.plan_desc.lock().unwrap() = plan_desc.clone();

        // Group steps by stage for stage-based concurrent execution
        let mut stages: std::collections::BTreeMap<usize, Vec<PlanStep>> = std::collections::BTreeMap::new();
        for step in plan {
            stages.entry(step.stage).or_default().push(step);
        }

        let conn_id = self.memory.current_conn.clone().unwrap_or_default();
        let mut shared_context = String::new();

        for (_stage_num, steps) in stages {
            if self.ctl.is_cancelled() {
                return Ok(());
            }

            if steps.len() == 1 {
                let step = &steps[0];
                let role = classify_step(&step.description);
                let _ = tx.send(BackendMsg::ChatTool(format!("正在执行步骤 {}: {}", step.index, step.description)));
                let mut worker = Agent::build_worker(
                    role,
                    self.cfg.clone(),
                    self.conns.clone(),
                    self.mcp.clone(),
                    &conn_id,
                    self.memory.current_db.as_deref(),
                    self.ctl.clone(),
                    self.kb.clone(),
                    self.mem_loader.clone(),
                    self.mem_saver.clone(),
                    self.audit.clone(),
                    self.trace.clone(),
                    self.trace_steps.clone(),
                    self.trace_generations.clone(),
                    self.llm_rounds.clone(),
                    self.plan_desc.clone(),
                    self.turn_started,
                    self.planning_cost_ms.clone(),
                    self.synthesis_cost_ms.clone(),
                ).await;
                let wsys = build_worker_system(
                    role,
                    &self.conns,
                    &self.memory,
                    &plan_desc,
                    step.index,
                    &step.description,
                    &shared_context,
                    &self.kb,
                    &self.mem_loader,
                    history,
                ).await;
                let mut wmsg = Vec::new();
                if !wsys.is_empty() {
                    wmsg.push(ChatMessage::system(wsys));
                }
                wmsg.push(ChatMessage::user(&last_user));
                let wres = worker.react(wmsg, tx).await;
                if worker.usage.total_tokens > 0 {
                    self.usage = add_usage(self.usage, Some(worker.usage));
                }
                if let Some(result) = wres? {
                    let (st, body) = split_worker_status(&result);
                    let _ = tx.send(BackendMsg::ChatTool(step_status_notice(
                        step.index,
                        role.label(),
                        st,
                    )));
                    shared_context.push_str(&format!(
                        "步骤 {}（{}{}）：{}\n\n",
                        step.index,
                        role.label(),
                        step_status_suffix(st),
                        body
                    ));
                    let note: String = result.chars().take(80).collect();
                    self.memory.note_result(&format!("{}: {}", role.label(), note));
                }
            } else {
                // 并发执行同阶段无依赖任务（受 Semaphore(3) 限流保护，兼顾并发与 API 限速）
                let _ = tx.send(BackendMsg::ChatTool(format!(
                    "正在并行执行阶段 {}（共 {} 个步骤）…",
                    _stage_num,
                    steps.len()
                )));
                let sem = Arc::new(tokio::sync::Semaphore::new(3));
                let mut join_set = tokio::task::JoinSet::new();
                let history_vec = history.to_vec();

                for step in steps {
                    let sem = Arc::clone(&sem);
                    let cfg = self.cfg.clone();
                    let conns = self.conns.clone();
                    let mcp = self.mcp.clone();
                    let conn_id = conn_id.clone();
                    let current_db = self.memory.current_db.clone();
                    let ctl = self.ctl.clone();
                    let kb = self.kb.clone();
                    let mem_loader = self.mem_loader.clone();
                    let mem_saver = self.mem_saver.clone();
                    let audit = self.audit.clone();
                    let trace = self.trace.clone();
                    let trace_steps = self.trace_steps.clone();
                    let trace_generations = self.trace_generations.clone();
                    let llm_rounds = self.llm_rounds.clone();
                    let agent_plan_desc = self.plan_desc.clone();
                    let turn_started = self.turn_started;
                    let planning_cost_ms = self.planning_cost_ms.clone();
                    let synthesis_cost_ms = self.synthesis_cost_ms.clone();
                    let plan_desc = plan_desc.clone();
                    let shared_ctx = shared_context.clone();
                    let last_user_clone = last_user.clone();
                    let memory_clone = self.memory.clone();
                    let tx_clone = tx.clone();
                    let history_clone = history_vec.clone();

                    join_set.spawn(async move {
                        let _permit = sem.acquire().await.ok();
                        if ctl.is_cancelled() {
                            return (step, None, TokenUsage::default());
                        }
                        let role = classify_step(&step.description);
                        let _ = tx_clone.send(BackendMsg::ChatTool(format!(
                            "正在执行步骤 {}: {}",
                            step.index, step.description
                        )));
                        let mut worker = Agent::build_worker(
                            role,
                            cfg,
                            conns.clone(),
                            mcp,
                            &conn_id,
                            current_db.as_deref(),
                            ctl.clone(),
                            kb.clone(),
                            mem_loader.clone(),
                            mem_saver.clone(),
                            audit,
                            trace,
                            trace_steps,
                            trace_generations,
                            llm_rounds,
                            agent_plan_desc,
                            turn_started,
                            planning_cost_ms,
                            synthesis_cost_ms,
                        ).await;
                        let wsys = build_worker_system(
                            role,
                            &conns,
                            &memory_clone,
                            &plan_desc,
                            step.index,
                            &step.description,
                            &shared_ctx,
                            &kb,
                            &mem_loader,
                            &history_clone,
                        ).await;
                        let mut wmsg = Vec::new();
                        if !wsys.is_empty() {
                            wmsg.push(ChatMessage::system(wsys));
                        }
                        wmsg.push(ChatMessage::user(&last_user_clone));
                        let wres = worker.react(wmsg, &tx_clone).await;
                        let usage = worker.usage;
                        let res_text = wres.ok().flatten();
                        if let Some(t) = res_text.as_deref() {
                            let (st, _) = split_worker_status(t);
                            let _ = tx_clone.send(BackendMsg::ChatTool(step_status_notice(
                                step.index,
                                role.label(),
                                st,
                            )));
                        }
                        (step, res_text, usage)
                    });
                }

                let mut stage_results = Vec::new();
                while let Some(res) = join_set.join_next().await {
                    if let Ok((step, res_text, usage)) = res {
                        if usage.total_tokens > 0 {
                            self.usage = add_usage(self.usage, Some(usage));
                        }
                        if let Some(r) = res_text {
                            stage_results.push((step, r));
                        }
                    }
                }

                // 排序保证各步骤结果按 index 升序确定性汇入上下文
                stage_results.sort_by_key(|(s, _)| s.index);
                for (step, result) in stage_results {
                    let role = classify_step(&step.description);
                    let (st, body) = split_worker_status(&result);
                    shared_context.push_str(&format!(
                        "步骤 {}（{}{}）：{}\n\n",
                        step.index,
                        role.label(),
                        step_status_suffix(st),
                        body
                    ));
                    let note: String = result.chars().take(80).collect();
                    self.memory.note_result(&format!("{}: {}", role.label(), note));
                }
            }
        }

        if self.ctl.is_cancelled() {
            return Ok(());
        }
        // Orchestrator 综合所有 Worker 的结果，给用户一个面向结论的回答。
        let _ = tx.send(BackendMsg::ChatTool("正在综合分析所有步骤结果，整理最终回答…".to_string()));
        let syn_start = std::time::Instant::now();
        if let Some(u) = self.synthesize(&last_user, &plan_desc, &shared_context, tx).await? {
            self.usage = add_usage(self.usage, Some(u));
        }
        self.synthesis_cost_ms.store(syn_start.elapsed().as_millis() as u64, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    }

    /// Generic ReAct loop. Given messages that already include the system
    /// prompt and any history/tool results, stream LLM turns until the model
    /// stops calling tools. Returns the final assistant text (used by the
    /// Orchestrator to collect worker output).
    async fn react(
        &mut self,
        mut messages: Vec<ChatMessage>,
        tx: &UnboundedSender<BackendMsg>,
    ) -> Result<Option<String>> {
        let mut last_assistant: Option<String> = None;
        let role = self.role;
        let ctl = self.ctl.clone();
        let mut reprompted_tool_intent = false;

        let max_iters = get_max_tool_iters();
        for _ in 0..max_iters {
            if ctl.is_cancelled() {
                break;
            }
            // `select!` borrows its arms for the whole statement, so the
            // schema vec and the delta sink need real bindings (not temporaries).
            let schemas = self.registry.schemas();
            let mut on_delta = |d: &str| {
                // 降噪（2026-08-12）：简单任务的 Orchestrator 输出直接流给用户；
                // 复杂任务里 Worker 的流式输出只是喂给 Orchestrator 的中间产物，
                // 不直接展示——否则用户会看到每步的探索过程长文刷屏，最终又有
                // 一条综合结论，信息重复。进度由 run() 的「— 步骤 N」+ ✅ 标记承担。
                if role == WorkerKind::Orchestrator {
                    let _ = tx.send(BackendMsg::ChatToken(d.to_string()));
                }
            };
            // Race the stream against cancellation: dropping the `stream_chat`
            // future tears down the HTTP body reader, so a cancel lands within
            // one chunk instead of one full completion.
            self.llm_rounds.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let llm_start = std::time::Instant::now();
            let choice = tokio::select! {
                biased;
                _ = ctl.cancelled() => break,
                r = stream_chat(&self.cfg, &messages, &schemas, &mut on_delta) => r?,
            };
            let llm_cost_ms = llm_start.elapsed().as_millis() as u64;
            let gen_offset = self.turn_started.elapsed().as_millis().saturating_sub(llm_cost_ms as u128) as u64;
            self.usage = add_usage(self.usage, choice.usage);

            let last_input = messages.iter().rev().find(|m| m.role == ChatRole::User || m.role == ChatRole::Tool).map(|m| {
                let t = m.content.trim();
                if t.chars().count() > 300 {
                    let s: String = t.chars().take(300).collect();
                    format!("{}...", s)
                } else {
                    t.to_string()
                }
            });
            let output_prev = if !choice.content.trim().is_empty() {
                let t = choice.content.trim();
                Some(if t.chars().count() > 300 {
                    let s: String = t.chars().take(300).collect();
                    format!("{}...", s)
                } else {
                    t.to_string()
                })
            } else if !choice.tool_calls.is_empty() {
                Some(format!("发起调用了 {} 个工具: {}", choice.tool_calls.len(), choice.tool_calls.iter().map(|tc| tc.name.as_str()).collect::<Vec<_>>().join(", ")))
            } else {
                None
            };
            self.trace_generations.lock().unwrap().push(GenerationTrace {
                name: format!("{} Inference", self.role.label()),
                model: self.cfg.model.clone(),
                start_offset_ms: gen_offset,
                cost_ms: llm_cost_ms,
                usage: choice.usage,
                input_preview: last_input,
                output_preview: output_prev,
            });

            if choice.tool_calls.is_empty() {
                if !reprompted_tool_intent && detect_unfulfilled_tool_intent(&choice.content) {
                    reprompted_tool_intent = true;
                    if !choice.content.trim().is_empty() {
                        messages.push(ChatMessage::assistant(choice.content.clone()));
                    }
                    messages.push(ChatMessage::system(
                        "系统提示：检测到你表达了查询、过滤或寻找数据的意图，但并未实际生成 execute_query 工具调用。多轮对话中用户的追问或过滤条件（如排除测试项目、换一个样本等）属于取数任务的延续，你必须直接调用 execute_query 工具执行查询并返回真实数据，严禁仅输出表态文本！请立即调用 execute_query。".to_string(),
                    ));
                    continue;
                }

                if !choice.content.trim().is_empty() {
                    last_assistant = Some(choice.content.clone());
                    messages.push(ChatMessage::assistant(choice.content.clone()));
                }
                break;
            }

            // Persist the assistant message carrying tool calls (required for the API round-trip).
            let tcs: Vec<ToolCallBrief> = choice
                .tool_calls
                .iter()
                .map(|t| ToolCallBrief {
                    id: t.id.clone(),
                    name: t.name.clone(),
                    arguments: t.arguments.clone(),
                })
                .collect();
            messages.push(ChatMessage {
                role: ChatRole::Assistant,
                content: choice.content.clone(),
                tool_calls: Some(tcs),
                tool_call_id: None,
            });

            // Execute tool calls in parallel; the policy gate runs per-call
            // before any DB hit (so destructive SQL is refused without touching
            // the server).
            let ctx = ToolContext {
                conns: &self.conns,
                mcp: self.mcp.as_deref(),
                kb_loader: self.kb.clone(),
                current_db: self.memory.current_db.as_deref(),
                current_conn: self.memory.current_conn.as_deref(),
            };
            let mut futures = Vec::new();
            for tc in &choice.tool_calls {
                futures.push(exec_with_policy(
                    tc,
                    &self.registry,
                    &ctx,
                    &self.conns,
                    &ctl,
                    &self.audit,
                    tx,
                ));
            }
            let tool_started = std::time::Instant::now();
            let results = join_all(futures).await;
            let tool_cost_ms = tool_started.elapsed().as_millis() as u64;

            for (tc, (summary, detail, guarded)) in choice.tool_calls.iter().zip(results.into_iter()) {
                let notice = if tc.name == "execute_query" {
                    let args: Value = serde_json::from_str(&tc.arguments).unwrap_or(Value::Null);
                    let q = args.get("query").and_then(|v| v.as_str()).unwrap_or("").trim();
                    if !q.is_empty() {
                        format!("execute_query「{}」→ {}", q, summary)
                    } else {
                        format!("{} → {}", tc.name, summary)
                    }
                } else {
                    format!("{} → {}", tc.name, summary)
                };
                let _ = tx.send(BackendMsg::ChatTool(notice));
                messages.push(ChatMessage {
                    role: ChatRole::Tool,
                    content: detail.clone(),
                    tool_calls: None,
                    tool_call_id: Some(tc.id.clone()),
                });
                self.memory.note_result(&summary);

                let args: Value = serde_json::from_str(&tc.arguments).unwrap_or(Value::Null);
                let connection = args
                    .get("connection")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
                    .or_else(|| self.memory.current_conn.clone());
                let query_preview = if tc.name == "execute_query" {
                    args.get("query").and_then(|v| v.as_str()).map(|q| {
                        let trimmed = q.trim();
                        if trimmed.len() > 180 {
                            format!("{}...", &trimmed[..180])
                        } else {
                            trimmed.to_string()
                        }
                    })
                } else if tc.name == "search_knowledge" {
                    args.get("query")
                        .or_else(|| args.get("keyword"))
                        .and_then(|v| v.as_str())
                        .map(|k| k.trim().to_string())
                } else {
                    None
                };
                let args_hash = hash_str(&tc.arguments);
                let start_offset_ms = self.turn_started.elapsed().as_millis().saturating_sub(tool_cost_ms as u128) as u64;
                let mut steps_guard = self.trace_steps.lock().unwrap();
                let iter = steps_guard.len() + 1;
                steps_guard.push(StepTrace {
                    iter,
                    role: Some(self.role.label().to_string()),
                    tool: tc.name.clone(),
                    connection,
                    query_preview,
                    summary: Some(summary.clone()),
                    args_hash,
                    start_offset_ms,
                    cost_ms: tool_cost_ms,
                    result_len: detail.len(),
                    guarded,
                });
            }
        }

        // 若达到了最大工具调用次数（未在循环内由模型主动给出文本结论直接 break），
        // 且未被用户取消，则发起一次「强制最终总结」，禁止继续调用工具（tools: &[]），
        // 强制大模型根据已获取的表结构、查询数据与探索成果直接给用户输出最终答案与 SQL。
        if last_assistant.is_none() && !ctl.is_cancelled() {
            self.tool_budget_exhausted = true;
            self.llm_rounds.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let mut on_delta = |d: &str| {
                if role == WorkerKind::Orchestrator {
                    let _ = tx.send(BackendMsg::ChatToken(d.to_string()));
                }
            };
            messages.push(ChatMessage::system(
                "系统提示：当前工具调用轮数已达到上限。请根据以上所有已执行的工具结果、查询数据与表结构，直接给用户输出完整、准确的最终结论与所编写的 SQL，严禁再次发起工具调用。".to_string(),
            ));
            let llm_start = std::time::Instant::now();
            let choice = tokio::select! {
                biased;
                _ = ctl.cancelled() => return Ok(None),
                r = stream_chat(&self.cfg, &messages, &[], &mut on_delta) => r?,
            };
            let llm_cost_ms = llm_start.elapsed().as_millis() as u64;
            let gen_offset = self.turn_started.elapsed().as_millis().saturating_sub(llm_cost_ms as u128) as u64;
            self.trace_generations.lock().unwrap().push(GenerationTrace {
                name: "Forced Final Summary".to_string(),
                model: self.cfg.model.clone(),
                start_offset_ms: gen_offset,
                cost_ms: llm_cost_ms,
                usage: choice.usage,
                input_preview: Some("工具迭代预算耗尽，强制总结最终答案".to_string()),
                output_preview: if !choice.content.trim().is_empty() {
                    let s: String = choice.content.trim().chars().take(300).collect();
                    Some(s)
                } else {
                    None
                },
            });
            self.usage = add_usage(self.usage, choice.usage);
            if !choice.content.trim().is_empty() {
                last_assistant = Some(choice.content.clone());
                messages.push(ChatMessage::assistant(choice.content.clone()));
            }
        }

        Ok(last_assistant)
    }

    /// Orchestrator-only step: write a user-facing synthesis from the worker
    /// results. One extra tool-free LLM call — the cost of turning raw query
    /// dumps into a coherent answer.
    ///
    /// 降噪（2026-08-17）：之前的 synthesize 是 streaming 输出的，模型一边
    /// 生成一边推到前端，结果「一步骤 1 / 一步骤 2」这种中间过程会一
    /// 段一段刷出来，最终又是一条「综合结论」——信息重复且干扰阅读。改成
    /// 一次性收集完整 content，再单次 emit，UI 看起来跟 Worker 的「✅/❌
    /// 步骤 N」+ 一条最终答案完全对齐。
    async fn synthesize(
        &self,
        user_query: &str,
        plan: &[String],
        shared_context: &str,
        tx: &UnboundedSender<BackendMsg>,
    ) -> Result<Option<TokenUsage>> {
        let mut p = String::new();
        p.push_str("你是 Orchestrator。多个 Worker 已经按计划完成了任务，下面是它们各自产出的结果。\n");
        p.push_str("\n## 执行计划：\n");
        for (i, s) in plan.iter().enumerate() {
            p.push_str(&format!("{}. {}\n", i + 1, s));
        }
        p.push_str(&format!("\n## 用户原始问题：\n{}\n", user_query));
        p.push_str(&format!("\n## Worker 产出结果：\n{}\n", shared_context));
        p.push_str(
            "\n请综合以上结果，用中文直接给用户最终答案。硬性要求（降噪 2026-08-12 / 2026-08-17）：\n\
             - 结论先行：第一句就正面回答用户的问题；\n\
             - 关键数据给具体数字（行数/金额/占比等），不要写\"数据量较大\"这类空话；\n\
             - 注意点只在确实需要时才提（口径差异、表缺失、风险提示），不必面面俱到；\n\
             - **禁止**：复述用户问题、复述系统规则/指令、任何客套话与总结语；\n\
             - **禁止**罗列执行步骤或用\"步骤 1 / 第一步 / 我先 X 再 Y\"等结构化叙述；\n\
             - **禁止**复述 Worker 的探索过程（\"我先...然后...发现...\"）——这些是 Worker 的中间产物，不是给用户的答案；\n\
             - 执行结果必须与工具实际返回一致：Worker 结果里没有工具成功执行的证据时，如实告知用户该步骤未完成，严禁代替工具宣称「已执行」；\n\
             - 长度：一般 3~6 句话、250 字以内，能短则短；不要重复完整 SQL，除非对结论必要。\n\n\
             错误示例（不要这样写）：\n\
             ❌ \"一步骤 1：使用 XX 连接，先执行 SHOW TABLES 确认是否存在 t_parameter 表。\\n\
                一步骤 2：若存在，对该表执行 SELECT 查询...\\n\
                综合结论：无法查询到 t_parameter 表中 owner_task_time_window 的配置项...\"\n\
             ✅ 正确写法：直接给结论，例 \"t_parameter 表在「测试环境配置库」里不存在。当前可用库有：xxx，\
                如需查询请补充正确的连接或库名。\"\n",
        );
        let messages = vec![
            ChatMessage::system(p),
            ChatMessage::user("请根据以上各步骤的实际执行结果，给出最终简明的综合结论。"),
        ];
        // 实时流式输出给前端，让用户看到打字机效果，避免长时间静默
        let mut sink = |d: &str| {
            let _ = tx.send(BackendMsg::ChatToken(d.to_string()));
        };
        self.llm_rounds.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let syn_start = std::time::Instant::now();
        let choice = tokio::select! {
            biased;
            _ = self.ctl.cancelled() => return Ok(None),
            r = stream_chat(&self.cfg, &messages, &[], &mut sink) => r?,
        };
        let syn_cost_ms = syn_start.elapsed().as_millis() as u64;
        let gen_offset = self.turn_started.elapsed().as_millis().saturating_sub(syn_cost_ms as u128) as u64;
        self.trace_generations.lock().unwrap().push(GenerationTrace {
            name: "Orchestrator Synthesis".to_string(),
            model: self.cfg.model.clone(),
            start_offset_ms: gen_offset,
            cost_ms: syn_cost_ms,
            usage: choice.usage,
            input_preview: Some(format!("用户问题: {}", user_query)),
            output_preview: if !choice.content.trim().is_empty() {
                let s: String = choice.content.trim().chars().take(300).collect();
                Some(s)
            } else {
                None
            },
        });
        let _ = tx.send(BackendMsg::ChatToken("\n".to_string()));
        Ok(choice.usage)
    }
}

/// Drop lines that look like the model reciting an execution plan in
/// narrative form. The planner already showed the user the plan as its
/// own structured card; the synthesizer MUST not repeat it as prose.
#[allow(dead_code)]
fn strip_step_prose(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for line in text.lines() {
        let t = line.trim_start();
        if is_step_line(t) {
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(line);
    }
    out
}

#[allow(dead_code)]
fn is_step_line(trimmed: &str) -> bool {
    const CN_DIGITS: &[&str] = &[
        "一", "二", "三", "四", "五", "六", "七", "八", "九", "十",
    ];
    // 一步骤 1 / 一步骤 1： / 步骤 2: / 步骤 2、 / 步骤1
    if let Some(rest) = trimmed.strip_prefix("一步骤") {
        let r = rest.trim_start();
        if r.chars().next().map_or(false, |c| c.is_ascii_digit()) {
            return true;
        }
    }
    if let Some(rest) = trimmed.strip_prefix("步骤") {
        let r = rest.trim_start();
        if r.chars().next().map_or(false, |c| c.is_ascii_digit()) {
            return true;
        }
    }
    // 第N步 / 第 N 步（N 是中文数字 + 冒号 / 顿号 / 空格 / 句号）
    if let Some(rest) = trimmed.strip_prefix("第") {
        let r = rest.trim_start();
        for d in CN_DIGITS {
            if let Some(after) = r.strip_prefix(d) {
                let a = after.trim_start();
                if a.starts_with('步') {
                    return true;
                }
            }
        }
    }
    // Step 1: / Step 1、 / Step 1
    if let Some(rest) = trimmed.strip_prefix("Step ") {
        let r = rest.trim_start();
        if r.chars().next().map_or(false, |c| c.is_ascii_digit()) {
            return true;
        }
    }
    false
}

/// Cap the SQL carried by a single reference. A runaway document (someone
/// referencing a 5000-line migration file) would otherwise blow the context
/// window and the token bill; truncating degrades the answer, dropping the
/// turn breaks it.
const MAX_REF_SQL_CHARS: usize = 8000;

/// Hard caps for the "prior assistant conclusions" block we lift into the
/// system prompt. Six turns × 400 chars is enough to surface the conclusion
/// of every realistic back-and-forth without flooding the prompt with mid-
/// exploration prose.
const PRIOR_TURNS_MAX: usize = 6;
const PRIOR_SNIPPET_CHARS: usize = 400;

/// Lift the most recent assistant conclusions from `history` into a
/// dedicated block at the end of the system prompt. The point isn't
/// redundancy with the messages list (which already carries the full
/// user/assistant alternation) — it's a prompt-level emphasis that makes
/// the model treat its own earlier statements as *facts* instead of one
/// entry in a long transcript it might "forget" when picking a connection
/// or running a fresh lookup. Without this hint, a multi-turn conversation
/// drifts: turn N+1 re-derives turn N's conclusion, picks a different
/// library, and produces a self-contradicting answer.
pub(crate) fn inject_prior_assistant(system: &str, history: &[ChatMessage]) -> String {
    // Take the tail (most recent first), then reverse so the block reads
    // chronologically — same order the model would have produced them.
    // Strip `<think>` reasoning tags so scratchpads don't contaminate established facts.
    let priors: Vec<String> = history
        .iter()
        .filter_map(|m| {
            if m.role != ChatRole::Assistant {
                return None;
            }
            let clean = crate::llm::planner::strip_think_tags(m.content.trim());
            let t = clean.trim().to_string();
            if t.is_empty() {
                None
            } else {
                Some(t)
            }
        })
        .rev()
        .take(PRIOR_TURNS_MAX)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    if priors.is_empty() {
        return system.to_string();
    }
    let mut out = String::with_capacity(system.len() + 512);
    out.push_str(system);
    out.push_str(
        "\n\n## 已知对话（你前几轮已经说过的事实；优先信任，不要为已确认的结论重新查表）\n",
    );
    for (i, p) in priors.iter().enumerate() {
        let snippet: String = p.chars().take(PRIOR_SNIPPET_CHARS).collect();
        if snippet.chars().count() < p.chars().count() {
            out.push_str(&format!(
                "- 第 {} 轮（截断）: {}\n",
                i + 1,
                snippet.trim_end()
            ));
        } else {
            out.push_str(&format!("- 第 {} 轮: {}\n", i + 1, snippet.trim_end()));
        }
    }
    out
}

/// Heuristic detection of verbal promises, action acknowledgments, or forward-looking statements
/// when `choice.tool_calls` is empty. Models (especially reasoning models like R1 / QwQ / MiniMax)
/// occasionally suffer from thinking-action disconnects where they say "I'll run it now"
/// or "I will filter out test projects and find another sample", but fail to emit `tool_calls`.
pub(crate) fn detect_unfulfilled_tool_intent(content: &str) -> bool {
    let clean = crate::llm::planner::strip_think_tags(content);
    let trimmed = clean.trim();
    if trimmed.is_empty() {
        return false;
    }

    // 1. Explicit acknowledgment of not having called tools
    if trimmed.contains("没真正调用工具")
        || trimmed.contains("刚才没真正调用")
        || trimmed.contains("没有真正调用工具")
        || trimmed.contains("没调用工具")
    {
        return true;
    }

    // 2. Clear verbal action promise keywords
    const PROMISE_PATTERNS: &[&str] = &[
        "现在跑",
        "这就跑",
        "我这就跑",
        "马上跑",
        "这就为您执行",
        "这就为您查询",
        "这就去查",
        "这就去执行",
        "现在为您执行",
        "现在为您查询",
        "这就开始执行",
        "马上为您查询",
        "马上为您执行",
        "我来为您查询",
        "我来执行查询",
        "再找一个",
        "找一个样本",
        "找个样本",
        "再查一个",
        "再取一个",
        "重新查",
        "重新查询",
        "我过滤掉",
        "我先过滤",
        "我这就过滤",
        "我来排除",
        "我先排除",
        "先排除",
        "让我先看看",
        "让我查一下",
        "让我先查",
        "我先看",
    ];

    if PROMISE_PATTERNS.iter().any(|p| trimmed.contains(p)) {
        return true;
    }

    // 3. Short forward-looking action statements with no data output (<= 80 chars)
    // e.g. "我过滤掉测试项目，再找一个样本。"
    if trimmed.chars().count() <= 80
        && !trimmed.contains('|')
        && !trimmed.contains("```")
    {
        let has_negation = [
            "无法", "不能", "没有找到", "未找到", "不存在", "没有包含",
            "不支持", "含义是", "解释如下", "分析如下",
        ]
        .iter()
        .any(|w| trimmed.contains(w));

        if !has_negation {
            let has_action = ["找", "查", "跑", "过滤", "排除", "取", "选"]
                .iter()
                .any(|w| trimmed.contains(w));
            let has_forward_marker = ["再", "先", "来", "去", "这就", "样本", "稍等", "接下来", "正在"]
                .iter()
                .any(|w| trimmed.contains(w));

            if has_action && has_forward_marker {
                return true;
            }
        }
    }

    false
}

/// Render attached editor SQL as one context block, resolving each reference's
/// connection id to a human name so the model can say (and use) "跑在 prod-1 /
/// orders 上" without another lookup.
///
/// Returns `None` when there is nothing to attach — callers then skip injection
/// entirely, keeping the zero-reference path byte-identical to before.
fn render_refs(refs: &[SqlReference], conns: &[ConnectionConfig]) -> Option<String> {
    if refs.is_empty() {
        return None;
    }
    let mut p = String::from(
        "[用户引用的 SQL]\n以下 SQL 来自用户的查询编辑器，是本次提问的对象。\
         重要说明：\n\
         - 若用户意图是「解释 SQL」、「分析 SQL 逻辑/含义」、「审查 SQL 语法」、「优化建议」等咨询性提问，请直接针对 SQL 文本本身进行详细解析与解答，严禁擅自执行该 SQL 或查询数据库数据。\n\
         - 只有当用户明确要求「执行」、「运行」、「查询实际数据」或「查看执行结果」时，才允许调用 execute_query 工具。\n\
         - 若确需执行查询，请严格使用每段引图标注的连接与数据库（以引用为准，不要改用其他连接或数据库）。\n",
    );
    for (i, r) in refs.iter().enumerate() {
        let conn_name = conns
            .iter()
            .find(|c| c.id == r.conn_id)
            .map(|c| c.name.as_str())
            .unwrap_or("未知连接");
        let scope = match r.scope.as_str() {
            "statement" => "单条语句",
            "selection" => "选中的 SQL",
            "full" => "整个查询",
            _ => "片段",
        };
        let db = r.db.as_deref().unwrap_or("默认库");
        p.push_str(&format!(
            "\n引用 {} · 连接：{} · 数据库：{} · 范围：{}\n```sql\n",
            i + 1,
            conn_name,
            db,
            scope
        ));
        if r.sql.chars().count() > MAX_REF_SQL_CHARS {
            let head: String = r.sql.chars().take(MAX_REF_SQL_CHARS).collect();
            p.push_str(&head);
            p.push_str("\n-- …（引用过长已截断）\n");
        } else {
            p.push_str(&r.sql);
            p.push('\n');
        }
        p.push_str("```\n");
    }
    Some(p)
}

/// Put the reference block in front of the user's own words.
fn prepend_refs(text: &str, block: Option<&str>) -> String {
    match block {
        Some(b) => format!("{}\n{}", b, text),
        None => text.to_string(),
    }
}

/// Concatenate the editor-SQL block and the cross-conversation block into one
/// per-turn attachment (docs/chat-conversation-design.md §6.2: the two share
/// the injection point, each `None` degrades to the other).
fn merge_blocks(a: Option<&str>, b: Option<&str>) -> Option<String> {
    match (a, b) {
        (Some(x), Some(y)) => Some(format!("{}\n{}", x, y)),
        (Some(x), None) => Some(x.to_string()),
        (None, Some(y)) => Some(y.to_string()),
        (None, None) => None,
    }
}

/// Render cross-conversation references (@-mentions) into one background
/// context block (docs/chat-conversation-design.md §6.2).
///
/// `load` is provided by the command layer: given a reference it returns the
/// target conversation's title and trailing messages as (role, content) pairs,
/// ascending by seq. Rendering here — not in the command layer — keeps the
/// truncation budget in one testable place.
///
/// Budget (per design): 8 user/assistant messages per conversation, 2000 chars
/// per message, 12000 chars total; overruns are truncated, never dropped.
/// Returns `None` when nothing can be injected (no refs, empty targets).
pub fn render_conv_refs(
    conv_refs: &[ConversationRef],
    mut load: impl FnMut(&ConversationRef) -> Option<(String, Vec<(String, String)>)>,
) -> Option<String> {
    const PER_CONV_MSGS: usize = 8;
    const PER_MSG_CHARS: usize = 2000;
    const TOTAL_CHARS: usize = 12000;
    if conv_refs.is_empty() {
        return None;
    }
    let mut p = String::new();
    for r in conv_refs {
        let Some((title, pairs)) = load(r) else { continue };
        // Keep only user/assistant, the most recent PER_CONV_MSGS, chronologically.
        let msgs: Vec<(String, String)> = pairs
            .into_iter()
            .filter(|(role, _)| role == "user" || role == "assistant")
            .rev()
            .take(PER_CONV_MSGS)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        if msgs.is_empty() {
            continue;
        }
        let header = if r.scope == "message" {
            format!(
                "[引用自会话「{}」的一条消息]\n以下内容来自另一会话，仅作背景参考（数据可能已变化）：\n",
                title
            )
        } else {
            format!(
                "[引用的历史会话「{}」]\n以下内容来自另一会话，仅作背景参考（数据可能已变化）：\n",
                title
            )
        };
        p.push_str(&header);
        for (role, content) in &msgs {
            let label = if role == "user" { "用户" } else { "AI" };
            let trimmed: String = content.chars().take(PER_MSG_CHARS).collect();
            p.push_str(&format!("- {}：{}\n", label, trimmed));
        }
    }
    if p.is_empty() {
        return None;
    }
    Some(p.chars().take(TOTAL_CHARS).collect())
}

/// Fold the reference block into the most recent user message of an
/// already-assembled request. Mutating the copy (not the stored history) keeps
/// references strictly per-turn.
fn attach_refs_to_last_user(messages: &mut [ChatMessage], block: Option<&str>) {
    let Some(b) = block else { return };
    if let Some(m) = messages.iter_mut().rev().find(|m| m.role == ChatRole::User) {
        m.content = format!("{}\n{}", b, m.content);
    }
}

/// Run a full LLM turn using a freshly-built orchestrator agent. Kept as the
/// command entry point so `chat_turn` doesn't need to know about `Agent`.
///
/// `ctl` is the turn's control plane: the caller keeps a clone so it can
/// cancel the turn or answer a write-confirmation while this future runs.
///
/// `refs` is SQL the user attached from the editor for *this* turn; pass an
/// empty slice for hosts that have no editor (the TUI).
///
/// `conv_ctx` is the rendered cross-conversation background block (@-mentions,
/// docs/chat-conversation-design.md §6.2); `None` when nothing was referenced.
pub async fn run_turn(
    cfg: &LlmConfig,
    conns: Vec<ConnectionConfig>,
    mcp: Option<Arc<McpHostManager>>,
    history: &[ChatMessage],
    refs: &[SqlReference],
    conv_ctx: Option<String>,
    conv_id: Option<String>,
    conn_id: &str,
    db: Option<&str>,
    tx: &UnboundedSender<BackendMsg>,
    ctl: TurnControl,
    kb: KbLoader,
    mem_loader: MemoryLoader,
    mem_saver: MemorySaver,
    audit: AuditSink,
    assistant: Option<AssistantContext>,
    trace: TraceSink,
) -> Result<()> {
    let turn_started = std::time::Instant::now();
    let trace_steps = Arc::new(std::sync::Mutex::new(Vec::new()));
    let trace_generations_holder = Arc::new(std::sync::Mutex::new(Vec::new()));
    let llm_rounds = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let plan_desc_holder = Arc::new(std::sync::Mutex::new(Vec::new()));
    let planning_cost_holder = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let synthesis_cost_holder = Arc::new(std::sync::atomic::AtomicU64::new(0));

    let mut agent = Agent::build(
        cfg.clone(),
        conns,
        mcp,
        conn_id,
        db,
        ctl.clone(),
        kb,
        mem_loader,
        mem_saver,
        audit,
        assistant,
        trace.clone(),
        trace_steps.clone(),
        trace_generations_holder.clone(),
        llm_rounds.clone(),
        plan_desc_holder.clone(),
        turn_started,
        planning_cost_holder.clone(),
        synthesis_cost_holder.clone(),
    )
    .await;
    // ADR-AI-4 决策2: bound a single turn's wall-clock time so a stuck stream
    // or runaway worker can't wedge the turn (and its registry slot) forever.
    let result = tokio::time::timeout(TURN_TIMEOUT, agent.run(history, refs, conv_ctx.as_deref(), tx)).await;
    let mut terminate = TerminateReason::Completed;
    let mut run_err = None;

    match result {
        Ok(out) => {
            if let Err(e) = out {
                terminate = TerminateReason::Errored;
                run_err = Some(e);
            } else {
                if agent.tool_budget_exhausted {
                    terminate = TerminateReason::ToolBudgetExhausted;
                } else if ctl.is_cancelled() {
                    terminate = TerminateReason::Cancelled;
                }
                // Only forward usage the provider actually measured: a stream that
                // never emitted a `usage` chunk (or a provider that doesn't report
                // one) leaves a zero accumulator, and emitting it would show a
                // misleading "0 tokens" in the footer. The frontend falls back to a
                // character-based estimate in that case. 2026-08-12.
                if agent.usage.total_tokens > 0 {
                    let _ = tx.send(BackendMsg::ChatUsage(agent.usage));
                }
                if ctl.is_cancelled() {
                    let _ = tx.send(BackendMsg::ChatToken("\n⏹ 已取消。\n".to_string()));
                }
            }
        }
        Err(_) => {
            ctl.cancel();
            terminate = TerminateReason::Timeout;
            let _ = tx.send(BackendMsg::ChatToken(
                "\n⏱ 单轮已超出时间上限，已停止。\n".to_string(),
            ));
        }
    }

    // 无论正常结束、用户取消、异常报错还是超时，统一持久化该 Turn 的结构化 Trace
    let steps_snapshot = trace_steps.lock().unwrap().clone();
    let gens_snapshot = trace_generations_holder.lock().unwrap().clone();
    let plan_snapshot = plan_desc_holder.lock().unwrap().clone();
    let user_query = history
        .iter()
        .rev()
        .find(|m| m.role == ChatRole::User)
        .map(|m| {
            let t = m.content.trim();
            if t.chars().count() > 120 {
                let s: String = t.chars().take(120).collect();
                format!("{}...", s)
            } else {
                t.to_string()
            }
        });
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    let planning_cost = planning_cost_holder.load(std::sync::atomic::Ordering::SeqCst);
    let synthesis_cost = synthesis_cost_holder.load(std::sync::atomic::Ordering::SeqCst);

    trace(&TurnTrace {
        turn_id: ctl.turn_id().to_string(),
        conv_id,
        user_query,
        plan: plan_snapshot,
        planning_cost_ms: if planning_cost > 0 { Some(planning_cost) } else { None },
        synthesis_cost_ms: if synthesis_cost > 0 { Some(synthesis_cost) } else { None },
        created_at: now_ms,
        role: "Orchestrator".to_string(),
        redundant_calls: detect_redundant(&steps_snapshot),
        steps: steps_snapshot,
        generations: gens_snapshot,
        terminate,
        llm_rounds: llm_rounds.load(std::sync::atomic::Ordering::SeqCst),
        total_ms: turn_started.elapsed().as_millis() as u64,
        usage: if agent.usage.total_tokens > 0 {
            Some(agent.usage)
        } else {
            None
        },
    });

    if let Some(e) = run_err {
        return Err(e);
    }
    Ok(())
}

/// Connection / active-db context block. Shared by the Orchestrator prompt and
/// every worker prompt so they all see the same ground truth without
/// duplicating the schema fetch.
async fn context_block(
    conns: &[ConnectionConfig],
    memory: &SessionMemory,
    kb: &KbLoader,
    mem_loader: &MemoryLoader,
    assistant: Option<&AssistantContext>,
) -> String {
    let mut p = String::new();
    p.push_str("可用连接（`execute_query` 的 `connection` 参数必须严格传这里的 name，不要带 (MySQL)/(Redis) 后缀）：\n");
    for c in conns {
        let kind = match c.db_type {
            DbType::Mysql => "MySQL",
            DbType::Redis => "Redis",
        };
        p.push_str(&format!("- name=`{}` kind={}\n", c.name, kind));
    }
    if let Some(ast) = assistant {
        if ast.bound_databases.len() > 1 {
            p.push_str("\n## 本助手已关联多个数据库（支持智能多库路由与跨库协同）：\n");
            for b in &ast.bound_databases {
                if let Some(c) = conns.iter().find(|conn| conn.id == b.conn_id) {
                    let kind = match c.db_type {
                        DbType::Mysql => "MySQL",
                        DbType::Redis => "Redis",
                    };
                    let target_db = b
                        .database
                        .as_deref()
                        .filter(|s| !s.is_empty())
                        .or_else(|| if c.database.is_empty() { None } else { Some(c.database.as_str()) })
                        .unwrap_or("默认库");
                    p.push_str(&format!("\n### 数据源 `{}` ({}，指定数据库: `{}`):\n", c.name, kind, target_db));
                    if c.db_type == DbType::Mysql {
                        let query_db = if target_db == "默认库" { "mysql" } else { target_db };
                        if let Ok(tables) = mysql::search_tables(c, query_db, None, 30).await {
                            if !tables.is_empty() {
                                p.push_str("包含表：");
                                let t_names = tables.iter().take(30).map(|t| t.name.as_str()).collect::<Vec<_>>().join(", ");
                                p.push_str(&t_names);
                                p.push('\n');
                            }
                        }
                    }
                }
            }
            p.push_str("\n多库查询指引：\n- 智能路由：先判断问题涉及哪些表，并在调用 `execute_query` 时将 `connection` 指定为包含该表的数据源名称，`db` 指定为对应的数据库；\n- 跨库两阶段执行：若需跨库数据联动，可先查询第一个库获取关键过滤主键，再在后续步骤将查询结果代入第二个库中查询。\n");
        }
    }
    // 当前 db（用户在 composer 顶部 + → 选择数据库 选中的库）：
    // execute_query 不需要 LLM 显式传 db 也会自动用这个；SELECT
    // 默认作用在该 db 上，不需要 USE / db 前缀。
    if let Some(db) = &memory.current_db {
        if !db.is_empty() {
            p.push_str(&format!("\n当前 db：`{}`（execute_query 自动作用在该库）\n", db));
        }
    }
    if let Some(conn_id) = &memory.current_conn {
        if let Some(cfg) = conns.iter().find(|c| &c.id == conn_id) {
            let kind = match cfg.db_type {
                DbType::Mysql => "MySQL",
                DbType::Redis => "Redis",
            };
            p.push_str(&format!("\n当前连接：{} ({})\n", cfg.name, kind));
            if cfg.db_type == DbType::Mysql {
                let target_db = memory
                    .current_db
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .or_else(|| if cfg.database.is_empty() { None } else { Some(cfg.database.as_str()) })
                    .unwrap_or("mysql");
                if let Ok(tables) = mysql::search_tables(cfg, target_db, None, 100).await {
                    if !tables.is_empty() {
                        p.push_str(&format!("该库（{}）中的部分表（最多 100 张）：\n", target_db));
                        for t in &tables {
                            p.push_str(&format!(
                                "- {}{}\n",
                                t.name,
                                if t.is_view { " [视图]" } else { "" }
                            ));
                        }
                    }
                }
            }
        }
        // ADR-AI-6: inject knowledge-base docs bound to the active connection/db.
        let db = memory
            .current_db
            .clone()
            .filter(|s| !s.is_empty())
            .or_else(|| {
                conns
                    .iter()
                    .find(|c| &c.id == conn_id)
                    .and_then(|c| {
                        if c.database.is_empty() {
                            None
                        } else {
                            Some(c.database.clone())
                        }
                    })
            });
        let docs = kb(conn_id, db.as_deref());
        if !docs.is_empty() {
            p.push_str("\n## 知识库（已绑定当前连接/库，辅助理解业务口径）：\n");
            let mut total = 0usize;
            const PER_DOC: usize = 2000;
            const TOTAL_CAP: usize = 6000;
            for (name, content) in &docs {
                if total >= TOTAL_CAP {
                    break;
                }
                let take: String = content.chars().take(PER_DOC).collect();
                total += take.chars().count();
                p.push_str(&format!("- 文档「{}」：{}\n", name, take));
            }
            if total >= TOTAL_CAP {
                p.push_str("(知识库较大，仅注入部分；需要更多片段可用 search_knowledge 工具检索)\n");
            }
        }
        // ADR-AI-Memory: inject learned memories bound to the active connection/db.
        let memories = mem_loader(conn_id, db.as_deref());
        if !memories.is_empty() {
            p.push_str("\n## 用户历史纠错与偏好记忆（已关联当前连接/库，必须严格遵守，严禁重犯历史错误）：\n");
            for (i, rule) in memories.iter().enumerate() {
                p.push_str(&format!("{}. {}\n", i + 1, rule));
            }
        }
    }
    // 注入数据助手显式绑定的专属知识库文档
    if let Some(ast) = assistant {
        if !ast.bound_kb_docs.is_empty() {
            p.push_str("\n## 数据助手专属业务知识库（指标与业务规范）：\n");
            let mut total = 0usize;
            const PER_DOC: usize = 2500;
            const TOTAL_CAP: usize = 8000;
            for (name, content) in &ast.bound_kb_docs {
                if total >= TOTAL_CAP {
                    break;
                }
                let take: String = content.chars().take(PER_DOC).collect();
                total += take.chars().count();
                p.push_str(&format!("- 文档「{}」：{}\n", name, take));
            }
        }
    }
    p
}

/// Construct the system prompt with current connection/db context (ADR-AI-2).
/// Lists up to 100 tables of the active DB so the model has real schema
/// awareness without dumping an 8000-table schema.
async fn build_system_prompt(
    conns: &[ConnectionConfig],
    memory: &SessionMemory,
    plan: Option<&[String]>,
    kb: &KbLoader,
    mem_loader: &MemoryLoader,
    assistant: Option<&AssistantContext>,
) -> String {
    let mut p = String::new();
    if let Some(ast) = assistant {
        if !ast.name.is_empty() {
            p.push_str(&format!("## 当前激活的数据助手角色：【{}】\n", ast.name));
        }
        if !ast.system_prompt.trim().is_empty() {
            p.push_str(&format!("{}\n\n", ast.system_prompt.trim()));
        }
    }
    p.push_str(&context_block(conns, memory, kb, mem_loader, assistant).await);
    // 宪法紧贴上下文之后：模型刚看到表清单/知识库，正是「先取证再写 SQL」
    // 这类硬约束最容易被内化的位置。普通规则段继续保留各自的弱化表述。
    let constitution = crate::llm::constitution::render();
    if !constitution.is_empty() {
        p.push('\n');
        p.push_str(&constitution);
    }
    p.push_str(
        "\n规则：\n\
         - 按需调用工具：\n\
           * 纯咨询不调用：用户提问如果是「解释 SQL」、「分析 SQL 含义/结构」、「优化建议」、「语法检查」或一般性咨询，请直接基于 SQL 文本及上下文作答，严禁私自调用 execute_query 去运行 SQL。\n\
           * 取数与多轮追问必须立即调用：用户要求查询具体数据、统计，或在多轮对话中提出过滤/排除/追加条件（如「不要测试项目」、「换一个样本」、「查最新的」、「排除某某」等），属于取数任务的直接延续，必须在当前轮次立即调用 execute_query 执行查询并返回真实数据，严禁仅输出表态文本（如「我过滤掉...再找一个样本」）而不调工具！\n\
         - 只使用 execute_query 工具，并指定已知连接名。\n\
         - 优先只读查询；不要臆造表名或列名。\n\
         - 回答简洁（降噪 2026-08-12）：直接给结论与关键数据，不复述问题、不客套、\
         不输出思考过程、不逐条复述上述规则；能用三句话说清就不要用五句。\n\
         - 当前库若绑定了知识库，相关内容已包含在上方上下文中；如需更具体的片段，可用 search_knowledge 工具按关键词检索。\n\
         - 写操作（INSERT/UPDATE/DELETE/REPLACE）会先弹窗请用户确认，确认后才真正执行；\
         写之前请先用只读查询确认影响范围，并且必须带精确的 WHERE 条件；写后验证严禁全表扫描，优先依据返回的受影响行数与自增ID确认，若需回查必须带精确主键/唯一条件且加 LIMIT 1。\n\
         - DDL 与破坏性语句（DROP/TRUNCATE/ALTER/CREATE 等）一律被护栏拦截，请告知用户手动执行。\n",
    );
    if let Some(steps) = plan {
        p.push_str("\n## 本次执行计划（必须严格按以下步骤顺序执行，不要偏离或跳步）：\n");
        for (i, s) in steps.iter().enumerate() {
            p.push_str(&format!("{}. {}\n", i + 1, s));
        }
    }
    p
}

/// Worker 结构化收尾的展示/合并辅助：把 `[状态:…]` 解析结果转成
/// shared_context 步骤头的后缀。done 与缺失状态（老提示词/模型漏写）
/// 都不加标记，避免结果被误丢；blocked/failed 把原因显式带出，
/// 让下游步骤与 synthesize 一眼看到缺口（super-agent Worker Report 纪律）。
fn step_status_suffix(st: Option<(WorkerStatus, &str)>) -> String {
    match st {
        None | Some((WorkerStatus::Done, _)) => String::new(),
        Some((WorkerStatus::Blocked, r)) => {
            format!("·受阻：{}", if r.is_empty() { "未说明原因" } else { r })
        }
        Some((WorkerStatus::Failed, r)) => {
            format!("·失败：{}", if r.is_empty() { "未说明原因" } else { r })
        }
    }
}

/// 同上，转成给用户的 ChatTool 进度通知：完成/受阻/失败三态文案。
fn step_status_notice(index: usize, label: &str, st: Option<(WorkerStatus, &str)>) -> String {
    match st {
        None | Some((WorkerStatus::Done, _)) => format!("步骤 {} 完成（{}）", index, label),
        Some((WorkerStatus::Blocked, r)) => format!(
            "步骤 {} 受阻（{}）：{}",
            index,
            label,
            if r.is_empty() { "未说明原因" } else { r }
        ),
        Some((WorkerStatus::Failed, r)) => format!(
            "步骤 {} 失败（{}）：{}",
            index,
            label,
            if r.is_empty() { "未说明原因" } else { r }
        ),
    }
}

/// Build a role-scoped system prompt for a delegated worker.
async fn build_worker_system(
    role: WorkerKind,
    conns: &[ConnectionConfig],
    memory: &SessionMemory,
    plan: &[String],
    step_idx: usize,
    step: &str,
    shared_context: &str,
    kb: &KbLoader,
    mem_loader: &MemoryLoader,
    history: &[ChatMessage],
) -> String {
    let mut p = String::new();
    p.push_str(role.system_prefix());
    p.push_str(&context_block(conns, memory, kb, mem_loader, None).await);
    // Worker 是复杂任务里真正动手写 SQL 的角色，宪法（如「先拿真实表结构
    // 再写 SQL」）对它们比对 Orchestrator 更关键，注入位置与主提示词保持
    // 一致：紧贴上下文之后。
    let constitution = crate::llm::constitution::render();
    if !constitution.is_empty() {
        p.push('\n');
        p.push_str(&constitution);
    }
    p = inject_prior_assistant(&p, history);
    p.push_str("\n## 本次任务计划（全局目标）：\n");
    for (i, s) in plan.iter().enumerate() {
        let mark = if i + 1 == step_idx { " ← 你负责这一步" } else { "" };
        p.push_str(&format!("{}. {}{}\n", i + 1, s, mark));
    }
    p.push_str(&format!("\n## 你负责的第 {} 步：\n{}\n", step_idx, step));
    if !shared_context.is_empty() {
        p.push_str(&format!(
            "\n## 前序步骤的结果（供你参考，步骤间可能有依赖）：\n{}\n",
            shared_context
        ));
    }
    p.push_str(
        "\n规则：只使用 execute_query 工具；优先只读查询；不要臆造表名或列名；\
         当前库若绑定了知识库，相关内容已包含在上下文里，需要更具体的片段可用 search_knowledge 检索；\
         历史已知事实复用：如果已知对话中已明确了表名、列名或对应字段（例如已有工单表或扩展表），直接使用，严禁重复扫描、猜测或探测已明确的表；\
         写操作会先请用户确认（写前先查清影响范围并带精确 WHERE，写后核验严禁无条件全表扫描）；\
         DDL 与破坏性语句会被护栏拦截，请告知用户手动执行。\n\
         输出要求（降噪 2026-08-12）：你的产出只被 Orchestrator 综合，不直接展示给用户——\
         只给结论与关键数据（行数/字段/范围/结果要点），不要叙述过程、不要复述题目或上述规则、不要客套，200 字内。\n\
         最后必须以单独一行收尾（供下游步骤与综合判断依赖，未拿到结论严禁标 done）：\n\
         [状态:done] 步骤已完成；\n\
         [状态:blocked 一句话说明缺少什么或需要谁决定]；\n\
         [状态:failed 一句话说明失败原因]。\n",
    );
    p
}

/// 判定一次工具调用是否可能产生写副作用。
/// 针对只读角色（Explorer）执行 Fail-Close 安全拦截。
async fn tool_may_write(
    tc: &ToolCall,
    conns: &[ConnectionConfig],
    ctx: &ToolContext<'_>,
) -> bool {
    if tc.name != "execute_query" {
        return false;
    }
    let args: Value = serde_json::from_str(&tc.arguments).unwrap_or(Value::Null);
    let conn_name = args.get("connection").and_then(|v| v.as_str()).unwrap_or("");
    let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("").trim();

    // 1. 先用通用的 check_statement 识别标准 SQL 写操作（INSERT/UPDATE/DELETE/DROP/ALTER 等）
    // 即使连接解析尚未完成，只要 SQL 本身明显是写操作或破坏性操作，直接判定为写（Fail-Close）
    match check_statement(query) {
        PolicyDecision::ConfirmRequired(_) | PolicyDecision::Deny(_) => return true,
        PolicyDecision::Allow => {}
    }

    // 2. 如果能够解析出连接配置
    if let Some(cfg) = resolve_conn(conns, conn_name, ctx.current_conn) {
        match cfg.db_type {
            DbType::Mysql => !matches!(check_statement(query), PolicyDecision::Allow),
            DbType::Redis => !crate::llm::policy::redis_command_is_read_only(query),
        }
    } else {
        // 无法解析出连接，且首词非标准只读 SQL，保守判定为写（Fail-Close）
        !matches!(check_statement(query), PolicyDecision::Allow)
    }
}

/// Execute a tool call, running the safety guardrail first for `execute_query`
/// on MySQL/Redis: read-only runs straight through, DDL / destructive statements are
/// hard-denied, and writes pause here until the user answers the confirmation
/// prompt the UI raised. Also enforces ToolScope::ReadOnly for Explorer.
///
/// A rejection is fed back to the model as a *tool result*, not an error — the
/// model needs to see "the user said no" or "scope blocked" so it can explain itself.
async fn exec_with_policy(
    tc: &ToolCall,
    reg: &ToolRegistry,
    ctx: &ToolContext<'_>,
    conns: &[ConnectionConfig],
    ctl: &TurnControl,
    audit: &AuditSink,
    tx: &UnboundedSender<BackendMsg>,
) -> (String, String, Option<String>) {
    // ── 作用域硬拦截：只读角色（Explorer）严禁执行任何写操作 ──
    if reg.scope == ToolScope::ReadOnly && tool_may_write(tc, conns, ctx).await {
        return (
            "已拦截".into(),
            "当前角色为只读探索（Explorer），无权执行写操作。该步骤应交由执行者（Executor）完成。".into(),
            Some("scope-blocked".into()),
        );
    }

    if tc.name == "execute_query" {
        let args: Value = serde_json::from_str(&tc.arguments).unwrap_or(Value::Null);
        let conn_name = args
            .get("connection")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(cfg) = resolve_conn(conns, conn_name, ctx.current_conn) {
            let conn_id = cfg.id.clone();
            let conn_display_name = cfg.name.clone();
            let db = args
                .get("db")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .or_else(|| ctx.current_db.map(|s| s.to_string()));
            let emit = |decision: &'static str, result: Option<String>| {
                audit(&AuditEvent {
                    conn_id: conn_id.clone(),
                    conn_name: conn_display_name.clone(),
                    db: db.clone(),
                    sql: query.to_string(),
                    decision,
                    result,
                });
            };

            let decision = match cfg.db_type {
                DbType::Mysql => check_statement(query),
                DbType::Redis => crate::llm::policy::redis_statement_policy(query),
            };

            match decision {
                PolicyDecision::Allow => {}
                PolicyDecision::Deny(reason) => {
                    emit("deny", Some(format!("护栏拦截：{}", reason)));
                    return (
                        "已拦截".into(),
                        format!("AI 护栏拒绝执行：{}", reason),
                        Some("deny".into()),
                    );
                }
                PolicyDecision::ConfirmRequired(reason) => {
                    if ctl.is_cancelled() {
                        return (
                            "已取消".into(),
                            "会话已取消，未执行。".into(),
                            Some("cancelled".into()),
                        );
                    }
                    let (id, rx) = ctl.register_confirm();
                    let _ = tx.send(BackendMsg::ChatConfirm(ConfirmRequest {
                        id,
                        turn_id: ctl.turn_id().to_string(),
                        connection: conn_display_name.clone(),
                        db: db.clone(),
                        sql: query.to_string(),
                        reason,
                    }));
                    // Bounded wait. If the webview reloads (or the user
                    // walks away) nobody will ever answer, and an
                    // unbounded await would wedge the turn — and its entry
                    // in the turn registry — forever. Timing out reads as
                    // a refusal, which is the safe default.
                    let answer = tokio::time::timeout(CONFIRM_TIMEOUT, rx).await;
                    match answer.unwrap_or(Ok(false)) {
                        Ok(true) => {
                            let _ = tx.send(BackendMsg::ChatTool(
                                "写操作已获用户确认，正在执行".to_string(),
                            ));
                            let res = reg.call(tc, ctx).await;
                            emit("write-approved", Some(res.0.clone()));
                            return (res.0, res.1, Some("write-approved".into()));
                        }
                        Ok(false) => {
                            emit("write-rejected", Some("用户拒绝执行".to_string()));
                            return (
                                "用户拒绝".into(),
                                "用户拒绝执行这条写操作。不要重试，也不要改写后再次尝试；\
                                 请向用户说明影响，并给出可供其手动执行的语句或方案。"
                                    .into(),
                                Some("write-rejected".into()),
                            );
                        }
                        Err(_) => {
                            emit("write-expired", Some("确认响应超时".to_string()));
                            return (
                                "确认失效".into(),
                                "确认请求未获响应（会话已结束、被取消或超时），语句未执行。".into(),
                                Some("write-expired".into()),
                            );
                        }
                    }
                }
            }
        }
    }
    let res = reg.call(tc, ctx).await;
    (res.0, res.1, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// KbLoader stub: no knowledge base, no DB fetches — prompt builders must
    /// render fine (and still carry the constitution) on a bare environment.
    fn no_kb() -> KbLoader {
        std::sync::Arc::new(|_conn: &str, _db: Option<&str>| vec![])
    }

    fn no_mem() -> MemoryLoader {
        std::sync::Arc::new(|_conn: &str, _db: Option<&str>| vec![])
    }

    fn make_test_conn(id: &str, name: &str, db_type: DbType) -> ConnectionConfig {
        ConnectionConfig {
            id: id.into(),
            name: name.into(),
            db_type,
            host: "127.0.0.1".into(),
            port: match db_type {
                DbType::Mysql => 3306,
                DbType::Redis => 6379,
            },
            user: "root".into(),
            password: "".into(),
            database: "test".into(),
            ssl_mode: String::new(),
            ssl_ca: String::new(),
            client_cert: String::new(),
            client_key: String::new(),
            ssh_host: String::new(),
            ssh_port: 22,
            ssh_user: String::new(),
            ssh_auth_kind: String::new(),
            ssh_password: String::new(),
            ssh_private_key: String::new(),
            group_id: None,
        }
    }

    /// The constitution must land in the main (single-agent / Orchestrator)
    /// prompt with its header intact, so the SQL-schema rule is visible to
    /// every simple-turn ReAct loop.
    #[tokio::test]
    async fn system_prompt_carries_constitution() {
        let memory = SessionMemory::new(None, None);
        let prompt = build_system_prompt(&[], &memory, None, &no_kb(), &no_mem(), None).await;
        assert!(prompt.contains("宪法"));
        assert!(prompt.contains("[C1]"));
        assert!(prompt.contains("[C5]"));
    }

    #[tokio::test]
    async fn system_prompt_carries_memories() {
        let memory = SessionMemory::new(Some("c1".to_string()), Some("db1".to_string()));
        let mem_loader: MemoryLoader = std::sync::Arc::new(|_conn, _db| {
            vec!["yk_config 表使用 code 字段作为配置键，而非 key 字段".to_string()]
        });
        let prompt = build_system_prompt(&[], &memory, None, &no_kb(), &mem_loader, None).await;
        assert!(prompt.contains("用户历史纠错与偏好记忆"));
        assert!(prompt.contains("yk_config 表使用 code 字段作为配置键，而非 key 字段"));
    }

    #[tokio::test]
    async fn read_only_scope_blocks_mysql_write() {
        let reg = ToolRegistry::new().with_scope(ToolScope::ReadOnly);
        let conns = vec![make_test_conn("conn1", "test_mysql", DbType::Mysql)];
        let ctx = ToolContext {
            conns: &conns,
            mcp: None,
            kb_loader: no_kb(),
            current_db: None,
            current_conn: Some("conn1"),
        };
        let ctl = TurnControl::new("test_turn");
        let audit: AuditSink = std::sync::Arc::new(|_| {});
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();

        let tc = ToolCall {
            id: "call1".into(),
            name: "execute_query".into(),
            arguments: serde_json::json!({
                "connection": "test_mysql",
                "query": "DELETE FROM users WHERE id = 1"
            })
            .to_string(),
        };

        let (summary, detail, guarded) =
            exec_with_policy(&tc, &reg, &ctx, &conns, &ctl, &audit, &tx).await;
        assert_eq!(summary, "已拦截");
        assert_eq!(guarded.as_deref(), Some("scope-blocked"));
        assert!(detail.contains("当前角色为只读探索（Explorer），无权执行写操作"));
    }

    #[tokio::test]
    async fn read_only_scope_blocks_redis_write() {
        let reg = ToolRegistry::new().with_scope(ToolScope::ReadOnly);
        let conns = vec![make_test_conn("conn_redis", "test_redis", DbType::Redis)];
        let ctx = ToolContext {
            conns: &conns,
            mcp: None,
            kb_loader: no_kb(),
            current_db: None,
            current_conn: Some("conn_redis"),
        };
        let ctl = TurnControl::new("test_turn");
        let audit: AuditSink = std::sync::Arc::new(|_| {});
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();

        let tc = ToolCall {
            id: "call2".into(),
            name: "execute_query".into(),
            arguments: serde_json::json!({
                "connection": "test_redis",
                "query": "SET key1 value1"
            })
            .to_string(),
        };

        let (summary, detail, guarded) =
            exec_with_policy(&tc, &reg, &ctx, &conns, &ctl, &audit, &tx).await;
        assert_eq!(summary, "已拦截");
        assert_eq!(guarded.as_deref(), Some("scope-blocked"));
        assert!(detail.contains("当前角色为只读探索（Explorer），无权执行写操作"));
    }

    #[tokio::test]
    async fn full_scope_denies_redis_flushall() {
        let reg = ToolRegistry::new().with_scope(ToolScope::Full);
        let conns = vec![make_test_conn("conn_redis", "test_redis", DbType::Redis)];
        let ctx = ToolContext {
            conns: &conns,
            mcp: None,
            kb_loader: no_kb(),
            current_db: None,
            current_conn: Some("conn_redis"),
        };
        let ctl = TurnControl::new("test_turn");
        let audit_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ac = audit_count.clone();
        let audit: AuditSink = std::sync::Arc::new(move |_| {
            ac.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        });
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();

        let tc = ToolCall {
            id: "call3".into(),
            name: "execute_query".into(),
            arguments: serde_json::json!({
                "connection": "test_redis",
                "query": "FLUSHALL"
            })
            .to_string(),
        };

        let (summary, detail, guarded) =
            exec_with_policy(&tc, &reg, &ctx, &conns, &ctl, &audit, &tx).await;
        assert_eq!(summary, "已拦截");
        assert_eq!(guarded.as_deref(), Some("deny"));
        assert!(detail.contains("危险 Redis 命令 `FLUSHALL` 被 AI 护栏默认拦截"));
        assert_eq!(audit_count.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn system_prompt_carries_data_assistant() {
        let memory = SessionMemory::new(None, None);
        let ast = AssistantContext {
            id: "ast-1".to_string(),
            name: "运营分析助手".to_string(),
            system_prompt: "只用中文回答且输出 Markdown 表格".to_string(),
            bound_databases: vec![
                crate::model::AssistantDbBinding {
                    conn_id: "conn-1".to_string(),
                    database: Some("db1".to_string()),
                },
                crate::model::AssistantDbBinding {
                    conn_id: "conn-2".to_string(),
                    database: None,
                },
            ],
            bound_kb_docs: vec![("口径规范".to_string(), "GMV统计口径包含已支付未退款".to_string())],
        };
        let prompt = build_system_prompt(&[], &memory, None, &no_kb(), &no_mem(), Some(&ast)).await;
        assert!(prompt.contains("运营分析助手"));
        assert!(prompt.contains("只用中文回答且输出 Markdown 表格"));
        assert!(prompt.contains("GMV统计口径包含已支付未退款"));
    }

    /// Workers write the SQL in complex turns — the constitution must reach
    /// their role-scoped prompts too, regardless of role.
    #[tokio::test]
    async fn worker_prompt_carries_constitution() {
        for role in [WorkerKind::Explorer, WorkerKind::Executor] {
            let memory = SessionMemory::new(None, None);
            let prompt = build_worker_system(
                role,
                &[],
                &memory,
                &["查 user 表结构".to_string()],
                1,
                "查 user 表结构",
                "",
                &no_kb(),
                &no_mem(),
                &[],
            )
            .await;
            assert!(prompt.contains("宪法"), "{:?} missing constitution", role);
            assert!(prompt.contains("[C1]"), "{:?} missing C1", role);
        }
    }

    #[tokio::test]
    async fn worker_prompt_carries_prior_context() {
        let memory = SessionMemory::new(None, None);
        let history = vec![
            ChatMessage::user("工单Auto202673是什么表"),
            ChatMessage::assistant("已找到工单主表为 k_task，扩展表为 k_task_extension。"),
        ];
        let prompt = build_worker_system(
            WorkerKind::Explorer,
            &[],
            &memory,
            &["根据工单名称查询ID".to_string()],
            1,
            "根据工单名称查询ID",
            "",
            &no_kb(),
            &no_mem(),
            &history,
        )
        .await;
        assert!(prompt.contains("已知对话"));
        assert!(prompt.contains("k_task"));
        assert!(prompt.contains("k_task_extension"));
    }

    fn r(scope: &str, sql: &str) -> SqlReference {
        SqlReference {
            conn_id: "c1".into(),
            tab_id: None,
            db: Some("shop".into()),
            scope: scope.into(),
            sql: sql.into(),
        }
    }

    /// No references must leave the prompt byte-identical to the old path —
    /// this is what makes the feature free for everyone who doesn't use it.
    #[test]
    fn no_refs_is_a_no_op() {
        assert!(render_refs(&[], &[]).is_none());
        assert_eq!(prepend_refs("hi", None), "hi");
        let mut msgs = vec![ChatMessage::user("hi")];
        attach_refs_to_last_user(&mut msgs, None);
        assert_eq!(msgs[0].content, "hi");
    }

    #[test]
    fn renders_provenance_and_sql() {
        let block = render_refs(&[r("statement", "SELECT 1")], &[]).unwrap();
        assert!(block.contains("单条语句"));
        assert!(block.contains("库：shop"));
        assert!(block.contains("SELECT 1"));
        // An unresolvable connection degrades instead of panicking.
        assert!(block.contains("未知连接"));
    }

    #[test]
    fn unknown_scope_degrades() {
        let block = render_refs(&[r("weird", "SELECT 1")], &[]).unwrap();
        assert!(block.contains("片段"));
    }

    /// Oversized SQL is truncated, never dropped: a partial statement still
    /// answers "what is this query doing", a missing one answers nothing.
    #[test]
    fn oversized_sql_is_truncated() {
        let huge = "x".repeat(MAX_REF_SQL_CHARS + 500);
        let block = render_refs(&[r("full", &huge)], &[]).unwrap();
        assert!(block.contains("引用过长已截断"));
        assert!(block.len() < huge.len() + 500);
    }

    /// The block lands on the LAST user message — recency is the point.
    #[test]
    fn attaches_to_last_user_message() {
        let mut msgs = vec![
            ChatMessage::user("第一问"),
            ChatMessage::assistant("答"),
            ChatMessage::user("第二问"),
        ];
        attach_refs_to_last_user(&mut msgs, Some("[BLOCK]"));
        assert_eq!(msgs[0].content, "第一问");
        assert!(msgs[2].content.starts_with("[BLOCK]"));
        assert!(msgs[2].content.contains("第二问"));
    }

    fn conv(scope: &str, conv_id: &str) -> ConversationRef {
        ConversationRef {
            conv_id: conv_id.into(),
            scope: scope.into(),
            message_id: None,
        }
    }

    /// A loader that synthesizes a conversation with the given message pairs.
    fn pairs(msgs: &[(&str, &str)]) -> Vec<(String, String)> {
        msgs.iter()
            .map(|(r, c)| (r.to_string(), c.to_string()))
            .collect()
    }

    fn fake_load(
        conv_id: &str,
        msg_pairs: Vec<(String, String)>,
    ) -> Box<dyn FnMut(&ConversationRef) -> Option<(String, Vec<(String, String)>)> + '_> {
        let id = conv_id.to_string();
        Box::new(move |r: &ConversationRef| {
            if r.conv_id == id {
                Some(("订单会话".to_string(), msg_pairs.clone()))
            } else {
                None
            }
        })
    }

    /// No references ⇒ None; unknown conversation ⇒ skipped; a referenced
    /// conversation with no user/assistant messages ⇒ skipped.
    #[test]
    fn conv_refs_no_op_when_empty_or_unresolvable() {
        assert!(render_conv_refs(&[], fake_load("a", vec![])).is_none());
        let mut load = fake_load("a", pairs(&[("tool", "SELECT 1")]));
        assert!(render_conv_refs(&[conv("session", "a")], &mut load).is_none());
        let mut load = fake_load("a", pairs(&[("user", "hi")]));
        assert!(render_conv_refs(&[conv("session", "ghost")], &mut load).is_none());
    }

    /// Filters to user/assistant, keeps the most recent 8, renders the
    /// "数据可能已变化" disclaimer and the title.
    #[test]
    fn conv_refs_formats_and_filters() {
        let mut load = fake_load(
            "a",
            pairs(&[
                ("user", "订单问题"),
                ("assistant", "我先查一下"),
                ("tool", "不要出现"),
                ("assistant", "结论：库存不足"),
                ("user", "那怎么办"),
                ("assistant", "补货"),
            ]),
        );
        let block = render_conv_refs(&[conv("session", "a")], &mut load).unwrap();
        assert!(block.contains("引用的历史会话「订单会话」"));
        assert!(block.contains("数据可能已变化"));
        assert!(block.contains("- 用户：订单问题"));
        assert!(block.contains("- AI：结论：库存不足"));
        assert!(!block.contains("不要出现"));
    }

    /// More than 8 user/assistant messages: only the last 8 survive, in order.
    #[test]
    fn conv_refs_keeps_last_eight_in_order() {
        let mut msgs: Vec<(String, String)> = (1..=10)
            .map(|i| ("user".to_string(), format!("问题{i}")))
            .collect();
        msgs.push(("assistant".to_string(), "总结".to_string()));
        let mut load = fake_load("a", msgs);
        let block = render_conv_refs(&[conv("session", "a")], &mut load).unwrap();
        // Only the last 8 survive (4..=10 + 总结). Note: bare "问题1" would
        // match "问题10" — anchor on the trailing newline instead.
        assert!(!block.contains("问题1\n"));
        assert!(!block.contains("问题2\n"));
        assert!(!block.contains("问题3\n"));
        assert!(block.contains("问题4\n"));
        assert!(block.contains("问题10\n"));
        // Chronological: 问题4 appears before 问题10.
        assert!(block.find("问题4").unwrap() < block.find("问题10").unwrap());
    }

    /// Per-message truncation (2000 chars) and total budget (12000 chars).
    #[test]
    fn conv_refs_budget_truncates() {
        let long = "长".repeat(3000);
        let mut load = fake_load("a", pairs(&[("assistant", &long)]));
        let block = render_conv_refs(&[conv("session", "a")], &mut load).unwrap();
        assert!(block.chars().count() <= 12000);
        // The 3000-char message was cut to 2000 inside the block.
        assert!(block.contains(&"长".repeat(2000)));
        assert!(!block.contains(&"长".repeat(2001)));
    }

    /// Editor-SQL block and conversation block coexist through merge_blocks.
    #[test]
    fn merge_blocks_combines_or_degrades() {
        assert_eq!(merge_blocks(None, None), None);
        assert_eq!(merge_blocks(Some("A"), None).as_deref(), Some("A"));
        assert_eq!(merge_blocks(None, Some("B")).as_deref(), Some("B"));
        let merged = merge_blocks(Some("A"), Some("B")).unwrap();
        assert!(merged.starts_with("A"));
        assert!(merged.contains("B"));
    }

    #[test]
    fn inject_prior_assistant_strips_think_tags() {
        let history = vec![
            ChatMessage::user("查一下配置"),
            ChatMessage::assistant("<think>\n跑两次查询，暂存@val\n让我跑\n</think>\n已为您查明配置项为 enabled。"),
        ];
        let injected = inject_prior_assistant("基础系统提示词", &history);
        assert!(!injected.contains("<think>"));
        assert!(!injected.contains("暂存@val"));
        assert!(injected.contains("已为您查明配置项为 enabled"));
    }

    #[test]
    fn detect_unfulfilled_tool_intent_matches_verbal_promises() {
        assert!(detect_unfulfilled_tool_intent("抱歉，刚才没真正调用工具。现在跑。"));
        assert!(detect_unfulfilled_tool_intent("<think>让我跑</think>\n这就为您执行查询"));
        assert!(detect_unfulfilled_tool_intent("我这就跑"));
        assert!(detect_unfulfilled_tool_intent("马上为您执行"));
        assert!(detect_unfulfilled_tool_intent("我过滤掉测试项目，再找一个样本。"));
        assert!(detect_unfulfilled_tool_intent("<think>先用LIKE排除</think>\n我过滤掉测试项目，再找一个样本。"));
        assert!(detect_unfulfilled_tool_intent("让我先查一下这个表的结构"));
        assert!(!detect_unfulfilled_tool_intent("查询结果如下：共 5 行数据。"));
        assert!(!detect_unfulfilled_tool_intent("这条 SQL 的含义是统计活跃用户数。"));
        assert!(!detect_unfulfilled_tool_intent("数据库中没有找到符合条件的房产记录。"));
        assert!(!detect_unfulfilled_tool_intent("| id | name |\n| 1 | 测试 |"));
    }
}
