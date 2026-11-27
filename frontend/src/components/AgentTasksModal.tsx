import { useMemo, useState } from "react";
import type { AgentTaskDto, ConversationSummary } from "../types";

/// 任务面板（super-agent「Ticket」桌面版，P2）。
/// 面板哲学照搬 super-agent：只把「需要人的」摆到最上面——等待确认最急、
/// 其次中断与失败，进行中的任务随时可停，健康的历史任务沉底不占注意力。

interface AgentTasksModalProps {
  tasks: AgentTaskDto[];
  conversations: ConversationSummary[];
  onClose: () => void;
  /// 停止一个进行中的任务（后端 cancel_turn）。
  onCancel: (taskId: string) => void;
  /// 打开任务所属会话；带 prefill（重跑）时回填输入框。
  onOpen: (task: AgentTaskDto, prefill?: string) => void;
}

/// 任务状态 → 面板展示文案（与后端 agent_tasks.status 一一对应）。
export function taskStatusLabel(s: string): string {
  switch (s) {
    case "working":
      return "进行中";
    case "awaiting_confirm":
      return "等待确认";
    case "done":
      return "已完成";
    case "failed":
      return "失败";
    case "cancelled":
      return "已取消";
    case "interrupted":
      return "已中断";
    default:
      return s;
  }
}

/// 排序权重：需要人的在前，健康的沉底。
const STATUS_ORDER: Record<string, number> = {
  awaiting_confirm: 0,
  interrupted: 1,
  failed: 2,
  working: 3,
  cancelled: 4,
  done: 5,
};

function statusTone(s: string): string {
  switch (s) {
    case "awaiting_confirm":
    case "interrupted":
    case "failed":
      return "warn";
    case "working":
      return "run";
    case "done":
      return "ok";
    default:
      return "dim";
  }
}

function relTime(unixSec: number): string {
  const diff = Math.floor(Date.now() / 1000) - unixSec;
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  const d = new Date(unixSec * 1000);
  return `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function AgentTasksModal({
  tasks,
  conversations,
  onClose,
  onCancel,
  onOpen,
}: AgentTasksModalProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const sorted = useMemo(
    () =>
      [...tasks].sort(
        (a, b) =>
          (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) ||
          b.updated - a.updated,
      ),
    [tasks],
  );

  const convName = (id: string | null) =>
    conversations.find((c) => c.id === id)?.title ?? "（会话已删除）";

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal agent-tasks-modal" onClick={(e) => e.stopPropagation()}>
        <div className="agent-tasks-head">
          <h2>🗂 Agent 任务</h2>
          <span className="dim agent-tasks-sub">
            需要你处理的排最前；可跨会话并行（最多 3 个）
          </span>
          <button className="icon-btn" title="关闭" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="agent-tasks-list">
          {sorted.length === 0 && (
            <div className="dim agent-tasks-empty">暂无任务记录</div>
          )}
          {sorted.map((t) => {
            const active = t.status === "working" || t.status === "awaiting_confirm";
            const retryable =
              t.status === "interrupted" || t.status === "failed" || t.status === "cancelled";
            const hasDetail = !!(t.error || t.result);
            return (
              <div key={t.id} className="agent-task-row">
                <div className="agent-task-top">
                  <span className={`agent-task-status tone-${statusTone(t.status)}`}>
                    {t.status === "working" ? (
                      <span className="agent-task-spinner" aria-hidden />
                    ) : null}
                    {taskStatusLabel(t.status)}
                  </span>
                  <span className="agent-task-title" title={t.user_query}>
                    {t.title}
                  </span>
                  <span className="agent-task-time">{relTime(t.updated)}</span>
                </div>
                <div className="agent-task-meta">
                  <button className="link-btn" onClick={() => onOpen(t)}>
                    {convName(t.conv_id)}
                  </button>
                  {active && (
                    <button className="mini-btn" onClick={() => onCancel(t.id)}>
                      停止
                    </button>
                  )}
                  {retryable && (
                    <button className="mini-btn" onClick={() => onOpen(t, t.user_query)}>
                      重跑
                    </button>
                  )}
                  {hasDetail && (
                    <button
                      className="mini-btn"
                      onClick={() => setExpandedId(expandedId === t.id ? null : t.id)}
                    >
                      {expandedId === t.id ? "收起" : "详情"}
                    </button>
                  )}
                </div>
                {expandedId === t.id && (
                  <div className="agent-task-detail">
                    {t.error && <div className="agent-task-error">⚠ {t.error}</div>}
                    {t.result && <pre className="agent-task-result">{t.result}</pre>}
                    <div className="agent-task-query">原始请求：{t.user_query}</div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
