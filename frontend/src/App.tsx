import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import React, { lazy, Suspense } from "react";
import { ErrorBoundary } from "./ErrorBoundary";
import {
  api,
  cancelTurn,
  chatTurn,
  listAgentTasks,
  onChatConfirm,
  onChatDone,
  onChatError,
  onChatPlan,
  onChatToken,
  onChatTool,
  onChatUsage,
  onTaskUpdate,
  resolveConfirm,
} from "./api";
import type {
  AuditRow,
  ChatItem,
  ChatMessage,
  ConfirmRequest,
  ConnInput,
  ConnSummary,
  ConversationSummary,
  ConvRefCard,
  DataAssistant,
  DataAssistantInput,
  DbScript,
  ExplainNode,
  ExplainVisual,
  ForeignKeyInfo,
  GitSyncConfigDto,
  BackupVersionDto,
  KbBindingDto,
  KbDocDto,
  KeyStatus,
  LlmConfigDto,
  VendorProfileDto,
  NewChatMessage,
  ChatDbBinding,
  QueryItem,
  QueryOutput,
  RedisValueView,
  SqlReference,
  StatusInfo,
  StoredChatMessage,
  TableStructure,
  TableStats,
  TokenUsage,
  TreeModel,
  VendorPreset,
  FilterCondition,
  AgentTaskDto,
} from "./types";
import { getEnvEffectiveType } from "./types";
import { createEditor, splitStatements, type EditorHandle } from "./editor-cm6";
// Redis 面板只在连接 Redis 实例时才需要，懒加载避免 MySQL 用户为它付出解析/内存成本。
const RedisBrowser = lazy(() =>
  import("./RedisBrowser").then((m) => ({ default: m.RedisBrowser }))
);
import { ContextMenu, useAutoMenuPosition, type MenuItem } from "./ContextMenu";
import { Tree } from "./Tree";
import { Icon } from "./components/ui";
import { save, open } from "@tauri-apps/plugin-dialog";
import { writeFile, writeTextFile, readTextFile } from "@tauri-apps/plugin-fs";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { InlineAiBar } from "./InlineAiBar";
import { DataAssistantEditor } from "./components/DataAssistantEditor";
import { MemoryWidget } from "./components/MemoryWidget";
import { UpdateNotification } from "./components/UpdateNotification";
import { UpdateModal, type LatestReleaseInfo } from "./components/UpdateModal";
import { TableFilterBar, buildWhereSql } from "./components/TableFilterBar";
import { MermaidDiagram } from "./components/MermaidDiagram";
import { InlineFilterRow } from "./components/InlineFilterRow";
import { QuickOpenModal } from "./components/QuickOpenModal";
import { DbMemoryModal } from "./components/DbMemoryModal";
import { AgentTraceModal } from "./components/AgentTraceModal";
import { AgentTasksModal } from "./components/AgentTasksModal";
import { McpInstallModal } from "./components/McpInstallModal";
import { SimpleGroupedSelect } from "./components/SimpleGroupedSelect";
import { DbScriptsManager } from "./components/DbScriptsManager";

const CURRENT_APP_VERSION = "0.1.2";
const OSS_LATEST_RELEASE_URL = "https://chatquery.oss-cn-shenzhen.aliyuncs.com/chatquery/releases/latest.json";

function compareVersions(v1: string, v2: string): number {
  const p1 = v1.replace(/^v/, "").split(".").map(Number);
  const p2 = v2.replace(/^v/, "").split(".").map(Number);
  const len = Math.max(p1.length, p2.length);
  for (let i = 0; i < len; i++) {
    const num1 = p1[i] || 0;
    const num2 = p2[i] || 0;
    if (num1 > num2) return 1;
    if (num1 < num2) return -1;
  }
  return 0;
}

/** 表格右键菜单自适应容器（具有视口边缘碰撞检测，自动翻转防止菜单底部被遮挡截断） */
function TableContextMenuContainer({
  x,
  y,
  children,
}: {
  x: number;
  y: number;
  children: React.ReactNode;
}) {
  const { pos, ref } = useAutoMenuPosition(x, y);
  return (
    <div
      ref={ref}
      className="ctx-menu"
      style={{ position: "fixed", left: pos.x, top: pos.y }}
      onContextMenu={(e) => e.preventDefault()}
      role="menu"
    >
      {children}
    </div>
  );
}

/** 复制图标（内联 SVG，避免引入图标库）。 */
function CopyIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V5a2 2 0 0 1 2-2h10" />
    </svg>
  );
}

/** 导入到编辑器图标（内联 SVG：进入文档/编辑器）。 */
function ImportSqlIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
      <line x1="8" y1="13" x2="16" y2="13" />
      <polyline points="12 9 16 13 12 17" />
    </svg>
  );
}

function NewTabIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
      <polyline points="15 3 21 3 21 9" />
      <line x1="10" y1="14" x2="21" y2="3" />
    </svg>
  );
}

function RunCodeIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="11"
      height="11"
      fill="currentColor"
      stroke="none"
      aria-hidden="true"
    >
      <polygon points="6 4 20 12 6 20 6 4" />
    </svg>
  );
}

/** 从 React 子树里抽纯文本，用来喂剪贴板（避开 react-markdown 传进来的
 *  <code> 元素层级）。递归处理字符串、数字、数组、React 元素。 */
function nodeText(node: React.ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (React.isValidElement(node)) {
    return nodeText((node.props as { children?: React.ReactNode }).children);
  }
  return "";
}

/** 从 children 节点中解析出 code 标签的语言类名（如 language-mermaid -> mermaid） */
function extractCodeLanguage(node: React.ReactNode): string {
  const arr = React.Children.toArray(node);
  for (const item of arr) {
    if (React.isValidElement(item)) {
      const cls = (item.props as any)?.className;
      if (typeof cls === "string") {
        const m = /language-([a-zA-Z0-9_-]+)/.exec(cls);
        if (m) return m[1].toLowerCase();
      }
      if ((item.props as any)?.children) {
        const sub = extractCodeLanguage((item.props as any).children);
        if (sub) return sub;
      }
    }
  }
  return "";
}

/** 常见 SQL / Redis 开始关键字正则，用于未标注语言代码块的保守意图嗅探 */
const SQL_START_RE =
  /^\s*(--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*(SELECT|INSERT|UPDATE|DELETE|REPLACE|SHOW|DESCRIBE|DESC|EXPLAIN|CREATE|ALTER|DROP|TRUNCATE|WITH|USE|SET|CALL|BEGIN|START|COMMIT|ROLLBACK|GRANT|REVOKE|FLUSH|KILL|OPTIMIZE|REPAIR|ANALYZE)\b/i;
const REDIS_START_RE =
  /^\s*(GET|SET|HGET|HSET|HGETALL|HDEL|KEYS|SCAN|DEL|EXISTS|EXPIRE|TTL|TYPE|LPUSH|RPUSH|LPOP|RPOP|LRANGE|LLEN|SADD|SMEMBERS|SREM|ZADD|ZRANGE|ZREVRANGE|ZCARD|INCR|DECR|PING|INFO|DBSIZE)\b/i;
const MERMAID_START_RE =
  /^\s*(erDiagram|flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(-v2)?|gantt|pie|gitGraph|mindmap|timeline|quadrantChart|zenuml|sankey-beta|kanban|architecture-beta)\b/i;

/** AI 消息里的代码块：精准区分 Mermaid 图表、SQL 执行块与普通代码块。 */
function CodeBlock({
  children,
  onImport,
  onOpenNewTab,
  onExecute,
}: {
  children?: React.ReactNode;
  onImport?: (code: string) => void;
  onOpenNewTab?: (code: string) => void;
  /** 提供 = 该代码块可一键执行（结果展示在结果区） */
  onExecute?: (code: string) => Promise<void>;
}) {
  const [copied, setCopied] = useState(false);
  const [imported, setImported] = useState(false);
  const [openedTab, setOpenedTab] = useState(false);
  const [execState, setExecState] = useState<"idle" | "running" | "done" | "dismissed">("idle");
  const codeText = useMemo(() => nodeText(children).replace(/\n$/, ""), [children]);
  const language = useMemo(() => extractCodeLanguage(children), [children]);

  // 1. 判断是否为 Mermaid 图表（优先识别，避免当成 SQL 或普通代码）
  const isMermaid = useMemo(() => {
    if (language === "mermaid" || language === "erdiagram") return true;
    return MERMAID_START_RE.test(codeText);
  }, [language, codeText]);

  // 若为 Mermaid 图表，交给专门的图表渲染组件（支持可视关系图、缩放、源码查看及复制）
  if (isMermaid) {
    return <MermaidDiagram code={codeText} onCopy={copyText} />;
  }

  // 2. 判断是否确认为 SQL/数据库查询语句
  const isSql = useMemo(() => {
    // 显式指定了数据库相关语言
    if (["sql", "mysql", "pgsql", "postgresql", "sqlite", "plsql", "redis"].includes(language)) {
      return true;
    }
    // 显式指定为常规非 SQL 编程语言，坚决不误判为 SQL
    if (
      [
        "json", "javascript", "js", "typescript", "ts", "python", "py",
        "bash", "sh", "shell", "yaml", "yml", "html", "css", "xml",
        "markdown", "md", "diff", "text", "txt"
      ].includes(language)
    ) {
      return false;
    }
    // 未标注语言时，仅当代码开头严格符合 SQL 或 Redis 语法关键字时才判定为 SQL
    return SQL_START_RE.test(codeText) || REDIS_START_RE.test(codeText);
  }, [language, codeText]);

  const isWrite = isSql && /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(codeText);
  const canExecute = isSql && !!onExecute;
  const lineCount = useMemo(() => codeText.split("\n").length, [codeText]);
  const isLong = lineCount > 6 || codeText.length > 220;
  const [collapsed, setCollapsed] = useState(isLong);

  // 语言标签名
  const displayLang = useMemo(() => {
    if (isSql) return "SQL";
    if (language) return language.toUpperCase();
    return "CODE";
  }, [isSql, language]);

  return (
    <div className={"md-code" + (collapsed ? " collapsed" : "") + (isSql ? " is-sql" : "")}>
      <div className="md-code-topbar">
        <div className="md-code-topbar-left">
          <span className={"md-code-lang-tag " + (isSql ? "tag-sql" : "tag-generic")}>
            {displayLang}
          </span>
          {isSql && <span className="md-code-meta-hint">{lineCount} 行</span>}
        </div>
        <div className="md-code-actions">
          {isLong && (
            <button
              type="button"
              className="md-code-btn md-code-toggle"
              title={collapsed ? (isSql ? "展开完整 SQL" : "展开完整代码") : (isSql ? "收起 SQL" : "收起代码")}
              aria-label={collapsed ? "展开代码" : "收起代码"}
              onClick={() => setCollapsed(!collapsed)}
            >
              {collapsed ? "▾ 展开" : "▴ 收起"}
            </button>
          )}
          {canExecute && (
            <button
              type="button"
              className={"md-code-btn md-code-run" + (execState === "running" ? " running" : execState === "done" ? " done" : "")}
              title="直接运行这条 SQL（结果展示在下方结果区）"
              aria-label="直接运行"
              disabled={execState === "running"}
              onClick={async () => {
                setExecState("running");
                try {
                  await onExecute!(codeText);
                  setExecState("done");
                  setTimeout(() => setExecState("idle"), 2000);
                } catch {
                  setExecState("idle");
                }
              }}
            >
              {execState === "running" ? "…" : execState === "done" ? "✓" : <RunCodeIcon />}
            </button>
          )}
          {isSql && onOpenNewTab && (
            <button
              type="button"
              className={"md-code-btn md-code-newtab" + (openedTab ? " opened" : "")}
              title="在新标签页打开（不覆盖当前草稿）"
              aria-label="在新标签页打开"
              onClick={() => {
                onOpenNewTab(codeText);
                setOpenedTab(true);
                setTimeout(() => setOpenedTab(false), 1500);
              }}
            >
              {openedTab ? "✓" : <NewTabIcon />}
            </button>
          )}
          {isSql && onImport && (
            <button
              type="button"
              className={"md-code-btn md-code-import" + (imported ? " imported" : "")}
              title="导入到当前查询"
              aria-label="导入到当前查询"
              onClick={() => {
                onImport(codeText);
                setImported(true);
                setTimeout(() => setImported(false), 1500);
              }}
            >
              {imported ? "✓" : <ImportSqlIcon />}
            </button>
          )}
          <button
            type="button"
            className={"md-code-btn md-code-copy" + (copied ? " copied" : "")}
            title="复制代码"
            aria-label="复制代码"
            onClick={async () => {
              const ok = await copyText(codeText);
              if (ok) {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }
            }}
          >
            {copied ? "✓" : <CopyIcon />}
          </button>
        </div>
      </div>
      <pre>{children}</pre>
      {/* 写操作执行确认条：放在代码**底部**——用户读完 SQL 再决定执行与否；
          折叠态隐藏（还没看到完整 SQL，此时要求决策为时过早，也避免与
          底部渐变展开蒙层互相遮挡）。 */}
      {canExecute && isWrite && !collapsed && execState !== "dismissed" && execState !== "done" && (
        <div className="md-code-exec">
          <button
            type="button"
            className="md-code-exec-btn exec"
            disabled={execState === "running"}
            title="在绑定的连接/库上执行这条 SQL（写操作仍会走确认弹窗）"
            onClick={async () => {
              setExecState("running");
              try {
                await onExecute!(codeText);
                setExecState("done");
              } catch {
                setExecState("idle");
              }
            }}
          >
            {execState === "running" ? "执行中…" : "▶ 执行"}
          </button>
          <button
            type="button"
            className="md-code-exec-btn dismiss"
            title="不执行这条 SQL"
            onClick={() => setExecState("dismissed")}
          >
            不执行
          </button>
          <span className="md-code-exec-hint">写操作，请先核对影响范围</span>
        </div>
      )}
      {canExecute && isWrite && execState === "done" && (
        <div className="md-code-exec done-row">
          <span className="md-code-exec-done">✓ 已执行，结果见下方 toast</span>
        </div>
      )}
      {collapsed && isLong && (
        <div className="md-code-expand-bar" onClick={() => setCollapsed(false)} title={isSql ? "点击展开完整 SQL" : "点击展开完整代码"}>
          <span className="md-code-expand-btn">
            ▾ 展开完整{isSql ? " SQL" : "代码"}（共 {lineCount} 行，{codeText.length.toLocaleString()} 字符）
          </span>
        </div>
      )}
      {!collapsed && isLong && (
        <div className="md-code-collapse-bar">
          <span className="md-code-collapse-btn" onClick={() => setCollapsed(true)}>
            ▴ 收起{isSql ? " SQL" : "代码"}
          </span>
        </div>
      )}
    </div>
  );
}

/** 解析消息中的 <think>...</think> 深度思考内容（支持多段 think 与流式未闭合） */
interface ParsedMessage {
  thinking: string | null;
  isThinking: boolean;
  content: string;
}

function splitThinkContent(raw: string): ParsedMessage {
  if (!raw) return { thinking: null, isThinking: false, content: "" };

  const startTagRegex = /<\s*think\s*>/gi;
  const endTagRegex = /<\s*\/\s*think\s*>/gi;

  const thinkParts: string[] = [];
  const contentParts: string[] = [];
  let isThinking = false;

  let pos = 0;
  const len = raw.length;

  while (pos < len) {
    // 寻找下一个 <think>
    startTagRegex.lastIndex = pos;
    const startMatch = startTagRegex.exec(raw);

    if (!startMatch) {
      // 后面没有 <think> 了，全部归入正文
      contentParts.push(raw.slice(pos));
      break;
    }

    // <think> 之前的部分归入正文
    if (startMatch.index > pos) {
      contentParts.push(raw.slice(pos, startMatch.index));
    }

    const thoughtStart = startMatch.index + startMatch[0].length;

    // 寻找配对的 </think>
    endTagRegex.lastIndex = thoughtStart;
    const endMatch = endTagRegex.exec(raw);

    if (endMatch) {
      // 已完整闭合的 <think>...</think>
      const thought = raw.slice(thoughtStart, endMatch.index).trim();
      if (thought) {
        thinkParts.push(thought);
      }
      pos = endMatch.index + endMatch[0].length;
    } else {
      // 未闭合的 <think>（流式输出中）
      const thought = raw.slice(thoughtStart).trim();
      if (thought) {
        thinkParts.push(thought);
      }
      isThinking = true;
      pos = len;
      break;
    }
  }

  const thinking = thinkParts.length > 0 ? thinkParts.join("\n\n---\n\n") : null;
  const content = contentParts
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n\n")
    .replace(/<\s*\/?\s*think\s*>/gi, "")
    .replace(/<<function_calls>>[\s\S]*?(?:<\/invoke>|<\/function_calls>>|$)/gi, "")
    .replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/gi, "")
    .replace(/<<\s*$/g, "")
    .trim();

  return { thinking, isThinking, content };
}

/** 思考过程可折叠组件 */
function ThinkingBlock({ text, isThinking }: { text: string; isThinking: boolean }) {
  const [open, setOpen] = useState<boolean>(isThinking);

  useEffect(() => {
    if (isThinking) setOpen(true);
  }, [isThinking]);

  return (
    <div className={`thinking-container ${isThinking ? "is-thinking" : ""}`}>
      <details
        className="thinking-details"
        open={open}
        onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
      >
        <summary className="thinking-summary">
          <span className="thinking-icon">{isThinking ? "💭" : "💡"}</span>
          <span className="thinking-title">
            {isThinking ? "思考中…" : "思考过程"}
          </span>
          <span className="thinking-hint">{open ? "收起" : "展开"}</span>
        </summary>
        <div className="thinking-content">
          <pre className="thinking-text">{text}</pre>
        </div>
      </details>
    </div>
  );
}

/** 执行步骤与工具调用折叠组件（类似思考过程，可一键展开/收起完整步骤与所有 SQL） */
function ExecutionBlock({
  plan,
  tools,
  isRunning,
  onImportSql,
  onOpenNewTab,
  onOpenMemory,
}: {
  plan?: string[];
  tools?: string[];
  isRunning: boolean;
  onImportSql?: (sql: string) => void;
  onOpenNewTab?: (sql: string) => void;
  onOpenMemory?: () => void;
}) {
  const hasPlan = !!(plan && plan.length > 0);
  const hasTools = !!(tools && tools.length > 0);
  if (!hasPlan && !hasTools) return null;

  // 运行中默认展开让用户看到实时进展；运行完成后默认折叠保持界面整洁
  const [open, setOpen] = useState<boolean>(isRunning);

  useEffect(() => {
    if (isRunning) setOpen(true);
  }, [isRunning]);

  // 统计实际执行了多少次 SQL
  const sqlCount = useMemo(() => {
    if (!tools) return 0;
    return tools.filter((t) => t.startsWith("execute_query")).length;
  }, [tools]);

  // 获取最新的进行中文案
  const latestStatus = useMemo(() => {
    if (!tools || tools.length === 0) {
      if (hasPlan) return "已制定执行计划，正在准备执行…";
      return "";
    }
    const last = tools[tools.length - 1];
    return last;
  }, [tools, hasPlan]);

  return (
    <div className={`execution-container ${isRunning ? "is-running" : ""}`}>
      <details
        open={open}
        onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
      >
        <summary className="execution-summary">
          <span className="execution-icon">{isRunning ? "⏳" : "⚡"}</span>
          <span className="execution-title">
            {isRunning ? "正在执行步骤" : "执行步骤"}
            {hasPlan && <span className="execution-badge plan">{plan!.length} 步计划</span>}
            {sqlCount > 0 && <span className="execution-badge sql">{sqlCount} 次查询</span>}
          </span>
          {isRunning && !open && (
            <span className="execution-live-hint">{latestStatus}</span>
          )}
          <span className="execution-toggle">{open ? "收起" : "展开"}</span>
        </summary>
        <div className="execution-content">
          {hasPlan && (
            <div className="execution-plan-section">
              <div className="execution-section-title">📋 任务执行计划</div>
              <ol className="execution-plan-list">
                {plan!.map((step, idx) => (
                  <li key={idx}>{step}</li>
                ))}
              </ol>
            </div>
          )}
          {hasTools && (
            <div className="execution-tools-section">
              {hasPlan && <div className="execution-section-title">🛠️ 实际执行与工具调用</div>}
              <div className="execution-tools-list">
                {tools!.map((toolContent, idx) => (
                  <ToolCallCard
                    key={idx}
                    content={toolContent}
                    onImportSql={onImportSql}
                    onOpenNewTab={onOpenNewTab}
                    onOpenMemory={onOpenMemory}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      </details>
    </div>
  );
}

/** 修复模型输出里"粘行"的代码围栏。CommonMark 要求闭合围栏独占一行；部分模型
 *  会把结尾 ``` 直接接在最后一行内容后面（如 `WHERE x = 'y'```，中间无换行），
 *  导致围栏永远不闭合，后续的 `---`、说明文字全部被吞进同一个代码块。
 *  处理：内容行尾出现 3+ 个反引号时拆成独立闭合行；流结束时围栏未闭合则补上。
 *  只影响渲染，不改原始消息内容。SQL 里合法的反引号标识符（1~2 个）不会误伤。 */
function repairCodeFences(src: string): string {
  if (!src.includes("`")) return src;
  const lines = src.split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceLen = 3;
  let fenceChar = "`";
  for (const line of lines) {
    if (!inFence) {
      const open = line.match(/^\s*(`{3,}|~{3,})/);
      if (open) {
        inFence = true;
        fenceChar = open[1][0];
        fenceLen = open[1].length;
      }
      out.push(line);
      continue;
    }
    // 围栏内：独占一行的闭合围栏
    if (/^\s*(`{3,}|~{3,})\s*$/.test(line)) {
      inFence = false;
      out.push(line);
      continue;
    }
    // 粘在内容行尾的闭合围栏（仅反引号围栏；运行长度 ≥ 开头围栏才拆分）
    if (fenceChar === "`") {
      const glued = line.match(/^(.+[^\s`])\s*(`{3,})\s*$/);
      if (glued && glued[2].length >= fenceLen) {
        out.push(glued[1]);
        out.push(glued[2]);
        inFence = false;
        continue;
      }
    }
    out.push(line);
  }
  if (inFence) out.push(fenceChar.repeat(fenceLen));
  return out.join("\n");
}

/** 工具调用卡片：如果是 execute_query「<SQL>」→ <SUMMARY> 则渲染为可展开查看完整 SQL 的卡片，
 *  带复制和导入编辑器按钮；其他工具提示（如“正在执行步骤...”）以轻量胶囊显示。 */
function ToolCallCard({
  content,
  onImportSql,
  onOpenNewTab,
  onOpenMemory,
}: {
  content: string;
  onImportSql?: (sql: string) => void;
  onOpenNewTab?: (sql: string) => void;
  onOpenMemory?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  // 解析 execute_query「<SQL>」→ <SUMMARY>
  const match = /^execute_query「([\s\S]+?)」→\s*(.*)$/.exec(content);
  if (!match) {
    const isMemory = content.startsWith("🧠 已记住：");
    return (
      <div
        className={"chat-tool-chip" + (isMemory ? " memory-chip" : "")}
        title={isMemory ? "点击查看与纠正数据库记忆规则" : content}
        onClick={isMemory && onOpenMemory ? () => onOpenMemory() : undefined}
        style={
          isMemory
            ? {
                cursor: "pointer",
                border: "1px solid rgba(99, 102, 241, 0.35)",
                background: "rgba(99, 102, 241, 0.12)",
                color: "var(--color-primary, #818cf8)",
                padding: "4px 10px",
                borderRadius: "6px",
              }
            : undefined
        }
      >
        <span className="chat-tool-icon">{isMemory ? "🧠" : "⚡"}</span>
        <span className="chat-tool-text">{content}</span>
        {isMemory && (
          <span style={{ fontSize: "11px", opacity: 0.8, marginLeft: 6, textDecoration: "underline" }}>
            管理规则 ↗
          </span>
        )}
      </div>
    );
  }

  const sql = match[1].trim();
  const summary = match[2].trim();
  const previewSql = sql.replace(/\s+/g, " ");

  return (
    <div className={"chat-tool-card" + (expanded ? " expanded" : "")}>
      <div
        className="chat-tool-head"
        onClick={() => setExpanded(!expanded)}
        title="点击展开 / 收起完整 SQL"
      >
        <span className="chat-tool-icon">⚡</span>
        <span className="chat-tool-tag">SQL</span>
        <span className="chat-tool-sql-preview" title={previewSql}>
          {previewSql}
        </span>
        <span className="chat-tool-sep">→</span>
        <span className="chat-tool-summary">{summary}</span>
        <span className="chat-tool-toggle">{expanded ? "▴" : "▾"}</span>
      </div>
      {expanded && (
        <div className="chat-tool-detail">
          <div className="chat-tool-actions">
            {onOpenNewTab && (
              <button
                type="button"
                className="tool-act-btn"
                onClick={() => onOpenNewTab(sql)}
                title="在新标签页打开此 SQL"
              >
                新 Tab 打开
              </button>
            )}
            {onImportSql && (
              <button
                type="button"
                className="tool-act-btn"
                onClick={() => onImportSql(sql)}
                title="导入此 SQL 到查询编辑器"
              >
                导入编辑器
              </button>
            )}
            <button
              type="button"
              className="tool-act-btn"
              onClick={async () => {
                const ok = await copyText(sql);
                if (ok) {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }
              }}
            >
              {copied ? "已复制" : "复制 SQL"}
            </button>
          </div>
          <pre className="chat-tool-sql-full">{sql}</pre>
        </div>
      )}
    </div>
  );
}

/** 渲染 AI 消息内容为 Markdown：标题/加粗/列表/代码块/表格/链接等。
 *  用 react-markdown + remark-gfm，默认不 dangerouslySetInnerHTML，XSS 安全。 */
function MarkdownMessage({
  content,
  onImportSql,
  onOpenNewTab,
  onExecuteSql,
}: {
  content: string;
  onImportSql?: (sql: string) => void;
  onOpenNewTab?: (sql: string) => void;
  /** 提供 = AI 回复里的 SQL 代码块支持直接运行 */
  onExecuteSql?: (sql: string) => Promise<void>;
}) {
  const { thinking, isThinking, content: rawContent } = splitThinkContent(content);
  const actualContent = useMemo(() => repairCodeFences(rawContent), [rawContent]);

  const customComponents = useMemo(
    () => ({
      a: ({ href, children }: any) => {
        const handleOpen = (e: ReactMouseEvent) => {
          if (!href) return;
          e.preventDefault();
          e.stopPropagation();
          let target = String(href).trim();
          if (/^www\./i.test(target)) {
            target = "https://" + target;
          }
          void api.openExternalUrl(target).catch(() => {
            window.open(target, "_blank", "noreferrer");
          });
        };
        return (
          <a
            href={href}
            target="_blank"
            rel="noreferrer"
            title={href ? `点击使用默认浏览器打开：${href}` : undefined}
            onClick={handleOpen}
            onAuxClick={handleOpen}
          >
            {children}
            <span className="md-ext-link-icon" aria-hidden="true"> ↗</span>
          </a>
        );
      },
      pre: ({ children }: any) => (
        <CodeBlock onImport={onImportSql} onOpenNewTab={onOpenNewTab} onExecute={onExecuteSql}>
          {children}
        </CodeBlock>
      ),
    }),
    [onImportSql, onOpenNewTab, onExecuteSql]
  );

  return (
    <div className="md">
      {thinking && (
        <ThinkingBlock text={thinking} isThinking={isThinking} />
      )}
      {actualContent ? (
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={customComponents}
        >
          {actualContent}
        </ReactMarkdown>
      ) : isThinking ? null : (
        <span className="dim" style={{ fontSize: "var(--fs-xs)" }}>
          （无正文回复）
        </span>
      )}
    </div>
  );
}

interface DropdownOption {
  value: string;
  label: string;
  tag?: string;
}
interface DropdownSelectProps {
  label?: string;
  value: string;
  options: DropdownOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
}

/** 证书/密钥文件选择按钮：点开系统文件框，读取文本内容回填到对应字段。
 *  跟在文本框后面，免去手动粘贴 PEM 或敲路径。 */
function CertPickButton({
  onPick,
  accept,
  title,
  label,
}: {
  onPick: (text: string) => void;
  accept?: string;
  title?: string;
  label?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const handle = (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = ""; // 允许重复选同一文件
    if (!f) return;
    const r = new FileReader();
    r.onload = () => onPick(String(r.result ?? ""));
    r.readAsText(f);
  };
  return (
    <>
      <input
        ref={ref}
        type="file"
        accept={accept}
        style={{ display: "none" }}
        onChange={handle}
      />
      <button
        type="button"
        className={label ? "ast-template-btn" : "field-file-btn"}
        title={title ?? "从文件选择"}
        aria-label={title ?? "从文件选择"}
        onClick={() => ref.current?.click()}
      >
        <Icon name="folder" size={12} />
        {label && <span>{label}</span>}
      </button>
    </>
  );
}

function DropdownSelect({ label, value, options, onChange, disabled }: DropdownSelectProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open || disabled) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open, disabled]);

  const selected = options.find((o) => o.value === value);

  return (
    <label>
      {label}
      <div className={"vendor-select" + (disabled ? " disabled" : "")} ref={ref}>
        <button
          type="button"
          className="vendor-trigger"
          disabled={disabled}
          onClick={() => !disabled && setOpen((v) => !v)}
          aria-haspopup="listbox"
          aria-expanded={open}
        >
          <span className="vendor-value">
            {selected?.label || value || "—"}
            {selected?.tag && <span className="vendor-provider">{selected.tag}</span>}
          </span>
          <span className="vendor-caret">▾</span>
        </button>
        {open && (
          <ul className="vendor-options" role="listbox">
            {options.map((o) => (
              <li
                key={o.value}
                role="option"
                aria-selected={o.value === value}
                className={o.value === value ? "active" : ""}
                onMouseDown={(e) => {
                  // Close on mousedown (not click) so the trigger <button>'s
                  // focus/blur cycle can't re-toggle it open. preventDefault
                  // keeps focus on the trigger instead of the <li>.
                  e.preventDefault();
                  onChange(o.value);
                  setOpen(false);
                }}
              >
                <span>{o.label}</span>
                {o.tag && <span className="vendor-tag">{o.tag}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </label>
  );
}

type FieldProps = {
  label: string;
  value?: string;
  onChange?: (v: string) => void;
  onBlur?: () => void;
  placeholder?: string;
  type?: "text" | "password";
  /** Use the monospace font for the input (URLs / model names). */
  mono?: boolean;
  /** Right-side decoration (e.g. status badge, chevron). */
  adornment?: React.ReactNode;
  disabled?: boolean;
  /** When provided, this replaces the default <input> with custom
   * content (e.g. a <select>). Use this when the field needs a
   * non-text control that still benefits from the Field layout. */
  children?: React.ReactNode;
};

function Field({
  label,
  value,
  onChange,
  onBlur,
  placeholder,
  type = "text",
  mono,
  adornment,
  disabled,
  children,
}: FieldProps) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      <span className="field-row">
        {children ?? (
          <input
            className={"field-input" + (mono ? " mono" : "")}
            type={type}
            value={value ?? ""}
            placeholder={placeholder}
            disabled={disabled}
            onChange={(e) => onChange?.(e.target.value)}
            onBlur={onBlur}
          />
        )}
        {adornment && <span className="field-adornment">{adornment}</span>}
      </span>
    </label>
  );
}

/// Render a structured Redis value with type-appropriate layout.
function RedisValueViewer(props: {
  value: RedisValueView;
  ttl?: number;
  size?: number;
}) {
  const { value, ttl, size } = props;

  // Metadata header
  const metaParts: string[] = [];
  if (ttl != null) {
    metaParts.push(ttl < 0 ? "持久" : `TTL ${ttl}s`);
  }
  if (size != null) {
    metaParts.push(
      size < 1024
        ? `${size} B`
        : size < 1024 * 1024
        ? `${(size / 1024).toFixed(1)} KB`
        : `${(size / (1024 * 1024)).toFixed(1)} MB`
    );
  }

  const metaEl =
    metaParts.length > 0 ? (
      <div className="redis-meta">{metaParts.join(" · ")}</div>
    ) : null;

  switch (value.type) {
    case "string":
      return (
        <div className="redis-view">
          {metaEl}
          <div className="redis-head">String</div>
          <pre className="redis-string-value">{value.value}</pre>
        </div>
      );

    case "hash":
      return (
        <div className="redis-view">
          {metaEl}
          <div className="redis-head">
            Hash · {value.entries.length} 字段
          </div>
          <div className="redis-kv-table">
            <div className="kv-header">
              <span className="kv-field">Field</span>
              <span className="kv-value">Value</span>
            </div>
            {value.entries.map((e, i) => (
              <div key={i} className="kv-row">
                <span className="kv-field">{e.field}</span>
                <span className="kv-value">{e.value}</span>
              </div>
            ))}
          </div>
        </div>
      );

    case "list":
      return (
        <div className="redis-view">
          {metaEl}
          <div className="redis-head">
            List · {value.entries.length} 项
            {value.truncated && "（已截断）"}
          </div>
          <div className="redis-list-view">
            {value.entries.map((e) => (
              <div key={e.index} className="redis-list-item">
                <span className="list-idx">{e.index}</span>
                <span className="list-val">{e.value}</span>
              </div>
            ))}
          </div>
        </div>
      );

    case "set":
      return (
        <div className="redis-view">
          {metaEl}
          <div className="redis-head">
            Set · {value.members.length} 成员
            {value.truncated && "（已截断）"}
          </div>
          <div className="redis-set-grid">
            {value.members.map((m, i) => (
              <span key={i} className="redis-set-tag">
                {m}
              </span>
            ))}
          </div>
        </div>
      );

    case "zset":
      return (
        <div className="redis-view">
          {metaEl}
          <div className="redis-head">
            Sorted Set · {value.entries.length} 项
            {value.truncated && "（已截断）"}
          </div>
          <div className="redis-kv-table">
            <div className="kv-header">
              <span className="kv-field">Member</span>
              <span className="kv-value right">Score</span>
            </div>
            {value.entries.map((e, i) => (
              <div key={i} className="kv-row">
                <span className="kv-field">{e.member}</span>
                <span className="kv-value right">{e.score}</span>
              </div>
            ))}
          </div>
        </div>
      );

    case "none":
      return (
        <div className="redis-view">
          <div className="redis-note redis-error">键不存在</div>
        </div>
      );

    default:
      return (
        <div className="redis-view">
          <div className="redis-note">未知类型: {(value as any).type}</div>
        </div>
      );
  }
}

interface ConnForm {
  open: boolean;
  editing: boolean;
  cfg: ConnInput;
  /// When creating a connection from a group's context menu, the db type is
  /// pinned to that environment's type so you can't accidentally create a
  /// redis connection under a mysql group (it would silently show up under a
  /// different top-level category).
  lockDbType: boolean;
}

// ---------------------------------------------------------------------------
// Database-picker popup (Phase 27). Instead of a flat cached list, this shows
// the connection hierarchy (env → group → conn) and fetches a connection's
// databases on demand when the connection is expanded. All transient state
// lives inside the component and is destroyed when the popup closes.
// ---------------------------------------------------------------------------

type PickerNode =
  | { kind: "type"; key: string; name: string; children: PickerNode[] }
  | { kind: "env"; key: string; name: string; children: PickerNode[] }
  | { kind: "group"; key: string; name: string; children: PickerNode[] }
  | { kind: "conn"; key: string; conn: ConnSummary };

function buildPickerRoots(tree: TreeModel): PickerNode[] {
  const envs = [...tree.environments].sort((a, b) => a.order - b.order);
  const types = new Set<string>();
  for (const env of envs)
    for (const g of env.groups)
      for (const c of g.connections) types.add(c.db_type);
  const sortedTypes = [...types].sort();
  const labelOf = (t: string) => (t === "redis" ? "Redis" : "MySQL");

  const roots: PickerNode[] = [];
  for (const t of sortedTypes) {
    const envNodes: PickerNode[] = [];
    for (const env of envs) {
      const groups = [...env.groups]
        .sort((a, b) => a.order - b.order)
        .map((g): PickerNode | null => {
          const conns = g.connections.filter((c) => c.db_type === t);
          if (conns.length === 0) return null;
          return {
            kind: "group",
            key: `grp:${g.id}:${t}`,
            name: g.name,
            children: conns.map((c) => ({
              kind: "conn",
              key: `conn:${c.id}`,
              conn: c,
            })),
          };
        })
        .filter((x): x is PickerNode => x !== null);
      if (groups.length === 0) continue;
      envNodes.push({
        kind: "env",
        key: `env:${env.id}:${t}`,
        name: env.name,
        children: groups,
      });
    }
    if (envNodes.length === 0) continue;
    roots.push({ kind: "type", key: `type:${t}`, name: labelOf(t), children: envNodes });
  }
  return roots;
}

interface DbPickerProps {
  tree: TreeModel;
  activeConnId: string;
  activeDb: string | null;
  onSelect: (connId: string, db: string | null) => void;
  onClose: () => void;
}

/** 渲染带有搜索关键词高亮的文本 */
function highlightMatch(text: string, query: string): React.ReactNode {
  const q = query.trim();
  if (!q) return text;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx === -1) return text;
  const before = text.slice(0, idx);
  const matched = text.slice(idx, idx + q.length);
  const after = text.slice(idx + q.length);
  return (
    <>
      {before}
      <span className="search-match">{matched}</span>
      {highlightMatch(after, query)}
    </>
  );
}

function DbPicker({ tree, activeConnId, activeDb, onSelect, onClose }: DbPickerProps) {
  const roots = useMemo(() => buildPickerRoots(tree), [tree]);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState("");
  const [deepSearching, setDeepSearching] = useState(false);
  const [tableHints, setTableHints] = useState<Record<string, Record<string, string[]>>>({});

  // 收集树上所有连接实例，供跨连接穿透检索
  const allConns = useMemo(() => {
    const list: ConnSummary[] = [];
    for (const env of tree.environments) {
      for (const g of env.groups) {
        for (const c of g.connections) {
          list.push(c);
        }
      }
    }
    return list;
  }, [tree]);

  // 打开时除当前数据库所在连接及环境外，其他全部收缩到环境那一层
  useEffect(() => {
    if (roots.length === 0) return;

    // 查找当前激活连接所属的环境与分组
    let targetEnvKey: string | null = null;
    let targetGroupKey: string | null = null;
    let targetConn: ConnSummary | null = null;

    if (activeConnId) {
      for (const env of tree.environments) {
        for (const g of env.groups) {
          const found = g.connections.find((c) => c.id === activeConnId);
          if (found) {
            targetConn = found;
            targetEnvKey = `env:${env.id}:${found.db_type}`;
            targetGroupKey = `grp:${g.id}:${found.db_type}`;
            break;
          }
        }
        if (targetConn) break;
      }
    }

    setExpanded((prev) => {
      const next = { ...prev };
      for (const r of roots) {
        // 展开顶层类型（MySQL、Redis），露出各个环境
        next[r.key] = true;
        if (r.kind === "type") {
          for (const e of r.children) {
            // 仅当前连接所在的环境展开，其余环境默认收缩在环境那一层
            const isTargetEnv = targetEnvKey ? e.key === targetEnvKey : false;
            next[e.key] = isTargetEnv;
            if (e.kind === "env") {
              for (const g of e.children) {
                // 仅当前连接所在的分组展开，其余收缩
                const isTargetGroup = targetGroupKey ? g.key === targetGroupKey : false;
                next[g.key] = isTargetGroup;
              }
            }
          }
        }
      }
      if (activeConnId) {
        next[`conn:${activeConnId}`] = true;
      }
      return next;
    });

    // 打开弹框时若当前已有连接，自动触发拉取其数据库列表
    if (targetConn) {
      const key = `conn:${activeConnId}`;
      if (!(key in dbs) && !loading[key]) {
        void toggleConn(targetConn);
      }
    }
  }, [roots, activeConnId]);

  const [dbs, setDbs] = useState<Record<string, string[]>>({});
  const [loading, setLoading] = useState<Record<string, boolean>>({});

  // 跨连接穿透检索：输入关键字时，并发向所有 MySQL 连接发起 searchCatalog 检索库名与表名
  useEffect(() => {
    const q = filter.trim();
    if (!q) {
      setDeepSearching(false);
      setTableHints({});
      return;
    }

    let isCancelled = false;
    const timer = setTimeout(async () => {
      setDeepSearching(true);
      try {
        const mysqlConns = allConns.filter((c) => c.db_type === "mysql");
        const tasks = mysqlConns.map(async (conn) => {
          try {
            const timeoutPromise = new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("timeout")), 2000)
            );
            const res = await Promise.race([
              api.searchCatalog(conn.id, q, 30),
              timeoutPromise,
            ]);
            return { conn, res };
          } catch {
            return { conn, res: [] };
          }
        });

        const settled = await Promise.allSettled(tasks);
        if (isCancelled) return;

        const newDbs: Record<string, string[]> = {};
        const newHints: Record<string, Record<string, string[]>> = {};

        for (const r of settled) {
          if (r.status === "fulfilled" && r.value) {
            const { conn, res } = r.value;
            if (res.length > 0) {
              const key = `conn:${conn.id}`;
              const dbsSet = new Set<string>();
              const hintsMap: Record<string, string[]> = {};

              for (const item of res) {
                dbsSet.add(item.db);
                if (item.table) {
                  if (!hintsMap[item.db]) hintsMap[item.db] = [];
                  if (hintsMap[item.db].length < 3) {
                    hintsMap[item.db].push(item.table);
                  }
                }
              }

              newDbs[key] = Array.from(dbsSet);
              newHints[key] = hintsMap;
            }
          }
        }

        setDbs((prev) => {
          const next = { ...prev };
          for (const [k, v] of Object.entries(newDbs)) {
            const existing = next[k] || [];
            next[k] = Array.from(new Set([...existing, ...v]));
          }
          return next;
        });
        setTableHints((prev) => ({ ...prev, ...newHints }));
      } catch (err) {
        console.warn("[DbPicker] searchCatalog error:", err);
      } finally {
        if (!isCancelled) {
          setDeepSearching(false);
        }
      }
    }, 120);

    return () => {
      isCancelled = true;
      clearTimeout(timer);
    };
  }, [filter, allConns]);

  // Does this node (or any of its descendants) match the active filter?
  const nodeMatches = (n: PickerNode): boolean => {
    const q = filter.trim().toLowerCase();
    if (!q) return true;
    const ownName = (n.kind === "conn" ? n.conn.name : n.name).toLowerCase();
    if (ownName.indexOf(q) >= 0) return true;
    if (n.kind === "conn") {
      const dbsKey = `conn:${n.conn.id}`;
      const list = dbs[dbsKey] ?? [];
      if (list.some((d) => d.toLowerCase().indexOf(q) >= 0)) return true;
      const hints = tableHints[dbsKey];
      if (hints && Object.keys(hints).length > 0) return true;
    } else {
      if (n.children.some(nodeMatches)) return true;
    }
    return false;
  };

  const toggleConn = async (conn: ConnSummary) => {
    const key = `conn:${conn.id}`;
    const willExpand = !expanded[key];
    setExpanded((e) => ({ ...e, [key]: willExpand }));
    if (willExpand && !(key in dbs) && !loading[key]) {
      setLoading((l) => ({ ...l, [key]: true }));
      try {
        const list =
          conn.db_type === "redis"
            ? (await api.listRedisDbs(conn.id)).map(String)
            : await api.listDatabases(conn.id);
        setDbs((m) => ({ ...m, [key]: list }));
      } catch (e) {
        console.error("db picker load failed", key, e);
        setDbs((m) => ({ ...m, [key]: [] }));
      } finally {
        setLoading((l) => ({ ...l, [key]: false }));
      }
    }
  };

  const iconFor = (n: PickerNode) => {
    switch (n.kind) {
      case "type":
        return n.name === "Redis" ? "🔴" : "🐬";
      case "env":
        return "🌐";
      case "group":
        return "📁";
      case "conn":
        return n.conn.db_type === "redis" ? "🔴" : "🐬";
    }
  };

  const renderNode = (node: PickerNode, depth: number): JSX.Element | null => {
    // Filter: drop nodes that don't match AND have no matching descendants.
    // The check is cheap (O(N) on render, but the tree is small).
    if (!nodeMatches(node)) return null;

    const hasChildren = node.kind !== "conn";
    // While filtering, force every node ON the path to a match to render
    // expanded so the user actually sees the hit. Once they clear the
    // filter we fall back to the `expanded` state (so a user who
    // collapsed "MySQL" can still do that).
    const filtering = filter.trim() !== "";
    const isOpen = filtering ? true : !!expanded[node.key];
    const kids = node.kind === "conn" ? [] : node.children;
    const pad = { paddingLeft: `${depth * 16 + 8}px` };

    const onCaretClick = (e: ReactMouseEvent) => {
      e.stopPropagation();
      if (node.kind === "conn") {
        toggleConn(node.conn);
      } else if (hasChildren) {
        setExpanded((ex) => ({ ...ex, [node.key]: !isOpen }));
      }
    };

    const onRowClick = () => {
      if (node.kind === "conn") {
        onSelect(node.conn.id, null);
      } else if (hasChildren) {
        setExpanded((ex) => ({ ...ex, [node.key]: !isOpen }));
      }
    };

    const isActive =
      node.kind === "conn" &&
      node.conn.id === activeConnId &&
      activeDb == null;

    return (
      <div key={node.key} className="tree-node">
        <div
          className={"tree-row" + (isActive ? " active" : "")}
          style={pad}
          onClick={onRowClick}
          title={node.kind === "conn" ? "点击选中连接默认库，点箭头展开数据库" : undefined}
        >
          <span
            className={"tw" + (node.kind === "conn" ? "" : hasChildren ? "" : " leaf")}
            onClick={onCaretClick}
          >
            {node.kind === "conn" ? (isOpen ? "▾" : "▸") : hasChildren ? (isOpen ? "▾" : "▸") : ""}
          </span>
          <span className="badge">{iconFor(node)}</span>
          <span className="tree-label">
            {highlightMatch(node.kind === "conn" ? node.conn.name : node.name, filter)}
          </span>
          {node.kind === "conn" && loading[`conn:${node.conn.id}`] && (
            <span className="tree-loading">…</span>
          )}
        </div>
        {node.kind === "conn" && isOpen && (() => {
          const q = filter.trim().toLowerCase();
          const allDbs = dbs[`conn:${node.conn.id}`] ?? [];
          const hintsForConn = tableHints[`conn:${node.conn.id}`] || {};
          const hasDbMatch = q ? allDbs.some((db) => db.toLowerCase().includes(q)) : false;
          const hasTableMatch = q ? Object.keys(hintsForConn).length > 0 : false;
          const connNameMatches = q ? node.conn.name.toLowerCase().includes(q) : false;

          // 筛选可见数据库：若有明确匹配搜索词的数据库或表，展示匹配项；若仅连接名命中，则展示全部
          const visibleDbs = q && (hasDbMatch || hasTableMatch)
            ? allDbs.filter((db) => db.toLowerCase().includes(q) || !!hintsForConn[db])
            : allDbs;

          const showDefaultDb =
            !q || (!hasDbMatch && !hasTableMatch && connNameMatches) || "连接默认库".includes(q) || "default".includes(q);

          return (
            <div>
              {showDefaultDb && (
                <div
                  className={
                    "tree-row db-pick-item" +
                    (node.conn.id === activeConnId && activeDb == null ? " active" : "")
                  }
                  style={{ paddingLeft: `${(depth + 1) * 16 + 8}px` }}
                  onClick={() => onSelect(node.conn.id, null)}
                >
                  <span className="tw leaf" />
                  <span className="badge">🏠</span>
                  <span className="tree-label">
                    {highlightMatch("连接默认库", filter)}
                  </span>
                </div>
              )}
              {visibleDbs.map((db) => {
                const matchedTables = hintsForConn[db];
                return (
                  <div
                    key={db}
                    className={
                      "tree-row db-pick-item" +
                      (node.conn.id === activeConnId && activeDb === db ? " active" : "")
                    }
                    style={{ paddingLeft: `${(depth + 1) * 16 + 8}px` }}
                    onClick={() => onSelect(node.conn.id, db)}
                  >
                    <span className="tw leaf" />
                    <span className="badge">🗄</span>
                    <span className="tree-label">
                      {highlightMatch(db, filter)}
                      {matchedTables && matchedTables.length > 0 && (
                        <span
                          className="dim"
                          style={{
                            marginLeft: 6,
                            fontSize: "var(--fs-xs)",
                            color: "var(--color-primary, #60a5fa)",
                          }}
                        >
                          (含匹配表: {matchedTables.join(", ")})
                        </span>
                      )}
                    </span>
                  </div>
                );
              })}
              {q && visibleDbs.length === 0 && !showDefaultDb && (
                <div
                  className="dim"
                  style={{
                    paddingLeft: `${(depth + 1) * 16 + 8}px`,
                    fontSize: "var(--fs-xs)",
                    paddingTop: "4px",
                    paddingBottom: "4px",
                  }}
                >
                  {deepSearching ? "穿透搜索中…" : "无匹配数据库"}
                </div>
              )}
            </div>
          );
        })()}
        {node.kind !== "conn" && isOpen &&
          kids
            .map((c) => renderNode(c, depth + 1))
            .filter((n): n is JSX.Element => n !== null)
            .map((n, i) => (
              <div key={kids[i].key}>{n}</div>
            ))}
      </div>
    );
  };

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal db-picker-modal" onClick={(e) => e.stopPropagation()}>
        <h3>切换数据库（当前查询）</h3>
        <div className="db-pick-filter">
          <Icon name="search" size={12} />
          <input
            type="text"
            placeholder="筛选连接名 / 库名，或穿透搜表…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            // Suppress macOS WKWebView inline suggestions while typing.
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            autoFocus
          />
          {deepSearching && (
            <span
              className="dim"
              style={{
                fontSize: "var(--fs-xs)",
                paddingRight: "6px",
                display: "flex",
                alignItems: "center",
                whiteSpace: "nowrap",
                color: "var(--color-primary, #60a5fa)",
              }}
            >
              穿透中…
            </span>
          )}
          {filter && (
            <button
              type="button"
              className="db-pick-filter-clear"
              title="清空筛选"
              onClick={() => setFilter("")}
            >
              ×
            </button>
          )}
        </div>
        <div className="db-pick-tree">
          {roots.length === 0 && (
            <div className="tree-empty">暂无连接，请先在左侧添加连接</div>
          )}
          {filter.trim() !== "" &&
            roots.every((r) => !nodeMatches(r)) && (
              <div className="tree-empty">
                {deepSearching ? "正在全库穿透检索中…" : `无匹配：${filter}`}
              </div>
            )}
          {roots
            .map((r) => renderNode(r, 0))
            .filter((n): n is JSX.Element => n !== null)
            .map((n, i) => (
              <div key={roots[i].key}>{n}</div>
            ))}
        </div>
        <div className="modal-actions">
          <span className="spacer" />
          <button onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}

/// Rows per page when browsing a table (kept in sync with the backend PAGE_LIMIT).
const PAGE_SIZE = 200;
/// User-selectable page sizes for the result pager (must be <= backend MAX_PAGE_SIZE).
const PAGE_SIZE_OPTIONS = [100, 200, 500, 1000];

interface BrowseCtx {
  connId: string;
  db: string;
  table: string;
  page: number;
  pageSize: number;
}

/// A query editor tab. Each tab keeps its own SQL text, last result, and
/// browse context so switching tabs never loses work.
interface QueryTab {
  id: string;
  name: string;
  /// "query" for SQL query editor, "table" for independent full-screen table browse.
  kind?: "query" | "table";
  sql: string;
  result: QueryOutput | null;
  browseCtx: BrowseCtx | null;
  // Per-tab database context (Phase 26): each query keeps its own connection
  // and database so switching tabs never clobbers another query's context.
  connId: string;
  db: string | null;
  // 查询的虚拟 ID：作为历史版本组的分组键。同一 tab 里迭代执行的每次
  // 运行都归到同一组，历史面板按组展示（最新一条 + 可展开的历史版本）。
  qid: string;
  // Per-tab quick filter states
  filterConditions?: FilterCondition[];
  inlineFilters?: Record<string, { op: string; val: string }>;
  filterRowOpen?: boolean;
  /// Whether this tab is currently loading query/table data asynchronously.
  loading?: boolean;
  /// Whether an ad-hoc execution / paging / EXPLAIN is in flight for THIS tab.
  /// Kept per-tab (instead of one global flag) so a slow query in one tab can
  /// never mask results or the loading state of the other tabs.
  running?: boolean;
  /// performance.now() when the current execution/table load started. Drives
  /// the live elapsed label and survives tab switches (remounts the ticker
  /// without restarting the clock).
  busyStartedAt?: number;
  /// Last execution stats/banner for this specific tab.
  runInfo?: { kind: "ok" | "err" | "warn" | "info"; text: string } | null;
}

const genTabId = () => "t" + Math.random().toString(36).slice(2, 9);
const genQid = () => "g" + Math.random().toString(36).slice(2, 10);
const INITIAL_TAB = "t1";

const emptyForm = (): ConnInput => ({
  id: "",
  name: "",
  db_type: "mysql",
  host: "127.0.0.1",
  port: 3306,
  user: "",
  password: "",
  database: "",
  group_id: null,
  // --- SSL / TLS (#4) ---
  ssl_mode: "",
  ssl_ca: "",
  client_cert: "",
  client_key: "",
  // --- SSH tunnel / bastion (#5) ---
  ssh_host: "",
  ssh_port: 22,
  ssh_user: "",
  ssh_auth_kind: "password",
  ssh_password: "",
  ssh_private_key: "",
});

/// Build an error "result" the UI already knows how to render (redis variant
/// just shows `note` as a message line).
const errOut = (msg: string): QueryOutput => ({
  kind: "redis",
  command: "",
  lines: [],
  note: msg,
  truncated: false,
});

/// Formats an in-flight elapsed time. Sub-10s keeps one decimal so fast
/// queries don't look frozen at "0s"; longer runs switch to whole seconds,
/// then minutes.
function fmtElapsed(ms: number): string {
  const s = ms / 1000;
  if (s < 10) return `${s.toFixed(1)}s`;
  const total = Math.floor(s);
  if (total < 60) return `${total}s`;
  return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, "0")}s`;
}

/// Self-contained ticker for "执行中… 3.2s". Only mounted while a query is
/// in flight, so its 100ms interval re-renders just this label instead of
/// the whole App tree. `startedAt` anchors the clock to the execution's real
/// start, so switching tabs away and back doesn't reset the elapsed time.
function ElapsedTimer({ prefix = "", startedAt }: { prefix?: string; startedAt?: number }) {
  const [ms, setMs] = useState(() =>
    startedAt != null ? Math.max(0, performance.now() - startedAt) : 0
  );
  useEffect(() => {
    const t0 = startedAt ?? performance.now();
    const tick = () => setMs(Math.max(0, performance.now() - t0));
    tick();
    const id = window.setInterval(tick, 100);
    return () => window.clearInterval(id);
  }, [startedAt]);
  return <span className="run-elapsed">{prefix}{fmtElapsed(ms)}</span>;
}

/// Human-readable byte size for the table-volume tab ("12.4 MB").
function fmtBytes(n: number | null | undefined): string {
  if (n == null) return "—";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const digits = v >= 100 ? 0 : v >= 10 ? 1 : 2;
  return `${v.toFixed(digits)} ${units[i]}`;
}

export function App() {
  const [tree, setTree] = useState<TreeModel>({ environments: [] });
  const [selId, setSelId] = useState<string>("");
  // Currently selected connection/database in the TREE. This is only the
  // "intended" context — new queries inherit it, but each query tab keeps its
  // own connection/db (Phase 26), so selecting a node in the tree never
  // switches an existing query's context.
  const [selDb, setSelDb] = useState<string | null>(null);
  const [status, setStatus] = useState<StatusInfo>({
    llm_enabled: false,
    mask_enabled: true,
  });
  const [chat, setChat] = useState<ChatItem[]>([]);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [streaming, setStreaming] = useState(false);
  // Instant send guard. `streaming` is React state — a double-click fires the
  // second sendChat before the re-render lands, and two concurrent turns then
  // stream every token twice ("你好你好…/查询查询"). The ref flips
  // synchronously inside sendChat, so the second click is dropped immediately.
  // Released on chat-done / chat-error / invoke failure. 2026-08-12.
  const sendingRef = useRef(false);
  // --- Conversations (docs/chat-conversation-design.md) ----------------------
  // `convs` is the cached list backing the selector; `convId` is the active
  // conversation. Messages themselves live in `chat` (the transcript) and are
  // appended to the store when a turn finishes (§5.2) — the UI never persists
  // itself, so TUI/future clients share the same data.
  const [convs, setConvs] = useState<ConversationSummary[]>([]);
  const [convId, setConvId] = useState<string | null>(null);
  /// Live mirror of `chat` for the one-shot chat-done listener (registered
  /// once on mount, so it must not close over stale state).
  const chatRef = useRef<ChatItem[]>([]);
  chatRef.current = chat;
  const convIdRef = useRef<string | null>(null);
  convIdRef.current = convId;
  /// `convs` 的 ref 镜像：switchConv（useCallback，空依赖事件桥）需要读到
  /// 最新会话列表来恢复目标会话的 (连接, 库) 绑定，闭包 state 会过期。
  const convsRef = useRef<ConversationSummary[]>([]);
  convsRef.current = convs;
  /// 进行中任务（turn）的本地缓冲，按会话 id 键控（super-agent P2 并行任务）。
  /// 每个缓冲镜像旧 turnItemsRef 的单轮快照语义——ref 卡 + user 消息 + 流式
  /// assistant（plan/tools/usage 挂到最后一条 assistant 上），chat-done 时统一
  /// 补丁后落库并删除。同会话后端保证一次只有一个活动 turn，所以 conv_id
  /// 即唯一键；切走会话缓冲保留，切回时用它把进行中的流重新铺到视图上。
  const turnBufsRef = useRef<Map<string, TurnBuf>>(new Map());
  /// 任务面板（super-agent Ticket 桌面版）：task-update 事件驱动 + 打开时全量拉取。
  const [agentTasks, setAgentTasks] = useState<AgentTaskDto[]>([]);
  const [tasksOpen, setTasksOpen] = useState(false);
  /// Pending @-mention cards staged on the composer (P1, §6.1).
  const [pendingConvRefs, setPendingConvRefs] = useState<ConvRefCard[]>([]);
  /// 会话栏搜索词（数据库主工作区分组列表过滤）。
  const [convSearch, setConvSearch] = useState("");
  /// 会话栏（可收起）开合态，localStorage 记忆；默认展开——切会话是一级操作。
  const [convRailOpen, setConvRailOpen] = useState(
    () => localStorage.getItem("cq_conv_rail") !== "0",
  );
  /// 会话栏分组的折叠态（键 = `connId::db` 组键），localStorage 记忆：
  /// 库多的用户每次都要重新折同一批组太烦。收起的组在组头显示会话数。
  const [collapsedConvGroups, setCollapsedConvGroups] = useState<Set<string>>(
    () => {
      try {
        return new Set(
          JSON.parse(localStorage.getItem("cq_conv_collapsed") ?? "[]") as string[],
        );
      } catch {
        return new Set();
      }
    },
  );
  const toggleConvGroup = (key: string) => {
    setCollapsedConvGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      try {
        localStorage.setItem("cq_conv_collapsed", JSON.stringify([...next]));
      } catch {}
      return next;
    });
  };
  /// @-mention picker: open flag + filtered list cursor.
  const [atOpen, setAtOpen] = useState(false);
  const [atFilter, setAtFilter] = useState("");
  const [atIdx, setAtIdx] = useState(0);
  /// Message-level scope picker: after choosing a conversation, the user can
  /// drill into its messages and reference a single one (§6.1).
  const [convMsgPick, setConvMsgPick] = useState<ConversationSummary | null>(null);
  const [convMsgList, setConvMsgList] = useState<StoredChatMessage[]>([]);
  /// SQL staged on the composer, waiting to be sent with the next message
  /// (ADR: Chat 引用 SQL, 方案 B). Held here rather than pasted into the input
  /// box so it stays structured (connection + db travel with it) and reversible
  /// — dismissing a chip leaves the user's typed question untouched.
  const [pendingRefs, setPendingRefs] = useState<SqlReference[]>([]);
  /// A reference the user clicked to inspect in full (chips only show a head).
  const [refView, setRefView] = useState<SqlReference | null>(null);
  /// Id of the in-flight turn — the handle for cancelling it. Kept in a ref
  /// (not state) because the event listeners are registered once on mount and
  /// would otherwise close over a stale value.
  const turnIdRef = useRef<string | null>(null);
  /// The conn/db context this turn runs against, captured at send time and
  /// stamped onto the final assistant message so the reply remembers which DB
  /// its SQL targets (persisted in the message meta, survives restarts).
  const turnBindingRef = useRef<ChatDbBinding | null>(null);
  /// Pending write confirmations. A single ReAct round can emit several tool
  /// calls in parallel, so this is a queue: we show the head and answer them
  /// one at a time rather than stacking modals.
  const [confirmQueue, setConfirmQueue] = useState<ConfirmRequest[]>([]);
  /// Write-guardrail audit trail (ADR-AI-1 决策3), loaded on demand.
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditRows, setAuditRows] = useState<AuditRow[]>([]);
  /// Chat 中一键执行 SQL 的二次确认弹窗（防误触）
  const [chatSqlConfirm, setChatSqlConfirm] = useState<{
    sql: string;
    connId: string;
    db: string | null;
    connName: string;
    isWrite: boolean;
    resolve: (approved: boolean) => void;
  } | null>(null);
  const [form, setForm] = useState<ConnForm>({
    open: false,
    editing: false,
    cfg: emptyForm(),
    lockDbType: false,
  });
  const [formTab, setFormTab] = useState<"basic" | "ssl" | "ssh">("basic");
  const [testingConn, setTestingConn] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const addWrapRef = useRef<HTMLDivElement | null>(null);

  // --- Query tabs -----------------------------------------------------------
  const [tabs, setTabs] = useState<QueryTab[]>([
    {
      id: INITIAL_TAB,
      name: "查询 1",
      sql: "",
      result: null,
      browseCtx: null,
      connId: "",
      db: null,
      qid: genQid(),
    },
  ]);
  const [activeTabId, setActiveTabId] = useState<string>(INITIAL_TAB);
  // "More actions" dropdown (格式化 / 问 AI / 存为片段 / 历史 / 执行计划).
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) setMoreOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMoreOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [moreOpen]);

  // "引用到 Chat" dropdown on editor toolbar
  const [refMenuOpen, setRefMenuOpen] = useState(false);
  const refMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!refMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (refMenuRef.current && !refMenuRef.current.contains(e.target as Node)) setRefMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setRefMenuOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [refMenuOpen]);
  // Current page size for query results / table browse. Selectable 100..1000.
  const [pageSize, setPageSize] = useState<number>(PAGE_SIZE);
  // Raw text of the "jump to page" input (kept as string for controlled input).
  const [jumpPage, setJumpPage] = useState<string>("");
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;

  const [quickOpenOpen, setQuickOpenOpen] = useState(false);
  const [recentTables, setRecentTables] = useState<{ connId: string; db: string; table: string }[]>(() => {
    try {
      const raw = localStorage.getItem("cq_recent_tables");
      return raw ? JSON.parse(raw).slice(0, 5) : [];
    } catch {
      return [];
    }
  });

  const removeRecentTable = useCallback((connId: string, db: string, table: string) => {
    setRecentTables((prev) => {
      const next = prev.filter((x) => !(x.connId === connId && x.db === db && x.table === table)).slice(0, 5);
      try {
        localStorage.setItem("cq_recent_tables", JSON.stringify(next));
      } catch {}
      return next;
    });
  }, []);

  const clearRecentTables = useCallback(() => {
    setRecentTables([]);
    try {
      localStorage.removeItem("cq_recent_tables");
    } catch {}
  }, []);

  const [targetFocus, setTargetFocus] = useState<{ connId: string; db: string; table?: string } | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setFilterRowVisible((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "p") {
        e.preventDefault();
        setQuickOpenOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Phase 26: per-tab database picker. The active query tab's DB is changed
  // through this popup (not by clicking the tree) to avoid accidental context
  // switches between queries.
  const [dbPickerOpen, setDbPickerOpen] = useState(false);
  const [dbMemoryOpen, setDbMemoryOpen] = useState(false);
  const [agentTraceOpen, setAgentTraceOpen] = useState(false);
  const [mcpInstallOpen, setMcpInstallOpen] = useState(false);
  // Per-opener callback for the db picker. The same modal is used from
  // two places with different intents:
  //   • SQL editor area → wants to update the active tab's context
  //   • Chat + menu     → wants to update the chat's own context
  // (without disturbing the SQL tab, which is what the original
  // behaviour did — picking from the chat "jumped" to the query area).
  // When null we fall back to the SQL-editor default (changeTabContext).
  const [dbPickerCallback, setDbPickerCallback] = useState<
    ((connId: string, db: string | null) => void) | null
  >(null);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<QueryItem[]>([]);
  const [historyTab, setHistoryTab] = useState<"history" | "snippet">("history");
  const [historySearch, setHistorySearch] = useState("");
  const [historyConn, setHistoryConn] = useState<string>("");
  // 展开的版本组（组头 id → 显示其历史版本列表）
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const toggleGroup = (key: string) =>
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const editorRef = useRef<EditorHandle | null>(null);
  // Editor right-click menu (Navicat-style): where to show it + whether text
  // is selected (drives cut/copy/delete/case/"run selection" enabled state).
  const [editorMenu, setEditorMenu] = useState<{
    x: number;
    y: number;
    hasSel: boolean;
  } | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  // --- Inline cell editing (ADR-018) + INSERT/DELETE (ADR-019) ------------
  // `edits` is an overlay keyed by row index -> column index -> new value.
  // The underlying `result.rows` always holds the DB snapshot, so locating a
  // row for writes uses the original primary-key values, never the edited ones.
  const [edits, setEdits] = useState<Record<number, Record<number, string>>>({});
  // Row indices marked for deletion. The row is still displayed (struck-through)
  // until "保存修改" commits the DELETE.
  const [deletes, setDeletes] = useState<Set<number>>(new Set());
  // Pending insert rows. Each entry is a column-index -> value map. Cells left
  // empty are omitted from the INSERT so DB defaults (AUTO_INCREMENT etc) apply.
  const [inserts, setInserts] = useState<Record<number, string>[]>([]);
  const [editing, setEditing] = useState<{ ri: number; ci: number } | null>(null);
  const [draft, setDraft] = useState("");

  // --- Row multi-select + copy menu (Phase 20) -----------------------------
  // `selRows` holds result-row indices selected for copy (JSON / INSERT / UPDATE).
  const [selRows, setSelRows] = useState<Set<number>>(new Set());
  // `selCols` mirrors `selRows` for column headers: Ctrl/Cmd+click toggles,
  // Shift+click takes the anchor range, right-click pins the menu's columns.
  const [selCols, setSelCols] = useState<Set<number>>(new Set());
  // Single-cell selection (set by clicking a data cell; cleared on row/column
  // selection). Drives the .cell-selected highlight independently of rows/cols.
  const [selCell, setSelCell] = useState<{ ri: number; ci: number } | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    rows: number[];
    cell?: { ri: number; ci: number };
    col?: number;
  } | null>(null);
  // Hover preview of a clipped result cell. Only shown when the cell's content
  // overflows its 360px max-width, so short cells stay clean. Positioned with
  // fixed coords + clamped to the viewport after mount.
  const [cellTip, setCellTip] = useState<{ text: string; x: number; y: number; maxW: number } | null>(null);
  const cellTipRef = useRef<HTMLDivElement>(null);
  // Hover-tip hide timer. We keep a small grace period so moving the cursor
  // from the cell onto the tip (or back) doesn't instantly clear it — this is
  // what made the tip "disappear when you move onto it" before.
  const cellTipHideTimer = useRef<number | null>(null);
  const cancelCellTipHide = () => {
    if (cellTipHideTimer.current != null) {
      clearTimeout(cellTipHideTimer.current);
      cellTipHideTimer.current = null;
    }
  };
  const scheduleCellTipHide = () => {
    cancelCellTipHide();
    cellTipHideTimer.current = window.setTimeout(() => setCellTip(null), 160);
  };
  // Stable cell-detail viewer. Unlike the hover tooltip, this works even when
  // the Chat panel covers the right side of the result grid — you can open it
  // via double-click or the right-click context menu.
  const [cellView, setCellView] = useState<{ ri: number; ci: number; text: string } | null>(null);
  useEffect(() => {
    if (cellTip && cellTipRef.current) {
      const el = cellTipRef.current;
      const r = el.getBoundingClientRect();
      let x = cellTip.x;
      let y = cellTip.y;
      if (x + r.width > window.innerWidth - 8) x = window.innerWidth - r.width - 8;
      if (y + r.height > window.innerHeight - 8) y = window.innerHeight - r.height - 8;
      if (x < 8) x = 8;
      if (y < 8) y = 8;
      el.style.left = `${x}px`;
      el.style.top = `${y}px`;
    }
  }, [cellTip]);
  const [toast, setToast] = useState<string | null>(null);
  const lastAnchorRef = useRef(0);
  // Shift-range anchor for column-header selection (mirrors lastAnchorRef).
  const lastColAnchorRef = useRef(0);

  // Drag-to-select (marquee) for the result grid: hold left mouse and move
  // across rows to select a continuous range. Sits alongside the click / Ctrl /
  // Shift selection handled in onRowClick below.
  const dragRef = useRef<{ anchor: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    const up = () => {
      if (dragRef.current) {
        dragRef.current = null;
        setDragging(false);
      }
    };
    window.addEventListener("mouseup", up);
    return () => window.removeEventListener("mouseup", up);
  }, []);

  // 桌面原生体验守卫：
  // 1. 全局拦截空白区域的 Webview 默认右键菜单（刷新、后退、前进、检查等），仅对真实输入框（input / textarea）放行原生剪贴板菜单；
  // 2. 拦截 .result-table 与 .editor 上的右键 mousedown，防止 macOS WKWebView 弹出原生 Paste 气泡覆盖自定义菜单。
  useEffect(() => {
    const isTextInput = (t: EventTarget | null) => {
      const el = t as HTMLElement | null;
      return !!el?.closest?.("input, textarea, [contenteditable='true']");
    };
    const inScope = (t: EventTarget | null) => {
      const el = t as HTMLElement | null;
      return !!el?.closest?.(".result-table") || !!el?.closest?.(".editor");
    };
    const onMouseDown = (e: MouseEvent) => {
      if ((e.button === 2 || e.ctrlKey) && inScope(e.target)) {
        e.preventDefault();
      }
    };
    const onCtx = (e: MouseEvent) => {
      // 仅在真实输入框上保留系统原生菜单，其余所有区域（空白页、侧边栏、状态栏等）均彻底禁用刷新/后退默认菜单
      if (!isTextInput(e.target)) {
        e.preventDefault();
      }
    };
    document.addEventListener("mousedown", onMouseDown, true);
    document.addEventListener("contextmenu", onCtx, true);
    return () => {
      document.removeEventListener("mousedown", onMouseDown, true);
      document.removeEventListener("contextmenu", onCtx, true);
    };
  }, []);

  // --- Table structure view (ADR-020) --------------------------------------
  // When set, the result panel renders a structure view (columns, indexes,
  // DDL) instead of the data grid. Cleared on tab switch, new query, browse.
  const [structureView, setStructureView] =
    useState<{ connId: string; db: string; table: string; data: TableStructure } | null>(null);
  // 数据体量 tab: exact COUNT(*) result (only on explicit click — full scan on
  // big tables) and a refresh flag. `key` pins the count to one (conn, db,
  // table) so switching tables never shows a stale number.
  const [exactRowCount, setExactRowCount] = useState<{
    key: string;
    loading: boolean;
    value: number | null;
    error: string | null;
  } | null>(null);
  const [structRefreshing, setStructRefreshing] = useState(false);

  // --- Table relationship view (ER simplified, ADR-021) -------------------
  // When set, the result panel shows a list of foreign-key relationships for
  // the entire database or filtered by current table. Cleared alongside other views.
  const [relationshipView, setRelationshipView] =
    useState<{ connId: string; db: string; fks: ForeignKeyInfo[]; table?: string | null } | null>(null);
  const [relFilterMode, setRelFilterMode] = useState<"current" | "all">("current");
  const [relSearch, setRelSearch] = useState<string>("");
  const [relViewMode, setRelViewMode] = useState<"table" | "diagram">("table");

  // --- Result sub-tabs (Phase 18) -----------------------------------------
  // Unifies the three result-panel views behind a Chat2DB-style tab strip:
  // "data" (grid) | "structure" (columns/indexes/DDL) | "relation" (FK map).
  // Structure/relation data live in the *_View states above; this just picks
  // which one the body renders.
  const [resultTab, setResultTab] =
    useState<"data" | "structure" | "relation" | "explain">("data");
  const [structSubTab, setStructSubTab] =
    useState<"columns" | "indexes" | "volume" | "ddl">("columns");
  // EXPLAIN execution-plan visualisation (#6), populated by `explainQuery`.
  const [explainView, setExplainView] = useState<ExplainVisual | null>(null);

  // --- Result grid filter / sort / search (#3) ---
  // All operate on the in-memory current page only (no server round-trip).
  const [gridSearch, setGridSearch] = useState("");
  const [gridCase, setGridCase] = useState(false);
  const [gridSort, setGridSort] = useState<{ col: number; dir: "asc" | "desc" } | null>(null);
  // Per-column filter: op ∈ contains|equals|nequals|empty|notempty|range.
  const [colFilters, setColFilters] = useState<Record<number, { op: string; val: string; val2?: string }>>({});
  // --- Navicat-style quick filter & inline filter row ---
  const tabFiltersRef = useRef<
    Record<
      string,
      {
        conditions: FilterCondition[];
        inlineFilters: Record<string, { op: string; val: string }>;
        filterRowOpen: boolean;
      }
    >
  >({});
  const [filterConditions, setFilterConditions] = useState<FilterCondition[]>([]);
  const [inlineColFilters, setInlineColFilters] = useState<Record<string, { op: string; val: string }>>({});
  const [filterRowVisible, setFilterRowVisible] = useState(true);
  // Export dropdown (CSV / Excel / JSON) — replaces single-button CSV export.
  const [exportOpen, setExportOpen] = useState(false);
  // Multi-result-set: when the user runs multiple statements (separated by ;),
  // each result set is stored here and shown as a sub-tab (③ enhancement).
  // `multiResultsTabId` pins the sub-tabs to the tab that produced them, so a
  // background batch in tab A never renders inside tab B.
  const [multiResults, setMultiResults] = useState<QueryOutput[] | null>(null);
  const [multiResultsTabId, setMultiResultsTabId] = useState<string | null>(null);
  const [multiResultIdx, setMultiResultIdx] = useState(0);

  // --- DBX-inspired enhancements ------------------------------------------
  // Transpose View state (row-column swap for wide records)
  const [isTransposed, setIsTransposed] = useState(false);
  const [transposeRowIdx, setTransposeRowIdx] = useState(0);
  const [transposeFilter, setTransposeFilter] = useState("");

  // Result Pane Collapse state (Floating pill affordance to restore)
  const [resultCollapsed, setResultCollapsed] = useState(false);

  // AI Chat Maximize Canvas state (fullscreen / focused reasoning mode)
  const [chatMaximized, setChatMaximized] = useState(false);

  // --- Inline AI Composer (Cmd+K) -----------------------------------------
  const [inlineAiOpen, setInlineAiOpen] = useState(false);
  const [inlineAiGenerating, setInlineAiGenerating] = useState(false);
  const [inlineAiThinking, setInlineAiThinking] = useState(false);
  const [inlineAiGenerated, setInlineAiGenerated] = useState(false);
  const [inlineAiSelectedSql, setInlineAiSelectedSql] = useState("");
  const inlineAiSnapshotRef = useRef<{
    from: number;
    to: number;
    currentEnd: number;
    origText: string;
    streamedText: string;
  } | null>(null);
  const handleOpenInlineAiRef = useRef<() => void>(() => {});

  // --- Bottom status bar / console (Phase 18) -----------------------------
  // Last operation feedback: timing, affected/returned rows, errors. Replaces
  // the old "run and hope" silence — DBeaver/TablePlus/DataGrip all have one.
  const [runInfo, _setRunInfo] = useState<{ kind: "ok" | "err" | "warn" | "info"; text: string } | null>(null);
  const setRunInfo = useCallback((info: { kind: "ok" | "err" | "warn" | "info"; text: string } | null) => {
    _setRunInfo(info);
    const curId = activeTabIdRef.current;
    setTabs((prev) =>
      prev.map((t) => (t.id === curId ? { ...t, runInfo: info } : t))
    );
  }, []);

  // --- Collapsible AI panel + theme (Phase 18) ----------------------------
  const [chatOpen, setChatOpen] = useState<boolean>(() => {
    const v = localStorage.getItem("cq_chat_open");
    return v === null ? true : v === "1";
  });
  const [chatWidth, setChatWidth] = useState<number>(() => {
    const v = localStorage.getItem("cq_chat_width");
    const n = v ? parseInt(v, 10) : NaN;
    return Number.isFinite(n) && n >= 220 && n <= 600 ? n : 360;
  });
  // Left sidebar width (px). Defaults to the CSS token value (248) until the
  // user drags the splitter; persisted so the layout survives restarts.
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const v = localStorage.getItem("cq_sidebar_width");
    const n = v ? parseInt(v, 10) : NaN;
    return Number.isFinite(n) && n >= 200 && n <= 480 ? n : 248;
  });
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    const v = localStorage.getItem("cq_theme");
    return v === "light" ? "light" : "dark";
  });

  // --- Per-call query timeout (seconds) ----------------------------------
  // User preference mirrored from `getQueryTimeoutSecs()` in `api.ts`. The
  // setter also writes to localStorage; `api.executeQuery` always reads the
  // latest value on invoke, so a tweak in settings takes effect on the next
  // query without a reload. 2026-08-17.
  const [queryTimeoutSecs, setQueryTimeoutSecs] = useState<number>(
    () => {
      const raw = localStorage.getItem("cq_query_timeout_secs");
      const n = raw == null ? NaN : Number(raw);
      if (!Number.isFinite(n) || n <= 0) return 300;
      return Math.min(1800, Math.max(1, Math.floor(n)));
    }
  );
  const [queryHistoryLimit, setQueryHistoryLimit] = useState<number>(() => {
    const raw = localStorage.getItem("cq_query_history_limit");
    const n = raw == null ? NaN : Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 200;
    return Math.min(5000, Math.max(10, Math.floor(n)));
  });

  // --- Software Version & Update Checker ----------------------------------
  // 恢复为正常生产模式：仅当远程 OSS 存在比当前安装版本更高的新版本时，才显示更新提示
  const DEBUG_FORCE_SHOW_UPDATE = false;

  const [latestRelease, setLatestRelease] = useState<LatestReleaseInfo | null>(null);
  const [hasNewVersion, setHasNewVersion] = useState<boolean>(false);
  const [updateDismissed, setUpdateDismissed] = useState<boolean>(false);
  const [showUpdateModal, setShowUpdateModal] = useState<boolean>(false);

  const checkForUpdates = useCallback(async (manual = false) => {
    try {
      const res = await fetch(`${OSS_LATEST_RELEASE_URL}?t=${Date.now()}`);
      if (!res.ok) throw new Error("网络连接失败");
      const data: LatestReleaseInfo = await res.json();
      if (data && data.version) {
        setLatestRelease(data);
        const isNewer = compareVersions(data.version, CURRENT_APP_VERSION) > 0;
        if (isNewer || DEBUG_FORCE_SHOW_UPDATE) {
          setHasNewVersion(true);
          setUpdateDismissed(false);
          if (manual) setShowUpdateModal(true);
        } else if (manual) {
          alert(`当前已是最新版本 (v${CURRENT_APP_VERSION})`);
        }
      }
    } catch {
      if (manual) {
        alert("检查更新失败，请检查网络连接");
      }
    }
  }, []);

  useEffect(() => {
    checkForUpdates(false);
    // 挂载用于演示和查看效果的调试触发函数
    (window as unknown as { __previewNewVersion?: () => void }).__previewNewVersion = () => {
      setLatestRelease({
        version: "0.2.0",
        tag: "v0.2.0",
        notes: `• 🚀 新增支持应用内极速无感热更新，下载完毕一键重启即可完成版本升级
• 🛡️ 集成 Ed25519 官方数字签名与防篡改校验，守护安装包完整性
• 📊 增强 Tab 栏数据库树形分组与超长页签平滑横向滚动能力
• ⚡ 优化大结果集表格渲染性能，降低内存峰值占用并支持一键释放缓存
• 🛠️ 修复连接导入导出与 Windows 单实例多开场景下的兼容性问题`,
        release_date: new Date().toISOString(),
        platforms: {
          "macos-arm64": {
            name: "智询_0.2.0_aarch64.dmg",
            size: "10.2 MB",
            url: "https://chatquery.oss-cn-shenzhen.aliyuncs.com/chatquery/releases/latest.json"
          },
          "windows-installer": {
            name: "智询_0.2.0_x64-setup.exe",
            size: "12.5 MB",
            url: "https://chatquery.oss-cn-shenzhen.aliyuncs.com/chatquery/releases/latest.json"
          }
        },
        files: [
          {
            name: "智询_0.2.0_aarch64.dmg",
            platform: "macos-arm64",
            size: "10.2 MB",
            url: "https://chatquery.oss-cn-shenzhen.aliyuncs.com/chatquery/releases/latest.json"
          },
          {
            name: "智询_0.2.0_x64-setup.exe",
            platform: "windows-installer",
            size: "12.5 MB",
            url: "https://chatquery.oss-cn-shenzhen.aliyuncs.com/chatquery/releases/latest.json"
          },
          {
            name: "智询_免安装绿色版.exe",
            platform: "windows-portable",
            size: "11.8 MB",
            url: "https://chatquery.oss-cn-shenzhen.aliyuncs.com/chatquery/releases/latest.json"
          }
        ]
      });
      setHasNewVersion(true);
      setUpdateDismissed(false);
      console.log("🚀 [Demo] 已激活 v0.2.0 新版本更新提示预览！");
    };
  }, [checkForUpdates]);

  // --- Resizable chat panel -----------------------------------------------
  const appContainerRef = useRef<HTMLDivElement>(null);
  const isResizingChat = useRef(false);
  const startChatX = useRef(0);
  const startChatW = useRef(360);
  const chatRafId = useRef<number | null>(null);
  const latestChatW = useRef(chatWidth);
  const onChatResizeMove = useCallback((e: MouseEvent) => {
    if (!isResizingChat.current) return;
    const delta = startChatX.current - e.clientX; // dragging left expands chat
    const next = Math.min(600, Math.max(220, startChatW.current + delta));
    latestChatW.current = next;
    if (chatRafId.current === null) {
      chatRafId.current = requestAnimationFrame(() => {
        if (appContainerRef.current) {
          appContainerRef.current.style.setProperty("--chat-width-val", `${latestChatW.current}px`);
        }
        chatRafId.current = null;
      });
    }
  }, []);
  const stopChatResize = useCallback(() => {
    if (isResizingChat.current) {
      isResizingChat.current = false;
      if (chatRafId.current !== null) cancelAnimationFrame(chatRafId.current);
      document.body.classList.remove("dragging-h");
      document.removeEventListener("mousemove", onChatResizeMove);
      document.removeEventListener("mouseup", stopChatResize);
      setChatWidth(latestChatW.current);
    }
  }, [onChatResizeMove]);
  const startChatResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    isResizingChat.current = true;
    startChatX.current = e.clientX;
    startChatW.current = chatWidth;
    latestChatW.current = chatWidth;
    document.body.classList.add("dragging-h");
    document.addEventListener("mousemove", onChatResizeMove);
    document.addEventListener("mouseup", stopChatResize);
  }, [chatWidth, onChatResizeMove, stopChatResize]);

  // Persist chat width when the drag ends.
  useEffect(() => {
    if (!isResizingChat.current) {
      localStorage.setItem("cq_chat_width", String(chatWidth));
    }
  }, [chatWidth]);

  // --- Resizable sidebar (same rAF + CSS-variable pattern as the chat) -----
  const isResizingSidebar = useRef(false);
  const startSidebarX = useRef(0);
  const startSidebarW = useRef(248);
  const sidebarRafId = useRef<number | null>(null);
  const latestSidebarW = useRef(248);
  const onSidebarResizeMove = useCallback((e: MouseEvent) => {
    if (!isResizingSidebar.current) return;
    const delta = e.clientX - startSidebarX.current;
    const next = Math.min(480, Math.max(200, startSidebarW.current + delta));
    latestSidebarW.current = next;
    if (sidebarRafId.current === null) {
      sidebarRafId.current = requestAnimationFrame(() => {
        if (appContainerRef.current) {
          appContainerRef.current.style.setProperty("--sidebar-w", `${latestSidebarW.current}px`);
        }
        sidebarRafId.current = null;
      });
    }
  }, []);
  const stopSidebarResize = useCallback(() => {
    if (isResizingSidebar.current) {
      isResizingSidebar.current = false;
      if (sidebarRafId.current !== null) cancelAnimationFrame(sidebarRafId.current);
      document.body.classList.remove("dragging-h");
      document.removeEventListener("mousemove", onSidebarResizeMove);
      document.removeEventListener("mouseup", stopSidebarResize);
      setSidebarWidth(latestSidebarW.current);
    }
  }, [onSidebarResizeMove]);
  const startSidebarResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    isResizingSidebar.current = true;
    startSidebarX.current = e.clientX;
    startSidebarW.current = sidebarWidth;
    latestSidebarW.current = sidebarWidth;
    document.body.classList.add("dragging-h");
    document.addEventListener("mousemove", onSidebarResizeMove);
    document.addEventListener("mouseup", stopSidebarResize);
  }, [sidebarWidth, onSidebarResizeMove, stopSidebarResize]);

  // Persist sidebar width when the drag ends.
  useEffect(() => {
    if (!isResizingSidebar.current) {
      localStorage.setItem("cq_sidebar_width", String(sidebarWidth));
    }
  }, [sidebarWidth]);

  // --- Editor vertical height splitter (高性能 rAF + CSS Variable 零延迟拖拽) ----------
  const [editorPercent, setEditorPercent] = useState<number>(() => {
    const saved = localStorage.getItem("cq_editor_percent");
    const parsed = saved ? parseFloat(saved) : 50;
    return isNaN(parsed) || parsed < 15 || parsed > 85 ? 50 : parsed;
  });
  const isResizingV = useRef(false);
  const startY = useRef(0);
  const startPercent = useRef(50);
  const appMainRef = useRef<HTMLElement>(null);

  const startVResize = useCallback((e: ReactMouseEvent) => {
    e.preventDefault();
    isResizingV.current = true;
    startY.current = e.clientY;
    startPercent.current = editorPercent;
    let latestPercent = editorPercent;
    let rafId: number | null = null;

    document.body.classList.add("dragging-v");

    const onMove = (me: MouseEvent) => {
      if (!isResizingV.current || !appMainRef.current) return;
      const rect = appMainRef.current.getBoundingClientRect();
      const totalH = rect.height;
      if (totalH <= 0) return;
      const deltaY = me.clientY - startY.current;
      const deltaPercent = (deltaY / totalH) * 100;
      latestPercent = Math.min(85, Math.max(15, startPercent.current + deltaPercent));

      if (rafId === null) {
        rafId = requestAnimationFrame(() => {
          if (appMainRef.current) {
            appMainRef.current.style.setProperty("--editor-flex", `${latestPercent}%`);
          }
          rafId = null;
        });
      }
    };

    const onUp = () => {
      if (isResizingV.current) {
        isResizingV.current = false;
        if (rafId !== null) cancelAnimationFrame(rafId);
        document.body.classList.remove("dragging-v");
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        setEditorPercent(latestPercent);
      }
    };

    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }, [editorPercent]);

  useEffect(() => {
    localStorage.setItem("cq_editor_percent", String(editorPercent));
  }, [editorPercent]);

  // --- LLM vendor/key/model settings (Phase 19) --------------------------
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Settings is a left-nav module switcher: each module opens its own config
  // page on the right. Keeping this as explicit buttons (not a <select>
  // dropdown) makes the module list scannable and easy to extend.
  const [settingsTab, setSettingsTab] = useState<
    "model" | "key" | "general" | "kb" | "assistant" | "sync" | "memory" | "scripts"
  >("model");
  const [gitSyncConfig, setGitSyncConfig] = useState<GitSyncConfigDto | null>(null);
  const [gitUrl, setGitUrl] = useState("");
  const [gitEncryptionKey, setGitEncryptionKey] = useState("");
  const [syncConnections, setSyncConnections] = useState(true);
  const [syncModels, setSyncModels] = useState(true);
  const [syncSnippets, setSyncSnippets] = useState(true);
  const [syncHistory, setSyncHistory] = useState(false);
  const [gitSyncTesting, setGitSyncTesting] = useState(false);
  const [gitSyncBackingUp, setGitSyncBackingUp] = useState(false);
  const [gitSyncRestoring, setGitSyncRestoring] = useState(false);
  const [gitSyncMsg, setGitSyncMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [gitTestStatus, setGitTestStatus] = useState<"idle" | "testing" | "success" | "error">("idle");
  const [gitTestMsg, setGitTestMsg] = useState<string | null>(null);
  const [showRestoreConfirm, setShowRestoreConfirm] = useState(false);
  const [versionModalOpen, setVersionModalOpen] = useState(false);
  const [backupVersions, setBackupVersions] = useState<BackupVersionDto[]>([]);
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [rollingBackHash, setRollingBackHash] = useState<string | null>(null);
  const [presets, setPresets] = useState<VendorPreset[]>([]);
  const [llmCfg, setLlmCfg] = useState<LlmConfigDto | null>(null);
  const [vendorProfiles, setVendorProfiles] = useState<VendorProfileDto[]>([]);
  const [cachedScripts, setCachedScripts] = useState<DbScript[]>([]);
  const [autoHealing, setAutoHealing] = useState(false);

  const refreshScripts = useCallback(async () => {
    try {
      const list = await api.listDbScripts();
      setCachedScripts(list);
    } catch {}
  }, []);
  // Composer toolbar state — + menu, model dropdown.
  const [plusOpen, setPlusOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!plusOpen && !modelOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (plusOpen && plusMenuRef.current && !plusMenuRef.current.contains(t) &&
          !(e.target as HTMLElement | null)?.closest?.(".composer-plus")) {
        setPlusOpen(false);
      }
      if (modelOpen && modelMenuRef.current && !modelMenuRef.current.contains(t) &&
          !(e.target as HTMLElement | null)?.closest?.(".composer-model")) {
        setModelOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPlusOpen(false);
        setModelOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [plusOpen, modelOpen]);

  // When the model dropdown opens, scroll the previously selected
  // model into view so the user can "continue choosing" from where
  // they left off (especially useful with a long vendor list). We
  // wait a microtask so the <ul> is actually in the DOM and laid
  // out before measuring.
  const modelMenuListRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!modelOpen) return;
    const id = window.setTimeout(() => {
      const list = modelMenuListRef.current;
      if (!list) return;
      const active = list.querySelector(".composer-model-item.active");
      if (active && "scrollIntoView" in active) {
        // `block: "nearest"` keeps the scroll minimal — only nudges
        // the list if the active item is actually off-screen.
        (active as HTMLElement).scrollIntoView({ block: "nearest" });
      }
    }, 0);
    return () => window.clearTimeout(id);
  }, [modelOpen, llmCfg?.vendor, llmCfg?.model]);
  // Display label for the current model: "<供应商名> · <model>" when
  // configured, "选择模型" otherwise. The supplier name is resolved
  // in this order:
  //   1. user vendor profile (vendorProfiles[].name) — the user-defined
  //      name like "腾讯 TokenHub"
  //   2. preset label (presets[].label) — the built-in "OpenAI" /
  //      "阿里云通义千问" / etc. (in case some legacy config still
  //      points at a preset id)
  //   3. raw llmCfg.provider or vendor id as a last-resort fallback
  // Previously this used `llmCfg.provider` (the protocol name like
  // "openai" / "anthropic") which gave a confusing label like
  // "openai · hy3" for a user vendor that's actually called 腾讯 TokenHub.
  const currentModelLabel = () => {
    if (!llmCfg?.model) return "选择模型";
    const userVendor = vendorProfiles.find((p) => p.id === llmCfg.vendor);
    if (userVendor) return `${userVendor.name} · ${llmCfg.model}`;
    const preset = presets.find((p) => p.id === llmCfg.vendor);
    if (preset) return `${preset.label || preset.provider} · ${llmCfg.model}`;
    return `${llmCfg.provider || llmCfg.vendor} · ${llmCfg.model}`;
  };
  // Vendor-profile management state. `editingVendor` is the id of the
  // currently selected profile in the settings list, or null when the
  // user is creating a new one. `vendorDraft` is the in-progress form.
  const [editingVendor, setEditingVendor] = useState<string | null>(null);
  // The auto-pick effect below would otherwise steal back the selection
  // every time the user clicks "+ 添加供应商" (which sets editingVendor to
  // null). This ref is the "I really want to create, don't auto-pick"
  // latch. It's reset to false whenever the user explicitly picks an
  // existing vendor from the list (or after a successful add / delete).
  const userWantsCreate = useRef(false);
  // When the user opens the model tab without a selection, auto-pick the
  // first vendor so the right pane is never blank after the list loads.
  useEffect(() => {
    if (userWantsCreate.current) return;
    if (editingVendor === null && vendorProfiles.length > 0) {
      setEditingVendor(vendorProfiles[0].id);
      setVendorDraft({
        name: vendorProfiles[0].name,
        base_url: vendorProfiles[0].base_url,
        api_key: "",
        api_format: (vendorProfiles[0].api_format as "openai" | "anthropic") || "openai",
        models: vendorProfiles[0].models.map((m) => ({ name: m.name })),
        newModel: "",
      });
    }
  }, [editingVendor, vendorProfiles]);
  const [vendorDraft, setVendorDraft] = useState<{
    name: string;
    base_url: string;
    api_key: string;
    api_format: "openai" | "anthropic";
    /** In-progress model list — the source of truth for the 模型列表
     * section in BOTH edit and create mode. In edit mode it's synced
     * from `vendorProfiles[i].models` on select; in create mode it
     * starts as `[]` and grows as the user types. Each add/delete
     * updates this list locally; in edit mode we also persist via
     * `saveModelAlias`; in create mode the list is included in the
     * final "添加供应商" save. */
    models: { name: string }[];
    /** Current value of the "添加 model" input. */
    newModel: string;
  }>({
    name: "",
    base_url: "https://api.openai.com/v1",
    api_key: "",
    api_format: "openai",
    models: [],
    newModel: "",
  });
  // Preset popover open state — only used in CREATE mode. The presets are
  // loaded once when the settings dialog opens and live in `presets`.
  const [presetMenuOpen, setPresetMenuOpen] = useState(false);
  // In-flight state for the "添加供应商" button — prevents double
  // submission and drives the "添加中…" label + spinner.
  const [creating, setCreating] = useState(false);
  // Close the preset popover when the user clicks outside of it.
  useEffect(() => {
    if (!presetMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && t.closest(".field-preset-trigger, .field-preset-menu")) return;
      setPresetMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [presetMenuOpen]);

  // --- Connection encryption key K (#0) ---
  const [keyStatus, setKeyStatus] = useState<KeyStatus>({ configured: false });
  const [keyField, setKeyField] = useState("");
  const [keyMsg, setKeyMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // Configure or rotate the connection key K. An empty field resets K back to
  // the default KEK (behaves like a pre-#0 install).
  const saveKey = async () => {
    setKeyMsg(null);
    try {
      await api.setEncryptionKey(keyField);
      setKeyStatus(await api.getKeyStatus());
      setKeyField("");
      setKeyMsg({ ok: true, text: "密钥已保存，所有连接已重加密" });
    } catch (e) {
      setKeyMsg({ ok: false, text: String(e) });
    }
  };

  // Load vendor presets + current config when the settings dialog opens.
  // Sequencing: listModelAliases() FIRST because it may trigger a backend
  // "reconcile" that rewrites LlmConfig.vendor (legacy preset id → fresh
  // profile id). Only after that completes should we read the (now
  // aligned) LlmConfig. If we read in parallel, the frontend sees the
  // pre-reconcile LlmConfig and the auto-save apply check fails.
  const openSettings = useCallback(async () => {
    try {
      const profiles = await api.listModelAliases();
      setVendorProfiles(profiles);
      const [ps, cfg, ks, syncCfg] = await Promise.all([
        api.getVendorPresets(),
        api.getLlmConfig(),
        api.getKeyStatus(),
        api.getGitSyncConfig().catch(() => null),
      ]);
      setPresets(ps);
      setLlmCfg(cfg);
      setKeyStatus(ks);
      if (syncCfg) {
        setGitSyncConfig(syncCfg);
        setGitUrl(syncCfg.git_url);
        setSyncConnections(syncCfg.sync_connections);
        setSyncModels(syncCfg.sync_models);
        setSyncSnippets(syncCfg.sync_snippets);
        setSyncHistory(syncCfg.sync_history);
      }
    } catch (e) {
      showToast("加载设置失败: " + String(e));
    }
    setSettingsTab("model");
    setSettingsOpen(true);
  }, []);

  const handleSaveGitSync = async () => {
    try {
      setGitSyncMsg(null);
      await api.saveGitSyncConfig({
        git_url: gitUrl,
        encryption_key: gitEncryptionKey ? gitEncryptionKey : undefined,
        sync_connections: syncConnections,
        sync_models: syncModels,
        sync_snippets: syncSnippets,
        sync_history: syncHistory,
      });
      const updated = await api.getGitSyncConfig();
      setGitSyncConfig(updated);
      setGitEncryptionKey("");
      setGitSyncMsg({ ok: true, text: "同步设置已保存" });
    } catch (e) {
      setGitSyncMsg({ ok: false, text: "保存失败: " + String(e) });
    }
  };

  const handleTestGitConnection = async () => {
    if (!gitUrl.trim()) {
      setGitTestStatus("error");
      setGitTestMsg("请先输入 Git 仓库地址");
      setGitSyncMsg({ ok: false, text: "请先输入 Git 仓库地址" });
      showToast("请先输入 Git 仓库地址");
      return;
    }
    setGitSyncTesting(true);
    setGitTestStatus("testing");
    setGitTestMsg(null);
    setGitSyncMsg(null);
    try {
      const res = await api.testGitConnection(gitUrl);
      setGitTestStatus("success");
      setGitTestMsg(res);
      setGitSyncMsg({ ok: true, text: res });
      showToast("✓ " + res);
    } catch (e) {
      const err = String(e);
      setGitTestStatus("error");
      setGitTestMsg(err);
      setGitSyncMsg({ ok: false, text: err });
      showToast("✗ 连接测试失败");
    } finally {
      setGitSyncTesting(false);
    }
  };

  const handleBackupToGit = async () => {
    if (!gitUrl.trim()) {
      setGitSyncMsg({ ok: false, text: "请先输入 Git 仓库地址" });
      return;
    }
    setGitSyncBackingUp(true);
    setGitSyncMsg(null);
    try {
      await api.saveGitSyncConfig({
        git_url: gitUrl,
        encryption_key: gitEncryptionKey ? gitEncryptionKey : undefined,
        sync_connections: syncConnections,
        sync_models: syncModels,
        sync_snippets: syncSnippets,
        sync_history: syncHistory,
      });
      const res = await api.backupToGit(gitEncryptionKey || undefined);
      const updated = await api.getGitSyncConfig();
      setGitSyncConfig(updated);
      setGitEncryptionKey("");
      setGitSyncMsg({ ok: res.success, text: res.message });
    } catch (e) {
      setGitSyncMsg({ ok: false, text: "备份失败: " + String(e) });
    } finally {
      setGitSyncBackingUp(false);
    }
  };

  const handleRestoreFromGit = async () => {
    setShowRestoreConfirm(false);
    if (!gitUrl.trim()) {
      setGitSyncMsg({ ok: false, text: "请先配置 Git 仓库地址" });
      return;
    }
    setGitSyncRestoring(true);
    setGitSyncMsg(null);
    try {
      const res = await api.restoreFromGit(gitEncryptionKey || undefined);
      const updated = await api.getGitSyncConfig();
      setGitSyncConfig(updated);
      setGitEncryptionKey("");
      setGitSyncMsg({ ok: res.success, text: res.message });
      void refresh();
      const profiles = await api.listModelAliases();
      setVendorProfiles(profiles);
      showToast("数据已从 Git 成功恢复并刷新！");
    } catch (e) {
      setGitSyncMsg({ ok: false, text: "恢复失败: " + String(e) });
    } finally {
      setGitSyncRestoring(false);
    }
  };

  const openVersionHistory = async () => {
    if (!gitUrl.trim()) {
      setGitSyncMsg({ ok: false, text: "请先配置 Git 仓库地址" });
      return;
    }
    setVersionModalOpen(true);
    setLoadingVersions(true);
    try {
      const list = await api.listBackupVersions();
      setBackupVersions(list);
    } catch (e) {
      showToast("获取历史版本失败: " + String(e));
    } finally {
      setLoadingVersions(false);
    }
  };

  const handleRollbackVersion = async (v: BackupVersionDto) => {
    if (
      !(await confirmAsync(
        `确定将数据回滚至历史版本 [${v.short_hash}]（${new Date(v.timestamp * 1000).toLocaleString()}）吗？本地已选中的连接、模型配置、代码片段和历史记录将会按该历史备份同步更新。`,
        "版本回滚确认"
      ))
    ) {
      return;
    }
    setRollingBackHash(v.hash);
    try {
      const res = await api.rollbackToVersion(v.hash, gitEncryptionKey || undefined);
      const updated = await api.getGitSyncConfig();
      setGitSyncConfig(updated);
      setGitEncryptionKey("");
      showToast(res.message);
      void refresh();
      const profiles = await api.listModelAliases();
      setVendorProfiles(profiles);
      setVersionModalOpen(false);
    } catch (e) {
      showToast("回滚失败: " + String(e));
    } finally {
      setRollingBackHash(null);
    }
  };

  /// Auto-save the current vendor draft. Only safe to call when an
  /// existing vendor is being edited (`editingVendor` truthy) — for new
  /// vendors the user must still click the explicit "添加供应商" button
  /// to provide a stable id. We deep-compare the draft against the stored
  /// vendor to avoid round-tripping on no-op onBlur.
  /// Auto-save the current vendor draft. Plain async function (NOT
  /// useCallback) because we read `vendorDraft` from closure on every
  /// call — a memoised callback with a stale `vendorDraft` dep would
  /// silently no-op the deep-compare (draft.base_url === current.base_url
  /// is always true for the cached closure) and the user would see "改
  /// 了地址 / 切回来原样" with no error. Recreating each render costs
  /// nothing here — no child component memos on it.
  ///
  /// If the saved vendor is the currently-active one (i.e. the one
  /// driving live LLM calls), we also re-apply it so the runtime
  /// LlmConfig picks up the new api_key / base_url immediately. Without
  /// this, the user has to go re-pick a model in the composer after
  /// every key change, which is the source of "加了 key 怎么还 401".
  const autoSaveVendor = async (
    overrides?: Partial<typeof vendorDraft>
  ): Promise<"saved" | "unchanged" | "error"> => {
    if (!editingVendor) return "unchanged";
    const current = vendorProfiles.find((p) => p.id === editingVendor);
    if (!current) return "unchanged";
    const draft = { ...vendorDraft, ...(overrides || {}) };
    if (
      draft.name === current.name &&
      draft.base_url === current.base_url &&
      draft.api_format === current.api_format &&
      // api_key is only "changed" if the user typed a non-empty value.
      // Empty = keep stored key.
      (draft.api_key === "" || draft.api_key === current.api_key_hint)
    ) {
      return "unchanged"; // nothing to save
    }
    try {
      const newKey = draft.api_key;
      const newBaseUrl = draft.base_url.trim();
      await api.saveModelAlias({
        id: current.id,
        name: draft.name.trim(),
        vendor: current.id,
        base_url: newBaseUrl,
        model: "",
        api_key: newKey,
        api_format: draft.api_format,
        models: current.models,
      });
      const fresh = await api.listModelAliases();
      setVendorProfiles(fresh);
      setVendorDraft({ ...draft, api_key: "" });
      // Re-apply the vendor to the runtime LlmConfig so any change
      // (key, base_url, api_format, even model list) takes effect
      // immediately. The user expectation is "改了就生效" — they
      // should not have to go back to the composer to re-pick a
      // model just to pick up a new key.
      //
      // We match the active LLM by id OR by base_url. The id match
      // is the fast path (after a successful backend reconcile,
      // LlmConfig.vendor is the profile id). The base_url match is
      // the safety net: if the user is mid-edit on a legacy install
      // where LlmConfig.vendor still holds the old preset id
      // ("tokenhub") while the profile uses a fresh "vXXX..." id,
      // the id check would skip the apply and the new key never
      // reaches runtime — every chat still 401s. base_url is a
      // unique-enough proxy because every vendor has its own
      // endpoint URL.
      const latestProfile = fresh.find((p) => p.id === current.id);
      if (latestProfile && llmCfg?.model) {
        const isActive =
          llmCfg.vendor === current.id ||
          (!!llmCfg.base_url && llmCfg.base_url === current.base_url);
        // eslint-disable-next-line no-console
        console.log("[vendor save] apply check", {
          editingId: current.id,
          editingName: current.name,
          llmCfgVendor: llmCfg?.vendor,
          llmCfgBaseUrl: llmCfg?.base_url,
          llmCfgModel: llmCfg?.model,
          isActive,
          newKeySet: newKey !== "",
        });
        if (isActive) {
          const stillHas = latestProfile.models.some((m) => m.name === llmCfg.model);
          if (stillHas) {
            try {
              await api.applyModelAlias(current.id, llmCfg.model);
              setLlmCfg(await api.getLlmConfig());
              // eslint-disable-next-line no-console
              console.log("[vendor save] apply ok, runtime updated");
            } catch (e) {
              showToast?.("已保存,但 runtime 未生效,需重选 model: " + String(e));
              // eslint-disable-next-line no-console
              console.error("[vendor save] apply failed", e);
            }
          } else {
            showToast?.(`已保存,当前 model「${llmCfg.model}」不在供应商里,记得去 composer 重选`);
          }
        }
      }
      // Refresh `status` so the header bar's "LLM 已配置/未配置"
      // text reflects the new state. Best-effort.
      try {
        setStatus(await api.getStatus());
      } catch {
        /* status refresh is best-effort */
      }
      return "saved";
    } catch (e) {
      showToast?.("保存失败: " + String(e));
      return "error";
    }
  };

  // -------------------------------------------------------------------
  // Add a model to the in-progress draft. In edit mode also persists
  // via saveModelAlias (the backend keeps the vendor's identity); in
  // create mode the list stays local until the "添加供应商" save.
  //
  // Race: if the user edited base_url / api_format and hasn't blurred
  // out of those fields yet, the SAVED profile (v.*) still has the old
  // base_url. We flush any pending vendor-level edits first so the
  // new model list is written with the *new* base_url, not a stale one.
  //
  // Plain function (not useCallback) for the same reason as
  // autoSaveVendor: the draft + autoSaveVendor closure must be fresh.
  // -------------------------------------------------------------------
  const addModel = (rawName: string) => {
    const newName = rawName.trim();
    if (!newName) return;
    if (vendorDraft.models.some((m) => m.name === newName)) return;
    const nextModels = [...vendorDraft.models, { name: newName }];
    setVendorDraft({ ...vendorDraft, models: nextModels, newModel: "" });
    if (!editingVendor) return; // create mode — no backend yet
    const v = vendorProfiles.find((p) => p.id === editingVendor);
    if (!v) return;
    // If the draft has unsaved base_url / api_format / name changes,
    // autoSaveVendor will bake them in first. After it resolves,
    // re-read vendorProfiles so `v` below is the post-save state.
    const needsFlush =
      vendorDraft.base_url !== v.base_url ||
      vendorDraft.name !== v.name ||
      vendorDraft.api_format !== v.api_format ||
      (vendorDraft.api_key !== "" && vendorDraft.api_key !== v.api_key_hint);
    const persist = (latest: typeof vendorProfiles) => {
      const cur = latest.find((p) => p.id === editingVendor);
      if (!cur) return;
      api
        .saveModelAlias({
          id: cur.id,
          name: cur.name,
          vendor: cur.id,
          base_url: cur.base_url,
          model: "",
          api_key: "",
          api_format: cur.api_format,
          models: nextModels,
        })
        .then(() => api.listModelAliases())
        .then((list) => setVendorProfiles(list))
        .catch((e) => showToast("添加 model 失败: " + String(e)));
    };
    if (needsFlush) {
      autoSaveVendor()
        .then(() => api.listModelAliases())
        .then((latest) => {
          setVendorProfiles(latest);
          persist(latest);
        })
        .catch((e) => showToast("添加 model 失败: " + String(e)));
    } else {
      persist(vendorProfiles);
    }
  };

  // -------------------------------------------------------------------
  // Remote model catalog — the "添加 model" input doubles as a combobox:
  // on first focus we fetch the vendor's /models catalog in the background,
  // then typing filters it and clicking a suggestion adds it. Manual typed
  // entry keeps working when the catalog is unavailable (offline, bad key).
  // -------------------------------------------------------------------
  const [modelsFetching, setModelsFetching] = useState(false);
  const [remoteCatalog, setRemoteCatalog] = useState<string[] | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  // Close the suggestion dropdown on outside click.
  useEffect(() => {
    if (!modelMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && t.closest(".alias-add")) return;
      setModelMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [modelMenuOpen]);

  const ensureCatalog = async (forceToast = false) => {
    if (modelsFetching) return;
    const url = vendorDraft.base_url.trim();
    if (!url) {
      if (forceToast) showToast("请先填写接口地址");
      return;
    }
    const hasKey =
      !!vendorDraft.api_key.trim() ||
      !!(editingVendor && vendorProfiles.find((p) => p.id === editingVendor)?.enabled);
    if (!hasKey) {
      if (forceToast) showToast("请先在上方输入 API 密钥，再拉取远程模型");
      return;
    }
    setModelsFetching(true);
    try {
      const ids = await api.listRemoteModels(
        url,
        vendorDraft.api_key.trim(),
        vendorDraft.api_format,
        editingVendor
      );
      if (ids && ids.length > 0) {
        setRemoteCatalog(ids);
        setModelMenuOpen(true);
        if (forceToast) showToast(`成功获取 ${ids.length} 个模型，请选择或输入`);
      } else {
        if (forceToast) showToast("远程接口未返回可用模型列表，可手动输入模型名称添加");
      }
    } catch (err) {
      if (forceToast) {
        showToast("获取模型列表失败: " + String(err));
      }
    } finally {
      setModelsFetching(false);
    }
  };

  /// Clear all edit overlays (edits + deletes + inserts + active cell). Called
  /// on tab switch, re-query, page change, save, and undo.
  const clearEditState = useCallback(() => {
    setEdits((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setDeletes((prev) => (prev.size === 0 ? prev : new Set()));
    setInserts((prev) => (prev.length === 0 ? prev : []));
    setEditing((prev) => (prev === null ? prev : null));
    setStructureView((prev) => (prev === null ? prev : null));
    setRelationshipView((prev) => (prev === null ? prev : null));
    setExplainView((prev) => (prev === null ? prev : null));
    setResultTab((prev) => (prev === "data" ? prev : "data"));
  }, []);

  // Apply the chosen theme to <html> (CSS variables) and the CodeMirror editor,
  // persisting it so a reload keeps the user's preference. Runs on mount too,
  // so the editor starts in the stored theme instead of flashing.
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("cq_theme", theme);
    editorRef.current?.setTheme(theme === "dark");
  }, [theme]);

  // Derived active-tab view of result + browse context (used by the pager and
  // the result renderer — keeps those unchanged).
  const active = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
  const activeRef = useRef(active);
  activeRef.current = active;
  const result = active?.result ?? null;
  const browseCtx = active?.browseCtx ?? null;
  // Derived active-tab view of the in-flight flag. Per-tab executions mean a
  // stuck query only blocks its own tab — switching tabs shows the other tab's
  // real state (loading spinner or results), and the elapsed timer is tied to
  // the execution that tab actually started.
  const running = !!active?.running;

  // Only a browse result over a table with a primary key is editable. Arbitrary
  // SQL output (no stable row identity) and Redis results are read-only.
  const editable =
    !!browseCtx &&
    result?.kind === "table" &&
    (result.primaryKeys?.length ?? 0) > 0;
  const hasEdits =
    Object.keys(edits).length > 0 || deletes.size > 0 || inserts.length > 0;

  // --- Row multi-select + copy menu (Phase 20) -----------------------------
  // Drop the selection whenever the result or the active tab changes.
  useEffect(() => {
    setSelRows((prev) => (prev.size === 0 ? prev : new Set()));
    setSelCols((prev) => (prev.size === 0 ? prev : new Set()));
    setSelCell((prev) => (prev === null ? prev : null));
    setCtxMenu((prev) => (prev === null ? prev : null));
  }, [active?.id, result]);

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((t) => (t === msg ? null : t)), 1800);
  };

  // Tauri's webview does NOT implement window.prompt / confirm / alert, so those
  // calls silently no-op in the desktop build (the "新建环境/组 点了没反应" bug).
  // We provide promise-based replacements rendered as an in-app modal.
  type DialogState =
    | { kind: "prompt"; title: string; def: string; resolve: (v: string | null) => void }
    | {
        kind: "confirm";
        title: string;
        message: string;
        danger?: boolean;
        okText?: string;
        resolve: (v: boolean) => void;
      }
    | {
        kind: "envType";
        title: string;
        resolve: (v: { name: string; dbType: "mysql" | "redis" } | null) => void;
      }
    | {
        kind: "groupForm";
        title: string;
        resolve: (v: { name: string; envId: string } | null) => void;
      }
    | null;
  const [dlg, setDlg] = useState<DialogState>(null);
  // Local state for the envType dialog (name + db_type picker).
  const [envDlgName, setEnvDlgName] = useState("");
  const [envDlgType, setEnvDlgType] = useState<"mysql" | "redis">("mysql");
  const [groupDlgName, setGroupDlgName] = useState("");
  const [groupDlgEnvId, setGroupDlgEnvId] = useState("");
  const promptAsync = (title: string, def = ""): Promise<string | null> =>
    new Promise((res) => setDlg({ kind: "prompt", title, def, resolve: res }));
  const confirmAsync = (
    message: string,
    title = "请确认",
    danger = false,
    okText = "确定"
  ): Promise<boolean> =>
    new Promise((res) =>
      setDlg({ kind: "confirm", title, message, danger, okText, resolve: res })
    );

  /// Pre-execution guardrail (whole-table UPDATE/DELETE protection).
  /// Asks the backend to scan the SQL for UPDATE/DELETE statements lacking a
  /// top-level WHERE/LIMIT; when any are found, pops a confirm dialog listing
  /// them. `ok=false` means "user cancelled — do not execute"; `allowRisky`
  /// must be forwarded to the backend so it accepts the confirmed write.
  const guardWriteConfirm = async (
    sql: string
  ): Promise<{ ok: boolean; allowRisky: boolean }> => {
    try {
      const risks = await api.guardWriteSql(sql);
      if (risks.length === 0) return { ok: true, allowRisky: false };
      const lines = risks
        .map((r) => `• ${r.kind === "deleteAll" ? "DELETE" : "UPDATE"}：${r.preview}`)
        .join("\n");
      const ok = await confirmAsync(
        `检测到 ${risks.length} 条无 WHERE/LIMIT 条件的语句，将对整表执行更新/删除操作：\n\n${lines}\n\n确认继续执行？`,
        "⚠️ 危险操作确认"
      );
      return { ok, allowRisky: ok };
    } catch {
      // Guard check is best-effort; the backend still rejects risky writes.
      return { ok: true, allowRisky: false };
    }
  };
  const promptEnvType = (
    title: string
  ): Promise<{ name: string; dbType: "mysql" | "redis" } | null> => {
    setEnvDlgName("");
    setEnvDlgType("mysql");
    return new Promise((res) => setDlg({ kind: "envType", title, resolve: res }));
  };

  // --- Knowledge base (ADR-AI-6) -----------------------------------------
  // Docs are plain text / Markdown bound to connections (whole connection) or to
  // a specific database. A doc can bind to many connections / databases (1:N:N).
  const [kbDocs, setKbDocs] = useState<KbDocDto[]>([]);
  const [kbEditing, setKbEditing] = useState<KbDocDto | null>(null);
  const [kbName, setKbName] = useState("");
  const [kbContent, setKbContent] = useState("");
  const [kbBindings, setKbBindings] = useState<KbBindingDto[]>([]);
  const [kbBindingsExpanded, setKbBindingsExpanded] = useState(false);
  const [kbMsg, setKbMsg] = useState<{ ok: boolean; text: string } | null>(null);
  // Distinguishes "list empty state" from "actively creating a new draft" — both
  // have kbEditing=null and empty name/content, so we need an explicit flag or
  // clicking 新建知识库 looks like a no-op (it resets to the same empty state).
  const [kbIsNew, setKbIsNew] = useState(false);
  // Caches DB lists per connection so the binding editor's database dropdown
  // is populated lazily (an 8000-DB instance should not freeze the UI).
  const [kbDbCache, setKbDbCache] = useState<Record<string, string[]>>({});
  const [kbLoadingDbs, setKbLoadingDbs] = useState<string | null>(null);
  // Controlled selects for the "add a binding" row.
  const [kbNewConn, setKbNewConn] = useState("");
  const [kbNewDb, setKbNewDb] = useState("");

  const loadKbDocs = useCallback(async () => {
    try {
      setKbDocs(await api.listKbDocs());
    } catch (e) {
      showToast("加载知识库失败: " + String(e));
    }
  }, []);

  const loadKbDbs = useCallback(
    async (connId: string) => {
      if (kbDbCache[connId] || kbLoadingDbs === connId) return;
      setKbLoadingDbs(connId);
      try {
        const dbs = await api.listDatabases(connId);
        setKbDbCache((c) => ({ ...c, [connId]: dbs }));
      } catch {
        setKbDbCache((c) => ({ ...c, [connId]: [] }));
      } finally {
        setKbLoadingDbs(null);
      }
    },
    [kbDbCache, kbLoadingDbs]
  );

  const refreshKbEditing = useCallback(async (id: string) => {
    const fresh = (await api.listKbDocs()).find((d) => d.id === id);
    if (fresh) {
      setKbEditing(fresh);
      setKbName(fresh.name);
      setKbContent(fresh.content);
      setKbBindings(fresh.bindings.map((b) => ({ ...b })));
    }
  }, []);

  const startNewKb = () => {
    setKbIsNew(true);
    setKbEditing(null);
    setKbName("");
    setKbContent("");
    setKbBindings([]);
    setKbBindingsExpanded(false);
    setKbMsg(null);
  };

  const editKb = (doc: KbDocDto) => {
    setKbIsNew(false);
    setKbEditing(doc);
    setKbName(doc.name);
    setKbContent(doc.content);
    setKbBindings(doc.bindings.map((b) => ({ ...b })));
    setKbBindingsExpanded(false);
    setKbMsg(null);
  };

  const saveKbDoc = async () => {
    setKbMsg(null);
    const name = kbName.trim();
    if (!name) {
      setKbMsg({ ok: false, text: "请填写知识库名称" });
      return;
    }
    try {
      if (kbEditing) {
        await api.updateKbDoc(kbEditing.id, name, kbContent);
        await api.setKbBindings(
          kbEditing.id,
          kbBindings.map((b) => ({ conn_id: b.conn_id, database: b.database }))
        );
        await refreshKbEditing(kbEditing.id);
      } else {
        const id = await api.addKbDoc(name, kbContent);
        if (kbBindings.length > 0) {
          try {
            await api.setKbBindings(
              id,
              kbBindings.map((b) => ({ conn_id: b.conn_id, database: b.database }))
            );
            setKbMsg({ ok: true, text: "已创建并绑定" });
          } catch (e) {
            setKbMsg({ ok: false, text: "文档已创建，但绑定失败：" + String(e) });
          }
        } else {
          setKbMsg({ ok: true, text: "已创建" });
        }
        await refreshKbEditing(id);
        setKbIsNew(false);
      }
      await loadKbDocs();
      setKbMsg({ ok: true, text: kbEditing ? "已保存" : "已创建" });
    } catch (e) {
      setKbMsg({ ok: false, text: String(e) });
    }
  };

  const deleteKb = async (doc: KbDocDto) => {
    if (
      !(await confirmAsync(
        `确定删除知识库「${doc.name}」？相关绑定关系也会一并删除，且不可恢复。`,
        "删除知识库"
      ))
    )
      return;
    try {
      await api.deleteKbDoc(doc.id);
      showToast("已删除知识库「" + doc.name + "」");
      if (kbEditing && kbEditing.id === doc.id) {
        setKbIsNew(false);
        setKbEditing(null);
        setKbName("");
        setKbContent("");
        setKbBindings([]);
        setKbMsg(null);
      }
      await loadKbDocs();
    } catch (e) {
      showToast("删除失败: " + String(e));
    }
  };

  const addKbBinding = (connId: string, database: string | null) => {
    if (!connId) return;
    setKbBindings((bs) => {
      if (bs.some((b) => b.conn_id === connId && b.database === database)) {
        showToast("该连接 / 数据库绑定已存在");
        return bs;
      }
      return [...bs, { conn_id: connId, database }];
    });
  };
  const removeKbBinding = (idx: number) => {
    setKbBindings((bs) => bs.filter((_, i) => i !== idx));
  };

  // Load knowledge-base docs whenever the user switches to the KB tab.
  useEffect(() => {
    if (settingsTab === "kb") void loadKbDocs();
  }, [settingsTab]);

  // --- Data Assistants (数据助手) state & handlers ---
  const [assistants, setAssistants] = useState<DataAssistant[]>([]);
  const [activeAssistant, setActiveAssistant] = useState<DataAssistant | null>(null);
  const [astEditing, setAstEditing] = useState<DataAssistant | null>(null);
  const [astIsNew, setAstIsNew] = useState(false);

  const loadAssistants = useCallback(async () => {
    try {
      const list = await api.listDataAssistants();
      setAssistants(list);
    } catch (e) {
      console.error("加载数据助手失败:", e);
    }
  }, []);

  useEffect(() => {
    void loadAssistants();
  }, [loadAssistants]);

  useEffect(() => {
    if (settingsTab === "assistant") {
      void loadAssistants();
      void loadKbDocs();
    }
  }, [settingsTab, loadAssistants, loadKbDocs]);

  const startNewAssistant = () => {
    setAstIsNew(true);
    setAstEditing(null);
  };

  const editAssistant = (a: DataAssistant) => {
    setAstIsNew(false);
    setAstEditing(a);
  };

  const saveAssistant = async (payload: DataAssistantInput) => {
    const saved = await api.saveDataAssistant(payload);
    await loadAssistants();
    setAstEditing(saved);
    setAstIsNew(false);
    if (activeAssistant?.id === saved.id) {
      setActiveAssistant(saved);
    }
  };

  const deleteAssistant = async () => {
    if (!astEditing) return;
    if (!confirm(`确定要删除数据助手「${astEditing.name}」吗？`)) return;
    try {
      await api.deleteDataAssistant(astEditing.id);
      if (activeAssistant?.id === astEditing.id) {
        setActiveAssistant(null);
      }
      setAstEditing(null);
      setAstIsNew(false);
      await loadAssistants();
    } catch (e) {
      showToast("删除失败: " + String(e));
    }
  };

  // `val` may be a string (prompt), boolean (confirm), the envType payload
  // ({name, dbType}), or null — kept loosely typed because each dialog variant
  // only ever receives its own shape at runtime.
  const closeDlg = (val: any) => {
    setDlg((cur) => {
      if (cur) (cur.resolve as (v: any) => void)(val);
      return null;
    });
  };

  const onRowClick = (ri: number, e: ReactMouseEvent) => {
    setSelCell(null);
    if (e.shiftKey && selRows.size > 0) {
      const [a, b] = [lastAnchorRef.current, ri].sort((x, y) => x - y);
      const next = new Set<number>();
      for (let k = a; k <= b; k++) next.add(k);
      setSelRows(next);
    } else if (e.metaKey || e.ctrlKey) {
      setSelRows((prev) => {
        const n = new Set(prev);
        if (n.has(ri)) n.delete(ri);
        else n.add(ri);
        return n;
      });
      lastAnchorRef.current = ri;
    } else {
      setSelRows(new Set([ri]));
      lastAnchorRef.current = ri;
    }
  };

  // Begin a marquee drag from this row (left button only). Selection is NOT
  // changed here yet — a plain click still falls through to onRowClick, while
  // moving across rows (onRowMouseEnter) extends the range. Clicks inside an
  // editor input or the row delete button are ignored so editing isn't hijacked.
  const onRowMouseDown = (ri: number, e: ReactMouseEvent) => {
    if (e.button !== 0) return;
    const t = e.target as HTMLElement;
    if (t.closest(".cell-edit") || t.closest(".row-del-btn")) return;
    dragRef.current = { anchor: ri };
    setDragging(true);
  };

  // While dragging, every row the pointer enters extends the selection to the
  // range between the anchor and the hovered row.
  const onRowMouseEnter = (ri: number) => {
    if (!dragRef.current) return;
    const a = dragRef.current.anchor;
    const [lo, hi] = a <= ri ? [a, ri] : [ri, a];
    const next = new Set<number>();
    for (let k = lo; k <= hi; k++) next.add(k);
    setSelRows(next);
    lastAnchorRef.current = ri;
  };

  const onRowCtx = (ri: number, e: ReactMouseEvent) => {
    e.preventDefault();
    const eff = selRows.has(ri)
      ? Array.from(selRows).sort((a, b) => a - b)
      : [ri];
    setSelRows(new Set(eff));
    lastAnchorRef.current = ri;
    // Clamp to viewport so the menu never overflows off-screen.
    const x = Math.min(e.clientX, window.innerWidth - 220);
    const y = Math.min(e.clientY, window.innerHeight - 130);
    setCtxMenu({ x, y, rows: eff });
  };

  // Click top-left corner (#) to toggle select all / deselect all.
  const onSelectAllClick = (viewRowsList: { origRi: number }[]) => {
    setSelCols(new Set());
    setSelCell(null);
    if (viewRowsList.length === 0) return;
    const allVis = viewRowsList.map((r) => r.origRi);
    const isAllSelected = allVis.every((ri) => selRows.has(ri));
    if (isAllSelected) {
      setSelRows(new Set());
    } else {
      setSelRows(new Set(allVis));
    }
  };

  // Right-click top-left corner (#) to select all and open row copy context menu.
  const onSelectAllCtx = (viewRowsList: { origRi: number }[], e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (viewRowsList.length === 0) return;
    const allVis = viewRowsList.map((r) => r.origRi);
    setSelRows(new Set(allVis));
    setSelCols(new Set());
    setSelCell(null);
    const x = Math.min(e.clientX, window.innerWidth - 220);
    const y = Math.min(e.clientY, window.innerHeight - 130);
    setCtxMenu({ x, y, rows: allVis });
  };

  const copyRowsAs = async (kind: "json" | "insert" | "update" | "wherein" | "csv") => {
    if (!result || result.kind !== "table") return;
    const eff = ctxMenu?.rows ?? Array.from(selRows);
    const rows = eff
      .map((ri) => result.rows[ri])
      .filter(Boolean) as string[][];
    if (rows.length === 0) return;
    // Table name: prefer browse context, then try to parse it from the SQL's
    // FROM clause. If neither yields one (JOIN/UNION/subquery), use a
    // placeholder so the user can still get a template to edit.
    const table =
      browseCtx?.table ??
      extractTableFromSql(active?.sql ?? "") ??
      "<table>";
    let pks = result.primaryKeys ?? [];
    if (pks.length === 0) {
      const idCol = result.columns.find((c) => {
        const low = c.toLowerCase();
        return low === "id" || low.endsWith("_id");
      });
      if (idCol) pks = [idCol];
    }

    let text = "";
    if (kind === "json") text = rowsToJson(result.columns, rows);
    else if (kind === "insert")
      text = rowsToInsert(table, result.columns, rows);
    else if (kind === "csv") text = toCsv(result.columns, rows);
    else if (kind === "wherein") {
      // Use the column from context menu (right-clicked column header) or the
      // first currently selected column. Fall back to first column.
      const ci = ctxMenu?.col ?? (selCols.size > 0 ? Math.min(...selCols) : 0);
      const colName = result.columns[ci] ?? `col${ci + 1}`;
      text = rowsToWhereIn(colName, ci, rows);
    } else if (kind === "update") {
      text = rowsToUpdate(table, result.columns, pks, rows);
    }
    const copied = await copyText(text);
    if (copied) {
      showToast(
        `已复制 ${rows.length} 行 · ${
          kind === "json" ? "JSON" : kind === "insert" ? "INSERT" : kind === "update" ? "UPDATE" : kind === "csv" ? "CSV" : "WHERE IN"
        }`
      );
    } else {
      showToast("复制失败，请检查剪贴板权限");
    }
    setCtxMenu(null);
  };

  // Copy a single cell's exact displayed value to the clipboard. Reads the
  // edit overlay first (so an in-progress edit is copied), then the DB snapshot.
  const copyCell = async (ri: number, ci: number) => {
    if (!result || result.kind !== "table") return;
    const row = result.rows[ri];
    if (!row) return;
    const raw = (edits[ri]?.[ci] ?? row[ci]) ?? "";
    const text = fmtCell(raw);
    await copyText(text);
    const colName = result.columns[ci] ?? `#${ci + 1}`;
    showToast(`已复制单元格 · ${colName}`);
    setCtxMenu(null);
  };

  // Open a stable modal showing the full cell value. Used when the hover
  // tooltip is unreachable (e.g. Chat panel covers the grid).
  const openCellView = (ri: number, ci: number) => {
    if (!result || result.kind !== "table") return;
    const row = result.rows[ri];
    if (!row) return;
    const text = fmtCell((edits[ri]?.[ci] ?? row[ci]) ?? "");
    if (text === "") return;
    setCellView({ ri, ci, text });
    setCtxMenu(null);
  };

  // Single left-click on a data cell: select ONLY that cell. Row/column
  // selections are cleared so the highlight is unambiguous.
  const onCellClick = (ri: number, ci: number) => {
    setSelRows(new Set());
    setSelCols(new Set());
    setSelCell({ ri, ci });
  };

  // Right-click a field: pin the column (for "copy as JSON") and keep the row
  // selection behaviour identical to before — if the row isn't already in the
  // selection it becomes the sole selected row, so the row menu stays useful.
  const onCellCtx = (ri: number, ci: number, e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setSelCell({ ri, ci });
    const eff = selRows.has(ri)
      ? Array.from(selRows).sort((a, b) => a - b)
      : [ri];
    setSelRows(new Set(eff));
    lastAnchorRef.current = ri;
    const x = Math.min(e.clientX, window.innerWidth - 220);
    const y = Math.min(e.clientY, window.innerHeight - 130);
    setCtxMenu({ x, y, rows: eff, cell: { ri, ci } });
  };

  // Right-click a column header: if the column is part of the current
  // multi-selection keep the whole set, otherwise collapse to just that column
  // (same convention as rows). Row selection is left untouched so the user can
  // still copy rows from the same menu if any are selected.
  const onColCtx = (ci: number, e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const eff = selCols.has(ci)
      ? Array.from(selCols).sort((a, b) => a - b)
      : [ci];
    setSelCols(new Set(eff));
    lastColAnchorRef.current = ci;
    const rows =
      selRows.size > 0 ? Array.from(selRows).sort((a, b) => a - b) : [];
    const x = Math.min(e.clientX, window.innerWidth - 220);
    const y = Math.min(e.clientY, window.innerHeight - 130);
    setCtxMenu({ x, y, rows, col: ci });
  };

  // Left-click a column header. Plain click selects this one column.
  // Ctrl/Cmd+click toggles the column in the multi-select set.
  // Shift+click selects the anchor..clicked range.
  // Sorting is decoupled into the dedicated sort button to prevent accidental misclicks.
  const onColClick = (ci: number, e: ReactMouseEvent) => {
    if (e.metaKey || e.ctrlKey) {
      setSelRows(new Set());
      setSelCell(null);
      setSelCols((prev) => {
        const n = new Set(prev);
        if (n.has(ci)) n.delete(ci);
        else n.add(ci);
        return n;
      });
      lastColAnchorRef.current = ci;
      return;
    }
    if (e.shiftKey && selCols.size > 0) {
      setSelRows(new Set());
      setSelCell(null);
      const [a, b] = [lastColAnchorRef.current, ci].sort((x, y) => x - y);
      const next = new Set<number>();
      for (let k = a; k <= b; k++) next.add(k);
      setSelCols(next);
      return;
    }
    setSelCols(new Set([ci]));
    setSelRows(new Set());
    setSelCell(null);
    lastColAnchorRef.current = ci;
  };

  // Toggle sort on column `ci`: none → asc → desc → none (cancel sort).
  const toggleColSort = (ci: number, e: ReactMouseEvent) => {
    e.stopPropagation();
    setGridSort((s) => {
      if (s?.col === ci) {
        if (s.dir === "asc") {
          return { col: ci, dir: "desc" };
        } else {
          return null;
        }
      }
      return { col: ci, dir: "asc" };
    });
  };

  // Right-click on active sort button immediately cancels sorting.
  const cancelColSort = (e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setGridSort(null);
  };

  // --- Column filter actions (#3) -----------------------------------------
  const opLabel = (op: string) =>
    ({
      contains: "包含",
      equals: "等于",
      nequals: "不等于",
      empty: "为空",
      notempty: "非空",
      range: "数值范围",
    } as Record<string, string>)[op] ?? op;

  // Open a prompt (or two for a range) and store the filter for column `ci`.
  const filterColByPrompt = async (ci: number, op: string) => {
    setCtxMenu(null);
    if (op === "empty" || op === "notempty") {
      setColFilters((f) => ({ ...f, [ci]: { op, val: "" } }));
      return;
    }
    if (op === "range") {
      const min = await promptAsync("数值范围 - 最小值（留空表示不限）");
      if (min === null) return;
      const max = await promptAsync("数值范围 - 最大值（留空表示不限）");
      if (max === null) return;
      if (min.trim() === "" && max.trim() === "") return;
      setColFilters((f) => ({ ...f, [ci]: { op, val: min.trim(), val2: max.trim() } }));
      return;
    }
    const val = await promptAsync(`筛选（${opLabel(op)}）输入匹配值`);
    if (val === null) return;
    setColFilters((f) => ({ ...f, [ci]: { op, val } }));
  };

  const clearColFilter = (ci: number) => {
    setColFilters((f) => {
      const n = { ...f };
      delete n[ci];
      return n;
    });
  };

  // Whether a single cell value matches a column filter.
  const matchesColFilter = (
    op: string,
    val: string,
    cell: string,
    val2?: string
  ): boolean => {
    const c = gridCase ? cell : cell.toLowerCase();
    const v = gridCase ? val : val.toLowerCase();
    switch (op) {
      case "contains":
        return c.includes(v);
      case "equals":
        return c === v;
      case "nequals":
        return c !== v;
      case "empty":
        return cell === "" || cell === "NULL";
      case "notempty":
        return !(cell === "" || cell === "NULL");
      case "range": {
        const n = Number(cell);
        if (Number.isNaN(n)) return false;
        const lo = val === "" ? -Infinity : Number(val);
        const hi = val2 === "" || val2 === undefined ? Infinity : Number(val2);
        return n >= lo && n <= hi;
      }
      default:
        return true;
    }
  };

  // Test whether a single cell value satisfies a Navicat-style FilterCondition.
  const testFilterCondition = (
    c: FilterCondition,
    row: string[],
    cols: string[]
  ): boolean => {
    if (c.enabled === false) return true;
    const ci = cols.indexOf(c.col);
    if (ci === -1 || ci >= row.length) return true;
    const cell = row[ci] ?? "";
    const strCell = gridCase ? cell : cell.toLowerCase();
    const strVal = gridCase ? c.val : c.val.toLowerCase();
    const numCell = Number(cell);
    const numVal = Number(c.val);

    switch (c.op) {
      case "=":
        return strCell === strVal;
      case "<>":
      case "!=":
        return strCell !== strVal;
      case ">":
        return !Number.isNaN(numCell) && !Number.isNaN(numVal) && numCell > numVal;
      case ">=":
        return !Number.isNaN(numCell) && !Number.isNaN(numVal) && numCell >= numVal;
      case "<":
        return !Number.isNaN(numCell) && !Number.isNaN(numVal) && numCell < numVal;
      case "<=":
        return !Number.isNaN(numCell) && !Number.isNaN(numVal) && numCell <= numVal;
      case "LIKE":
        return strCell.includes(strVal);
      case "NOT LIKE":
        return !strCell.includes(strVal);
      case "IN": {
        const items = c.val
          .replace(/^\(|\)$/g, "")
          .split(",")
          .map((s) => (gridCase ? s.trim() : s.trim().toLowerCase()));
        return items.includes(strCell);
      }
      case "IS NULL":
        return cell === "" || cell === "NULL";
      case "IS NOT NULL":
        return !(cell === "" || cell === "NULL");
      default:
        return strCell.includes(strVal);
    }
  };

  // Synchronize top FilterBar conditions change into inline col filters
  const handleConditionsChange = (newConds: FilterCondition[]) => {
    setFilterConditions(newConds);
    const newInline: Record<string, { op: string; val: string }> = {};
    for (const c of newConds) {
      if (c.enabled !== false) {
        newInline[c.col] = { op: c.op, val: c.val };
      }
    }
    setInlineColFilters(newInline);
    const currentTabId = activeTabIdRef.current;
    tabFiltersRef.current[currentTabId] = {
      conditions: newConds,
      inlineFilters: newInline,
      filterRowOpen: filterRowVisible,
    };
  };

  // Synchronize inline col filter change into top FilterBar conditions
  const handleInlineColChange = (col: string, op: string, val: string) => {
    const isNoVal = op === "IS NULL" || op === "IS NOT NULL";
    let nextInline: Record<string, { op: string; val: string }> = {};
    let nextConds: FilterCondition[] = [];

    setInlineColFilters((prev) => {
      nextInline = { ...prev, [col]: { op, val } };
      return nextInline;
    });

    setFilterConditions((prev) => {
      if (!val.trim() && !isNoVal) {
        nextConds = prev.filter((c) => c.col !== col);
      } else {
        const existingIdx = prev.findIndex((c) => c.col === col);
        if (existingIdx !== -1) {
          nextConds = [...prev];
          nextConds[existingIdx] = { ...nextConds[existingIdx], op, val };
        } else {
          nextConds = [
            ...prev,
            {
              id: "c_" + Math.random().toString(36).slice(2, 8),
              col,
              op,
              val,
              logic: "AND",
              enabled: true,
            },
          ];
        }
      }
      const currentTabId = activeTabIdRef.current;
      tabFiltersRef.current[currentTabId] = {
        conditions: nextConds,
        inlineFilters: nextInline,
        filterRowOpen: filterRowVisible,
      };
      return nextConds;
    });
  };

  const handleInlineColClear = (col: string) => {
    let nextInline: Record<string, { op: string; val: string }> = {};
    let nextConds: FilterCondition[] = [];

    setInlineColFilters((prev) => {
      nextInline = { ...prev };
      delete nextInline[col];
      return nextInline;
    });
    setFilterConditions((prev) => {
      nextConds = prev.filter((c) => c.col !== col);
      const currentTabId = activeTabIdRef.current;
      tabFiltersRef.current[currentTabId] = {
        conditions: nextConds,
        inlineFilters: nextInline,
        filterRowOpen: filterRowVisible,
      };
      return nextConds;
    });
  };

  // Quick filter from cell context menu or Alt+Click
  const handleQuickFilterFromCell = (colName: string, op: string, cellVal: string) => {
    handleInlineColChange(colName, op, cellVal);
  };

  // Whether a row passes ALL active column filters + filterConditions + the global search.
  const rowMatches = (row: string[], cols?: string[]): boolean => {
    for (const [ci, f] of Object.entries(colFilters)) {
      const ciN = Number(ci);
      if (ciN >= row.length) continue;
      if (!matchesColFilter(f.op, f.val ?? "", row[ciN], f.val2)) return false;
    }
    if (cols && filterConditions.length > 0) {
      for (const fc of filterConditions) {
        if (!testFilterCondition(fc, row, cols)) return false;
      }
    }
    const q = gridSearch.trim();
    if (q) {
      const needle = gridCase ? q : q.toLowerCase();
      const hit = row.some((cell) => {
        const c = gridCase ? cell : cell.toLowerCase();
        return c.includes(needle);
      });
      if (!hit) return false;
    }
    return true;
  };

  // Copy the selected columns (Ctrl/Cmd+click headers to multi-select) in the
  // given format. `cols` are sorted result-column indices. JSON keeps the old
  // single-column shape (a bare typed array) and switches to row objects once
  // more than one column is selected; CSV keeps the header; TSV is bare values
  // for pasting straight into Excel; "names" copies just the column names.
  const copyColsAs = async (kind: "json" | "csv" | "tsv" | "names") => {
    if (!result || result.kind !== "table") return;
    const cols = Array.from(selCols)
      .sort((a, b) => a - b)
      .filter((ci) => ci < result.columns.length);
    if (cols.length === 0) return;
    const names = cols.map((ci) => result.columns[ci] ?? `#${ci + 1}`);
    let text = "";
    if (kind === "names") {
      text = names.join(", ");
    } else if (kind === "tsv") {
      // Flatten tabs/newlines inside values so a cell never breaks the row.
      text = result.rows
        .map((r) =>
          cols
            .map((ci) => fmtCell(r[ci] ?? "").replace(/\t|\r?\n/g, " "))
            .join("\t")
        )
        .join("\n");
    } else {
      const projected = result.rows.map((r) =>
        cols.map((ci) => r[ci] ?? "")
      );
      if (kind === "csv") {
        text = toCsv(names, projected);
      } else if (cols.length === 1) {
        // Single column keeps the old bare typed-array shape.
        text = JSON.stringify(
          projected.map((r) => {
            const v = r[0];
            const low = v.toLowerCase();
            if (v === "NULL") return null;
            if (low === "true") return true;
            if (low === "false") return false;
            if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
            return v;
          }),
          null,
          2
        );
      } else {
        text = rowsToJson(names, projected);
      }
    }
    await copyText(text);
    showToast(
      kind === "names"
        ? `已复制 ${cols.length} 个列名`
        : `已复制 ${cols.length} 列 · ${result.rows.length} 行 · ${
            kind === "json" ? "JSON" : kind === "csv" ? "CSV" : "Tab 分隔"
          }`
    );
    setCtxMenu(null);
  };

  // Ctrl/Cmd+A in the result grid selects every row (unless focus is in the
  // editor, where it should select editor text instead).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key.toLowerCase() === "a" &&
        result?.kind === "table" &&
        !editing
      ) {
        const ae = document.activeElement as HTMLElement | null;
        const inEditor =
          !!ae && (!!ae.closest(".editor-host") || ae.tagName === "INPUT" || ae.tagName === "TEXTAREA");
        if (!inEditor) {
          e.preventDefault();
          setSelRows(new Set(result.rows.map((_, i) => i)));
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [result, editing]);

  // Flat lookup of connections across the tree model.
  const findConn = useCallback(
    (id: string): ConnSummary | undefined => {
      for (const env of tree.environments) {
        for (const g of env.groups) {
          const hit = g.connections.find((c) => c.id === id);
          if (hit) return hit;
        }
      }
      return undefined;
    },
    [tree]
  );

  /// Redis mode: when the active tab is connected to a Redis instance,
  /// the center area switches to a key-browser + console UI instead of
  /// the SQL editor + result grid (ADR-025 Phase A2).
  const isRedisConn = active?.connId
    ? findConn(active.connId)?.db_type === "redis"
    : false;

  /// Human labels for a SQL reference. Resolving the connection id here (not
  /// at capture time) means a renamed connection shows its new name, and a
  /// deleted one degrades to "未知连接" instead of a bare uuid.
  const refLabel = useCallback(
    (r: SqlReference) => {
      const c = findConn(r.conn_id);
      let scopeText = "单条语句";
      if (r.scope === "full") scopeText = "整个查询";
      else if (r.scope === "selection") scopeText = "选中语句";
      return {
        icon: c?.db_type === "redis" ? "🔴" : "🐬",
        name: c?.name ?? "未知连接",
        db: r.db || "默认库",
        scope: scopeText,
      };
    },
    [findConn],
  );

  // Flat connection list (for the history/snippet connection filter).
  const allConns = useMemo(() => {
    const out: ConnSummary[] = [];
    for (const env of tree.environments)
      for (const g of env.groups) out.push(...g.connections);
    return out;
  }, [tree]);

  const setActiveTab = (updater: (t: QueryTab) => QueryTab) => {
    setTabs((prev) =>
      prev.map((t) => (t.id === activeTabIdRef.current ? updater(t) : t))
    );
  };

  /// Patch a tab by id regardless of which tab is active. In-flight executions
  /// use this so their result / running flag lands in the tab that started them
  /// even if the user switches tabs meanwhile.
  const patchTab = useCallback((id: string, patch: Partial<QueryTab>) => {
    setTabs((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }, []);

  /// Write a per-tab execution banner and mirror it into the global `runInfo`
  /// state only when that tab is the one on screen (the status bar reads the
  /// mirror, which is re-synced on every tab switch).
  const setTabRunInfo = useCallback(
    (id: string, info: { kind: "ok" | "err" | "warn" | "info"; text: string } | null) => {
      patchTab(id, { runInfo: info });
      if (activeTabIdRef.current === id) _setRunInfo(info);
    },
    [patchTab]
  );

  const refresh = useCallback(async () => {
    const t = await api.listTree();
    setTree(t);
    void refreshScripts();
    if (!selId) {
      const first = t.environments[0]?.groups[0]?.connections[0];
      if (first) setSelId(first.id);
    }
  }, [selId, refreshScripts]);

  const loadSchema = useCallback(
    async (id: string, db?: string | null) => {
      const conn = findConn(id);
      if (!conn || conn.db_type !== "mysql") {
        editorRef.current?.setSchemaContext(null, null);
        return;
      }
      // No eager full-schema fetch. Completion is fetched lazily by name
      // prefix (bounded) as the user types — see editor.ts schemaCompleter.
      // This is what stopped an 8000-table database from freezing the UI the
      // moment it was selected.
      editorRef.current?.setSchemaContext(id, db ?? null);
    },
    [findConn]
  );

  // Keep the editor's autocomplete schema in sync with the ACTIVE TAB's
  // connection and database (Phase 26: per-tab context). Re-runs whenever the
  // active tab's connection or database changes.
  const loadSchemaRef = useRef(loadSchema);
  loadSchemaRef.current = loadSchema;
  useEffect(() => {
    if (active?.connId) loadSchemaRef.current(active.connId, active.db);
  }, [active?.connId, active?.db]);

  // Build a status-bar entry from a finished query result + elapsed ms.
  // Errors arrive as a `redis` result with `note` set (errOut), so we detect
  // them by runtime shape, not by a separate type union.
  const runStatFor = (
    r: QueryOutput | null,
    ms: number
  ): { kind: "ok" | "err" | "warn" | "info"; text: string } => {
    if (!r) return { kind: "ok", text: `✓ ${ms}ms · 执行完成` };
    if ("rows" in r) {
      // Write statements (UPDATE/INSERT/DELETE/...): no result set, but the
      // backend reports rows_affected / last_insert_id — show that instead of
      // a misleading "返回 0 行".
      if (r.affected != null) {
        const id =
          r.lastInsertId != null && r.lastInsertId > 0 ? ` · 自增ID ${r.lastInsertId}` : "";
        return { kind: "ok", text: `✓ ${ms}ms · 影响 ${r.affected} 行${id}` };
      }
      const n = r.rows.length;
      const trunc = "truncated" in r && r.truncated;
      if (r.total != null && r.total > n) {
        return {
          kind: "ok",
          text: `✓ ${ms}ms · 第 ${(r.page ?? 0) + 1} 页 / 共 ${r.total} 行`,
        };
      }
      return {
        kind: trunc ? "warn" : "ok",
        text: `✓ ${ms}ms · 返回 ${n} 行${trunc ? " (已截断, 请加 LIMIT)" : ""}`,
      };
    }
    if (r.kind === "redis") {
      if (r.note) return { kind: "err", text: `✗ ${ms}ms · ${r.note}` };
      return { kind: "ok", text: `✓ ${ms}ms · Redis 结果` };
    }
    return { kind: "ok", text: `✓ ${ms}ms · 执行完成` };
  };

  const runQuery = useCallback(async (forceFull = false) => {
    const t = active;
    // One in-flight execution per tab. Other tabs remain fully usable — that's
    // the whole point of the per-tab `running` flag.
    if (t?.running) return;
    if (!t?.connId) {
      setRunInfo({ kind: "warn", text: "请先选择连接 / 数据库" });
      return;
    }
    const editor = editorRef.current;
    if (!editor) return;
    const sel = editor.getSelection().trim();
    const fullDoc = editor.getDoc();
    const q = forceFull ? fullDoc : sel || fullDoc;
    if (!q.trim()) return;
    // 选中执行 = 实际执行的只是选中的片段。此时额外把编辑器完整内容也存
    // 一条版本，保证"一键还原完整脚本"始终可用。完整内容先记录（rowid 更
    // 小），实际执行的选中片段后记录，仍是组头显示的最新一条。
    const ranSelection = !!sel && q.trim() !== fullDoc.trim();
    // Whole-table UPDATE/DELETE guardrail: confirm before running.
    const g = await guardWriteConfirm(q);
    if (!g.ok) return;
    // Pin the execution to the tab that started it: result / banner / running
    // flag must land back here even if the user switches tabs mid-query.
    const tabId = t.id;
    clearEditState();
    setResultTab("data");
    setTabRunInfo(tabId, null);
    const t0 = performance.now();
    patchTab(tabId, { running: true, busyStartedAt: t0 });
    setMultiResults(null);
    setMultiResultIdx(0);
    try {
      // ③ Multi-result-set: split by `;` and execute each statement. If only
      // one statement is present, the behaviour is identical to before — no
      // sub-tabs, no overhead. Multiple statements run sequentially and each
      // result set gets its own sub-tab.
      const stmts = splitStatements(q);
      if (stmts.length > 1) {
        if (ranSelection) void api.logQuery(t.connId, t.db, fullDoc, t.qid);
        const results: QueryOutput[] = [];
        let lastError: string | null = null;
        for (let si = 0; si < stmts.length; si++) {
          const stmt = stmts[si];
          try {
            const r = await api.executeQuery(t.connId, stmt, t.db, 0, pageSize, g.allowRisky);
            results.push(r);
          } catch (e) {
            results.push(errOut(String(e)));
            lastError = String(e);
            // Continue to the next statement — one failure shouldn't abort
            // the whole batch. The user sees which statement failed in its
            // sub-tab.
          }
          void api.logQuery(t.connId, t.db, stmt, t.qid);
        }
        // 除逐条记录外，把整个查询脚本也作为一条历史存档——载入时能
        // 一键还原完整的多语句批次，而不用从历史里逐条拼回。
        void api.logQuery(t.connId, t.db, q, t.qid);
        const ms = Math.round(performance.now() - t0);
        const first = results[0];
        patchTab(tabId, { sql: q, result: first, browseCtx: null });
        setMultiResults(results);
        setMultiResultsTabId(tabId);
        setMultiResultIdx(0);
        const affected = results.reduce<number>(
          (s, x) => s + ("affected" in x && x.affected ? x.affected : 0),
          0
        );
        const affText = affected > 0 ? ` · 共影响 ${affected} 行` : "";
        setTabRunInfo(
          tabId,
          lastError
            ? { kind: "warn", text: `⚠ ${ms}ms · ${results.length} 条语句 · 含错误` }
            : { kind: "ok", text: `✓ ${ms}ms · ${results.length} 条语句执行完成${affText}` }
        );
      } else {
        const r = await api.executeQuery(t.connId, q, t.db, 0, pageSize, g.allowRisky);
        const ms = Math.round(performance.now() - t0);
        patchTab(tabId, { sql: q, result: r, browseCtx: null });
        if (ranSelection) void api.logQuery(t.connId, t.db, fullDoc, t.qid);
        void api.logQuery(t.connId, t.db, q, t.qid);
        setTabRunInfo(tabId, runStatFor(r, ms));
      }
    } catch (e) {
      const ms = Math.round(performance.now() - t0);
      patchTab(tabId, { result: errOut(String(e)), browseCtx: null });
      setTabRunInfo(tabId, { kind: "err", text: `✗ ${ms}ms · ${String(e)}` });
    } finally {
      patchTab(tabId, { running: false });
    }
  }, [active, pageSize, patchTab, setTabRunInfo]);

  // Re-run the *currently displayed* SQL at a given page (pager navigation for
  // ad-hoc query results). Uses the tab's stored `sql` — i.e. the last executed
  // statement — not the editor buffer, so paging never picks up unsaved edits.
  // `size` lets the page-size selector pass an explicit size; otherwise the
  // current `pageSize` state is used.
  const runQueryAt = useCallback(async (page: number, size?: number) => {
    const t = active;
    if (!t?.connId || t.running) return;
    const q = t.sql;
    if (!q.trim()) return;
    const sz = size ?? pageSize;
    const tabId = t.id;
    setTabRunInfo(tabId, null);
    const t0 = performance.now();
    patchTab(tabId, { running: true, busyStartedAt: t0 });
    setMultiResults(null);
    setMultiResultIdx(0);
    try {
      const r = await api.executeQuery(t.connId, q, t.db, page, sz);
      const ms = Math.round(performance.now() - t0);
      patchTab(tabId, { result: r, browseCtx: null });
      setTabRunInfo(tabId, runStatFor(r, ms));
    } catch (e) {
      const ms = Math.round(performance.now() - t0);
      patchTab(tabId, { result: errOut(String(e)), browseCtx: null });
      setTabRunInfo(tabId, { kind: "err", text: `✗ ${ms}ms · ${String(e)}` });
    } finally {
      patchTab(tabId, { running: false });
    }
  }, [active, pageSize, patchTab, setTabRunInfo]);

  // Run an arbitrary SQL on an explicit connection/database and show the result
  // in the active tab's result pane. Powers "run this referenced SQL" from a
  // chat ref card (on the ref's OWN connection, not the panel-bound one) and
  // the "问 AI：运行并分析" editor action — reusing the same backend exec path
  // as `runQuery`.
  const runSqlExplicit = useCallback(
    async (connId: string, sql: string, db: string | null) => {
      if (!connId) {
        setRunInfo({ kind: "warn", text: "请先选择连接 / 数据库" });
        return;
      }
      if (!sql.trim()) return;
      if (active?.running) return;
      // Whole-table UPDATE/DELETE guardrail: confirm before running.
      const g = await guardWriteConfirm(sql);
      if (!g.ok) return;
      const tabId = activeTabIdRef.current;
      const tabQid = active?.qid ?? null;
      clearEditState();
      setResultTab("data");
      setTabRunInfo(tabId, null);
      const t0 = performance.now();
      patchTab(tabId, { running: true, busyStartedAt: t0 });
      setMultiResults(null);
      setMultiResultIdx(0);
      try {
        const r = await api.executeQuery(connId, sql, db, 0, pageSize, g.allowRisky);
        const ms = Math.round(performance.now() - t0);
        patchTab(tabId, { sql, result: r, browseCtx: null });
        void api.logQuery(connId, db, sql, tabQid);
        setTabRunInfo(tabId, runStatFor(r, ms));
      } catch (e) {
        const ms = Math.round(performance.now() - t0);
        patchTab(tabId, { result: errOut(String(e)), browseCtx: null });
        setTabRunInfo(tabId, { kind: "err", text: `✗ ${ms}ms · ${String(e)}` });
      } finally {
        patchTab(tabId, { running: false });
      }
    },
    [pageSize, active?.qid, active?.running, patchTab, setTabRunInfo],
  );

  // 一键执行 AI 回复里的写语句（消息 SQL 代码块上的「执行」按钮）。走同一条
  // 护栏：整表 UPDATE/DELETE 先弹危险确认；执行成功 toast 影响行数并记入
  // 查询历史，失败 toast 错误并把按钮复位可重试。结果不入对话上下文——
  // AI 并不知道你手动执行了，需要它感知时继续对话说明即可。
  const execChatWriteSql = async (
    connId: string,
    db: string | null,
    sql: string
  ) => {
    if (!connId) {
      showToast("这条回复缺少连接信息，请导入查询后手动执行");
      return;
    }
    const g = await guardWriteConfirm(sql);
    if (!g.ok) return;
    try {
      const r = await api.executeQuery(connId, sql, db, 0, 50, g.allowRisky);
      const affected = "affected" in r && r.affected != null ? r.affected : null;
      showToast(
        affected != null ? `✓ 已执行 · 影响 ${affected} 行` : "✓ 已执行"
      );
      void api.logQuery(connId, db, sql);
    } catch (e) {
      showToast("✗ 执行失败: " + String(e));
      throw e;
    }
  };

  // Keep a live ref so the editor's run-key (registered once) always calls the
  // latest `runQuery` closure with the current selected connection.
  const runQueryRef = useRef<(forceFull?: boolean) => void>(() => {});
  useEffect(() => {
    runQueryRef.current = runQuery;
  }, [runQuery]);

  const findAutoHealScript = useCallback(
    (connId: string | null | undefined, errorText: string | null | undefined): DbScript | null => {
      if (!connId || !errorText) return null;
      const candidates = cachedScripts.filter(
        (s) => s.enabled && s.trigger_on_error && s.bound_conn_ids.includes(connId)
      );
      for (const s of candidates) {
        if (!s.error_pattern) return s;
        try {
          const reg = new RegExp(s.error_pattern, "i");
          if (reg.test(errorText)) return s;
        } catch {
          if (errorText.toLowerCase().includes(s.error_pattern.toLowerCase())) return s;
        }
      }
      return null;
    },
    [cachedScripts]
  );

  const handleAutoHealAndRetry = useCallback(
    async (script: DbScript, connId: string, errorText: string) => {
      setAutoHealing(true);
      try {
        showToast(`⚡ 正在运行续期自愈脚本「${script.name}」...`);
        const res = await api.runDbScript(script.id, connId, "auth_expired", errorText);
        if (res.success) {
          showToast(
            `✓「${script.name}」执行成功！${res.updated_credentials ? " 已刷新连接凭证。" : ""}`
          );
          if (script.auto_retry_query) {
            void runQuery();
          }
        } else {
          showToast(`✗ 续期脚本未成功: ${res.stderr || `退出码 ${res.exit_code}`}`);
        }
      } catch (e) {
        showToast("✗ 运行自愈脚本失败: " + String(e));
      } finally {
        setAutoHealing(false);
      }
    },
    [showToast, runQuery]
  );

  /// Build the SQL-editor right-click menu (Navicat-style). `hasSel` reflects
  /// whether text is selected and gates the selection-only commands.
  /// Stage editor SQL on the chat composer (ADR: Chat 引用 SQL, 方案 B).
  ///
  /// `scope: "statement"` snaps to `;` boundaries so the model never receives
  /// half a statement; `"full"` takes the whole tab. The reference carries the
  /// *tab's* connection/db, which is deliberately not the chat panel's binding
  /// — asking about a prod query while the chat sits on staging must not
  /// silently retarget the SQL.
  ///
  /// `prompt` pre-fills the input only when it is empty, so a half-typed
  /// question is never clobbered.
  const attachSqlRef = (scope: "statement" | "selection" | "full", prompt?: string) => {
    const ed = editorRef.current;
    const t = active;
    if (!ed || !t) return;

    const sel = ed.getSelection().trim();
    let sql = "";
    let actualScope: "statement" | "selection" | "full" = scope;

    if (scope === "full") {
      sql = ed.getDoc().trim();
      actualScope = "full";
    } else if (scope === "selection") {
      sql = sel || ed.getStatement().trim();
      actualScope = sel ? "selection" : "statement";
    } else {
      // "statement"
      if (sel) {
        sql = sel;
        actualScope = "selection";
      } else {
        sql = ed.getStatement().trim();
        actualScope = "statement";
      }
    }

    if (!sql) {
      showToast("没有可引用的 SQL");
      return;
    }
    if (!t.connId) {
      showToast("请先为当前查询选择连接 / 数据库");
      return;
    }

    const ref: SqlReference = {
      conn_id: t.connId,
      tab_id: t.id,
      db: t.db ?? null,
      scope: actualScope,
      sql,
    };

    // 将编辑器的数据库与连接信息同步到 Chat 会话
    setChatConnId(t.connId);
    setChatDb(t.db ?? null);

    setPendingRefs((prev) =>
      prev.some(
        (r) =>
          r.sql === ref.sql &&
          r.conn_id === ref.conn_id &&
          r.db === ref.db &&
          r.scope === ref.scope,
      )
        ? prev
        : [...prev, ref],
    );
    setChatOpen(true);
    localStorage.setItem("cq_chat_open", "1");

    const connName = findConn(t.connId)?.name ?? "未知连接";
    const dbName = t.db || "默认库";
    const scopeDesc =
      actualScope === "full"
        ? "整个查询"
        : actualScope === "selection"
        ? "选中的单条 SQL"
        : "当前单条 SQL";
    showToast(`已将【${connName} · ${dbName}】的${scopeDesc}引用到 Chat`);

    // The panel may be mounting this same tick; reach for its textarea after.
    window.setTimeout(() => {
      const input = document.getElementById(
        "chat-input",
      ) as HTMLTextAreaElement | null;
      if (!input) return;
      if (prompt && !input.value.trim()) input.value = prompt;
      input.focus();
    }, 0);
  };

  const buildEditorMenu = (hasSel: boolean): MenuItem[] => {
    const ed = editorRef.current;
    return [
      // 运行类操作放最前：右键菜单的最高频动作。
      { type: "item", label: "运行已选择", disabled: !hasSel, onClick: () => runQueryRef.current() },
      { type: "item", label: "运行全部", onClick: () => runQueryRef.current(true) },
      { type: "sep" },
      { type: "item", label: "格式化 SQL", onClick: () => ed?.formatSql() },
      { type: "item", label: "注释 / 取消注释", onClick: () => ed?.toggleComment() },
      { type: "item", label: "转换为大写", disabled: !hasSel, onClick: () => ed?.changeCase(true) },
      { type: "item", label: "转换为小写", disabled: !hasSel, onClick: () => ed?.changeCase(false) },
      { type: "sep" },
      // "引用" only stages the SQL; the three verbs additionally pre-fill a
      // question. Both paths go through the same reference, so the chat log
      // always shows exactly what the model got.
      {
        type: "item",
        label: hasSel ? "💬 引用选中语句到 Chat" : "💬 引用当前语句到 Chat",
        onClick: () => attachSqlRef(hasSel ? "selection" : "statement"),
      },
      {
        type: "item",
        label: "💬 引用整个查询到 Chat",
        onClick: () => attachSqlRef("full"),
      },
      {
        type: "item",
        label: "💬 问 AI：解释这段 SQL",
        onClick: () =>
          attachSqlRef(
            hasSel ? "selection" : "statement",
            "请解释这段 SQL 的执行逻辑与潜在问题。",
          ),
      },
      {
        type: "item",
        label: "💬 问 AI：优化这段 SQL",
        onClick: () =>
          attachSqlRef(
            hasSel ? "selection" : "statement",
            "请分析这段 SQL 的性能瓶颈并给出优化建议（含索引建议）。",
          ),
      },
      {
        type: "item",
        label: "💬 问 AI：运行并分析这段 SQL",
        onClick: () => {
          const sql = (
            hasSel
              ? editorRef.current?.getSelection()
              : editorRef.current?.getStatement()
          )?.trim() ?? "";
          if (sql && active.connId) void runSqlExplicit(active.connId, sql, active.db);
          attachSqlRef(
            hasSel ? "selection" : "statement",
            "请分析这段 SQL 的执行计划与运行结果（结果已在右侧结果区展示），指出性能瓶颈与优化方向。",
          );
        },
      },
      { type: "sep" },
      // 剪贴板 / 编辑类低频操作归入末尾分组。
      { type: "item", label: "撤销", onClick: () => ed?.undo() },
      { type: "item", label: "重做", onClick: () => ed?.redo() },
      { type: "sep" },
      { type: "item", label: "剪切", disabled: !hasSel, onClick: () => ed?.cut() },
      { type: "item", label: "复制", disabled: !hasSel, onClick: () => ed?.copy() },
      { type: "item", label: "粘贴", onClick: () => void ed?.paste() },
      { type: "item", label: "删除", disabled: !hasSel, onClick: () => ed?.deleteSelection() },
      { type: "sep" },
      { type: "item", label: "全选", onClick: () => ed?.selectAll() },
    ];
  };

  const explainQuery = useCallback(async () => {
    const t = active;
    if (t?.running) return;
    if (!t?.connId) {
      setRunInfo({ kind: "warn", text: "请先选择连接 / 数据库" });
      return;
    }
    const editor = editorRef.current;
    const sel = editor?.getSelection().trim();
    const statement = editor?.getStatement?.()?.trim();
    const doc = editor?.getDoc().trim();
    const q =
      sel ||
      statement ||
      doc ||
      t.sql?.trim() ||
      (browseCtx ? `SELECT * FROM \`${browseCtx.db}\`.\`${browseCtx.table}\` LIMIT 50;` : "");
    if (!q.trim()) {
      showToast("没有可分析执行计划的 SQL 语句");
      return;
    }
    clearEditState();
    setExplainView(null);
    setResultTab("explain");
    const tabId = t.id;
    setTabRunInfo(tabId, null);
    const t0 = performance.now();
    patchTab(tabId, { running: true, busyStartedAt: t0 });
    try {
      const db = t.db || browseCtx?.db || "";
      const v = await api.explainVisual(t.connId, q, db);
      const ms = Math.round(performance.now() - t0);
      setExplainView(v);
      setTabRunInfo(tabId, { kind: "ok", text: `✓ ${ms}ms · 执行计划已生成（${v.format}）` });
    } catch (e) {
      const ms = Math.round(performance.now() - t0);
      setExplainView(null);
      setTabRunInfo(tabId, { kind: "err", text: `✗ ${ms}ms · ${String(e)}` });
    } finally {
      patchTab(tabId, { running: false });
    }
  }, [active, browseCtx, clearEditState, patchTab, setTabRunInfo]);

  const selectConn = (id: string) => {
    setSelId(id);
    setSelDb(null);
  };

  // Selecting a database node in the tree only records the "intended" context
  // (selDb / selId). It is inherited by freshly created queries, but it never
  // switches an existing query tab's connection/db (Phase 26). The editor
  // schema is driven by the ACTIVE TAB, not by this global state.
  const onSelectDb = useCallback((connId: string, db: string) => {
    setSelDb(db);
    setSelId((prev) => (prev === connId ? prev : connId));
  }, []);

  const browseTable = useCallback(
    async (
      connId: string,
      db: string,
      table: string,
      page: number = 0,
      pageSize: number = PAGE_SIZE
    ) => {
      clearEditState();
      setResultTab("data");
      setSelDb(db);
      setMultiResults(null);
      setMultiResultIdx(0);

      // Track recently visited table (max 5 items, latest first)
      setRecentTables((prev) => {
        const next = [{ connId, db, table }, ...prev.filter((x) => !(x.connId === connId && x.db === db && x.table === table))].slice(0, 5);
        try {
          localStorage.setItem("cq_recent_tables", JSON.stringify(next));
        } catch {}
        return next;
      });

      const currentTabs = tabsRef.current;
      const currentActiveId = activeTabIdRef.current;
      const currentActive = currentTabs.find((t) => t.id === currentActiveId);
      const isAlreadyInThisTableTab =
        currentActive?.kind === "table" &&
        currentActive?.browseCtx?.connId === connId &&
        currentActive?.browseCtx?.db === db &&
        currentActive?.browseCtx?.table === table;

      const existingTab = currentTabs.find(
        (t) =>
          t.kind === "table" &&
          t.browseCtx?.connId === connId &&
          t.browseCtx?.db === db &&
          t.browseCtx?.table === table
      );

      // Save current tab filter state before switching
      if (!isAlreadyInThisTableTab) {
        tabFiltersRef.current[currentActiveId] = {
          conditions: filterConditions,
          inlineFilters: inlineColFilters,
          filterRowOpen: filterRowVisible,
        };
      }

      let targetTabId: string;
      const loadStartedAt = performance.now();

      if (isAlreadyInThisTableTab) {
        targetTabId = currentActiveId;
        setActiveTab((t) => ({ ...t, loading: true, busyStartedAt: loadStartedAt }));
      } else if (existingTab) {
        targetTabId = existingTab.id;
        activeTabIdRef.current = existingTab.id;
        setActiveTabId(existingTab.id);
        const saved = tabFiltersRef.current[existingTab.id];
        if (saved) {
          setFilterConditions(saved.conditions || []);
          setInlineColFilters(saved.inlineFilters || {});
          setFilterRowVisible(saved.filterRowOpen !== false);
        } else {
          setFilterConditions([]);
          setInlineColFilters({});
          setFilterRowVisible(true);
        }
        setTabs((prev) =>
          prev.map((t) =>
            t.id === existingTab.id
              ? { ...t, loading: true, busyStartedAt: loadStartedAt }
              : t
          )
        );
      } else {
        // ★ 核心改进：双击表时 0ms 立即创建并激活 Tab，带 loading 状态！
        targetTabId = genTabId();
        const placeholderTab: QueryTab = {
          id: targetTabId,
          name: table,
          kind: "table",
          sql: `SELECT * FROM \`${db}\`.\`${table}\` LIMIT ${pageSize};`,
          result: null,
          browseCtx: { connId, db, table, page, pageSize },
          connId,
          db,
          qid: genQid(),
          loading: true,
          busyStartedAt: loadStartedAt,
        };
        tabFiltersRef.current[targetTabId] = {
          conditions: [],
          inlineFilters: {},
          filterRowOpen: true,
        };
        setFilterConditions([]);
        setInlineColFilters({});
        setFilterRowVisible(true);
        activeTabIdRef.current = targetTabId;
        setTabs((prev) => [...prev, placeholderTab]);
        setActiveTabId(targetTabId);
      }

      const t0 = performance.now();
      try {
        const r = await api.browseTable(connId, db, table, page, pageSize);
        const ms = Math.round(performance.now() - t0);

        setTabs((prev) =>
          prev.map((t) =>
            t.id === targetTabId
              ? {
                  ...t,
                  result: r,
                  browseCtx: { connId, db, table, page, pageSize },
                  loading: false,
                }
              : t
          )
        );
        setTabRunInfo(targetTabId, runStatFor(r, ms));
      } catch (e) {
        const ms = Math.round(performance.now() - t0);
        setTabs((prev) =>
          prev.map((t) =>
            t.id === targetTabId
              ? {
                  ...t,
                  result: errOut(String(e)),
                  loading: false,
                }
              : t
          )
        );
        setTabRunInfo(targetTabId, { kind: "err", text: `✗ ${ms}ms · ${String(e)}` });
      }
    },
    [setTabRunInfo]
  );

  // Execute full-table query with WHERE clause pushed down to database
  const handleFilterApply = async (whereSql: string) => {
    if (!browseCtx) return;
    const { connId, db, table, pageSize: ps } = browseCtx;
    const cleanWhere = whereSql.trim();
    if (!cleanWhere) {
      void browseTable(connId, db, table, 0, ps);
      return;
    }
    const whereClause = cleanWhere.replace(/^WHERE\s+/i, "").trim();
    const fullSql = `SELECT * FROM \`${db}\`.\`${table}\` WHERE ${whereClause} LIMIT ${ps};`;
    const t0 = performance.now();
    const tabId = activeTabIdRef.current;
    try {
      patchTab(tabId, { loading: true, busyStartedAt: t0 });
      const r = await api.executeQuery(
        connId,
        fullSql,
        db,
        0,
        ps,
        false,
        queryTimeoutSecs
      );
      const ms = Math.round(performance.now() - t0);
      const prevPks = active?.result?.kind === "table" ? active.result.primaryKeys : undefined;
      if (r.kind === "table" && (!r.primaryKeys || r.primaryKeys.length === 0) && prevPks && prevPks.length > 0) {
        r.primaryKeys = prevPks;
      }
      patchTab(tabId, {
        result: r,
        browseCtx: { connId, db, table, page: 0, pageSize: ps },
        loading: false,
      });
      setTabRunInfo(tabId, runStatFor(r, ms));
    } catch (e) {
      const ms = Math.round(performance.now() - t0);
      patchTab(tabId, { loading: false });
      setTabRunInfo(tabId, { kind: "err", text: `✗ ${ms}ms · ${String(e)}` });
    }
  };

  // Delete selected rows with confirmation modal (context menu / data grid)
  const handleDeleteSelectedRows = async () => {
    const targetRows =
      ctxMenu?.rows && ctxMenu.rows.length > 0
        ? [...ctxMenu.rows]
        : Array.from(selRows).sort((a, b) => a - b);
    setCtxMenu(null);
    if (!result || result.kind !== "table" || targetRows.length === 0) return;

    // 1. 确定目标连接、数据库、数据表
    const connId = browseCtx?.connId ?? active?.connId;
    const db = browseCtx?.db ?? active?.db;
    const table =
      browseCtx?.table ??
      extractTableFromSql(active?.sql ?? "") ??
      "";

    if (!connId || !db || !table) {
      showToast("无法确定目标数据表，无法执行删除");
      return;
    }

    // 2. 解析主键列
    let pks =
      result.primaryKeys && result.primaryKeys.length > 0
        ? [...result.primaryKeys]
        : [];

    if (pks.length === 0) {
      try {
        const cols = await api.listColumns(connId, db, table);
        const priCols = cols.filter((c) => c.key === "PRI").map((c) => c.name);
        if (priCols.length > 0) {
          pks = priCols;
          result.primaryKeys = priCols;
        }
      } catch (err) {
        console.warn("Failed to fetch primary keys via listColumns:", err);
      }
    }

    // 回退策略：检查常见主键字段如 id 或 *_id
    if (pks.length === 0) {
      const idCol = result.columns.find((c) => {
        const low = c.toLowerCase();
        return low === "id" || low.endsWith("_id");
      });
      if (idCol) {
        pks = [idCol];
      }
    }

    if (pks.length === 0) {
      showToast("无法删除：该表未检测到主键，无法安全唯一定位行");
      return;
    }

    const pkIndices = pks.map((pk) => result.columns.indexOf(pk));
    if (pkIndices.some((idx) => idx === -1)) {
      showToast("无法删除：当前结果集中缺少主键列数据");
      return;
    }

    // 3. 构造弹窗确认文案
    const count = targetRows.length;
    let message = "";
    if (count === 1) {
      const ri = targetRows[0];
      const row = result.rows[ri];
      const pkDetails = pks
        .map((pk, idx) => `${pk} = ${row?.[pkIndices[idx]] ?? ""}`)
        .join(", ");
      message = `确定要从「${table}」中删除选中的第 ${ri + 1} 行数据吗？\n${
        pkDetails ? `定位主键：${pkDetails}\n` : ""
      }\n⚠️ 确认后将直接从数据库中删除，操作不可撤销！`;
    } else {
      message = `确定要从「${table}」中删除选中的 ${count} 行数据吗？\n\n⚠️ 确认后将直接从数据库中删除，操作不可撤销！`;
    }

    // 4. 弹窗确认
    const confirmed = await confirmAsync(
      message,
      `删除数据确认（${count} 行）`,
      true,
      "删除"
    );
    if (!confirmed) return;

    // 5. 执行数据库删除
    try {
      let successCount = 0;
      for (const ri of targetRows) {
        const row = result.rows[ri];
        if (!row) continue;
        const pkPairs = pks.map((pk, idx) => ({
          col: pk,
          val: row[pkIndices[idx]] ?? "",
        }));
        await api.deleteRow(connId, db, table, pkPairs);
        successCount++;
      }

      showToast(`已成功删除 ${successCount} 行数据`);

      // 清除选区和待处理状态
      setSelRows(new Set());
      setSelCols(new Set());
      setSelCell(null);
      setDeletes((prev) => {
        const next = new Set(prev);
        for (const ri of targetRows) next.delete(ri);
        return next;
      });
      setEdits((prev) => {
        const next = { ...prev };
        for (const ri of targetRows) delete next[ri];
        return next;
      });

      // 6. 刷新数据
      if (browseCtx) {
        if (filterConditions.length > 0) {
          const sql = buildWhereSql(filterConditions);
          void handleFilterApply(sql);
        } else {
          void browseTable(
            browseCtx.connId,
            browseCtx.db,
            browseCtx.table,
            browseCtx.page,
            browseCtx.pageSize
          );
        }
      } else {
        void runQuery();
      }
    } catch (e) {
      showToast("删除失败: " + String(e));
      if (browseCtx) {
        void browseTable(
          browseCtx.connId,
          browseCtx.db,
          browseCtx.table,
          browseCtx.page,
          browseCtx.pageSize
        );
      }
    }
  };

  // Page-size selector in the pager. For ad-hoc results we re-run the displayed
  // SQL at page 0 with the new size; for table browse we re-browse with it.
  // The size is passed explicitly so we don't read the not-yet-updated
  // `pageSize` state via a stale closure.
  const changePageSize = (v: number) => {
    setPageSize(v);
    if (browseCtx) {
      void browseTable(browseCtx.connId, browseCtx.db, browseCtx.table, 0, v);
    } else {
      void runQueryAt(0, v);
    }
  };

  // Pager navigation: table browse uses browseTable, ad-hoc query results use
  // runQueryAt (re-runs the displayed SQL at the requested page).
  const goPage = (p: number) => {
    if (!result || result.kind !== "table" || result.total == null) return;
    const ps = browseCtx?.pageSize ?? pageSize;
    const totalPages = Math.max(1, Math.ceil(result.total / ps));
    const np = Math.min(Math.max(0, p), totalPages - 1);
    if (browseCtx) {
      void browseTable(browseCtx.connId, browseCtx.db, browseCtx.table, np, ps);
    } else {
      void runQueryAt(np);
    }
  };

  const pager =
    result && result.kind === "table" && result.total != null ? (
      (() => {
        const ps = browseCtx?.pageSize ?? pageSize;
        const totalPages = Math.max(1, Math.ceil(result.total / ps));
        const cur = result.page ?? 0;
        const doJump = () => {
          const n = parseInt(jumpPage, 10);
          if (!Number.isNaN(n)) goPage(n - 1);
          setJumpPage("");
        };
        return (
          <div className="pager">
            <button disabled={cur <= 0} onClick={() => goPage(cur - 1)}>
              上一页
            </button>
            <span className="pager-info">
              第 {cur + 1} / {totalPages} 页 · 共 {result.total} 行
            </span>
            <button disabled={cur + 1 >= totalPages} onClick={() => goPage(cur + 1)}>
              下一页
            </button>
            <span className="pager-sep" />
            <label className="pager-size">
              每页
              <select
                value={ps}
                onChange={(e) => changePageSize(Number(e.target.value))}
              >
                {PAGE_SIZE_OPTIONS.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
              行
            </label>
            <span className="pager-jump">
              跳至
              <input
                type="number"
                min={1}
                max={totalPages}
                value={jumpPage}
                onChange={(e) => setJumpPage(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") doJump();
                }}
                className="pager-jump-input"
              />
              页
              <button onClick={doJump}>跳转</button>
            </span>
            {ps > 200 && (
              <span className="pager-warn">
                ⚠ 每页 {ps} 行：结果集较大，内存与渲染开销升高
              </span>
            )}
          </div>
        );
      })()
    ) : null;

  const browseRedisKey = useCallback(
    async (connId: string, db: number, key: string) => {
      clearEditState();
      setResultTab("data");
      setMultiResults(null);
      setMultiResultIdx(0);
      const t0 = performance.now();
      try {
        const r = await api.browseRedisKey(connId, db, key);
        const ms = Math.round(performance.now() - t0);
        setActiveTab((t) => ({ ...t, result: r, browseCtx: null }));
        setRunInfo(runStatFor(r, ms));
      } catch (e) {
        const ms = Math.round(performance.now() - t0);
        setActiveTab((t) => ({ ...t, result: errOut(String(e)), browseCtx: null }));
        setRunInfo({ kind: "err", text: `✗ ${ms}ms · ${String(e)}` });
      }
    },
    []
  );

  // Fetch and display the full table structure (columns, indexes, DDL) in
  // the result panel. If not already on this table tab, jumps to existing
  // tab or opens a dedicated new tab so the current query tab isn't stomped.
  const showStructure = useCallback(
    async (connId: string, db: string, table: string) => {
      clearEditState();
      setSelDb(db);
      setSelId((prev) => (prev === connId ? prev : connId));
      setStructSubTab("columns");

      // Track recently visited table (max 5 items, latest first)
      setRecentTables((prev) => {
        const next = [
          { connId, db, table },
          ...prev.filter(
            (x) => !(x.connId === connId && x.db === db && x.table === table)
          ),
        ].slice(0, 5);
        try {
          localStorage.setItem("cq_recent_tables", JSON.stringify(next));
        } catch {}
        return next;
      });

      const currentTabs = tabsRef.current;
      const currentActiveId = activeTabIdRef.current;
      const currentActive = currentTabs.find((t) => t.id === currentActiveId);

      const isAlreadyInThisTableTab =
        currentActive?.kind === "table" &&
        currentActive?.browseCtx?.connId === connId &&
        currentActive?.browseCtx?.db === db &&
        currentActive?.browseCtx?.table === table;

      const existingTab = currentTabs.find(
        (t) =>
          t.kind === "table" &&
          t.browseCtx?.connId === connId &&
          t.browseCtx?.db === db &&
          t.browseCtx?.table === table
      );

      // Save current tab filter state before switching
      if (!isAlreadyInThisTableTab) {
        tabFiltersRef.current[currentActiveId] = {
          conditions: filterConditions,
          inlineFilters: inlineColFilters,
          filterRowOpen: filterRowVisible,
        };
      }

      if (isAlreadyInThisTableTab) {
        setResultTab("structure");
      } else if (existingTab) {
        // 如果该表已经在某个 tab 中打开，直接跳转到该页签！
        activeTabIdRef.current = existingTab.id;
        setActiveTabId(existingTab.id);
        const saved = tabFiltersRef.current[existingTab.id];
        if (saved) {
          setFilterConditions(saved.conditions || []);
          setInlineColFilters(saved.inlineFilters || {});
          setFilterRowVisible(saved.filterRowOpen !== false);
        } else {
          setFilterConditions([]);
          setInlineColFilters({});
          setFilterRowVisible(true);
        }
        setResultTab("structure");
      } else {
        // 否则新开一个 Tab 页签展示该表！
        const targetTabId = genTabId();
        const newTab: QueryTab = {
          id: targetTabId,
          name: table,
          kind: "table",
          sql: `SELECT * FROM \`${db}\`.\`${table}\` LIMIT ${PAGE_SIZE};`,
          result: null,
          browseCtx: { connId, db, table, page: 0, pageSize: PAGE_SIZE },
          connId,
          db,
          qid: genQid(),
          loading: false,
        };

        activeTabIdRef.current = targetTabId;
        setTabs((prev) => [...prev, newTab]);
        setActiveTabId(targetTabId);
        setFilterConditions([]);
        setInlineColFilters({});
        setFilterRowVisible(true);
        setResultTab("structure");
      }

      // 拉取表结构数据
      try {
        const data = await api.describeTable(connId, db, table);
        setStructureView({ connId, db, table, data });
        setResultTab("structure");
      } catch (e) {
        setRunInfo({ kind: "err", text: "加载表结构失败: " + String(e) });
      }
    },
    [filterConditions, inlineColFilters, filterRowVisible]
  );

  // Fetch and display FK relationships in a database (ADR-021), aware of the current table.
  const showRelationships = useCallback(
    async (connId: string, db: string, currentTable?: string | null) => {
      clearEditState();
      try {
        const fks = await api.listRelationships(connId, db);
        setRelationshipView({ connId, db, fks, table: currentTable ?? null });
        setResultTab("relation");
      } catch (e) {
        setRunInfo({ kind: "err", text: "加载表关系失败: " + String(e) });
      }
    },
    []
  );

  // Result-sub-tab navigation: switch to a view, fetching its data lazily from
  // the currently browsed table or active query SQL when the cached view is absent.
  const gotoStructure = () => {
    if (structureView) {
      setResultTab("structure");
      return;
    }
    const connId = browseCtx?.connId ?? active?.connId;
    const db = browseCtx?.db ?? active?.db;
    const table =
      browseCtx?.table ??
      extractTableFromSql(active?.sql || editorRef.current?.getDoc() || "");
    if (connId && db && table) {
      void showStructure(connId, db, table);
    } else {
      showToast("无法从当前查询中识别目标数据表");
    }
  };

  const gotoRelation = () => {
    const currentTable =
      browseCtx?.table ??
      extractTableFromSql(active?.sql || editorRef.current?.getDoc() || "");
    if (relationshipView) {
      if (currentTable && relationshipView.table !== currentTable) {
        setRelationshipView((prev) => (prev ? { ...prev, table: currentTable } : null));
      }
      setResultTab("relation");
      return;
    }
    const connId = browseCtx?.connId ?? active?.connId;
    const db = browseCtx?.db ?? active?.db;
    if (connId && db) {
      void showRelationships(connId, db, currentTable);
    } else {
      showToast("请先选择数据库连接与数据库");
    }
  };

  const gotoExplain = useCallback(async () => {
    if (explainView) {
      setResultTab("explain");
      return;
    }
    await explainQuery();
  }, [explainView, explainQuery]);

  // --- Inline edit handlers (ADR-018) --------------------------------------
  // Commit the in-progress cell edit into the `edits` overlay. The displayed
  // value falls back to the DB snapshot when no overlay entry exists, so the
  // WHERE clause always uses original primary-key values.
  const commitCell = () => {
    if (!editing) return;
    setEdits((prev) => {
      const row = { ...(prev[editing.ri] ?? {}) };
      row[editing.ci] = draft;
      return { ...prev, [editing.ri]: row };
    });
    setEditing(null);
  };

  // Persist all pending changes: UPDATEs (edits minus deleted rows), INSERTs
  // (new rows), then DELETEs (marked rows). Order matters: skip edits on rows
  // that are also marked for deletion — there's no point updating a row we're
  // about to delete. Any failure stops and keeps the overlays so the user can
  // fix and retry.
  const handleSaveEdit = async () => {
    if (!browseCtx || !result || result.kind !== "table" || !result.primaryKeys) return;
    const pkIdx = result.primaryKeys
      .map((pk) => result.columns.indexOf(pk))
      .filter((i) => i >= 0);
    try {
      // 1. UPDATEs — skip rows also marked for deletion.
      for (const riStr of Object.keys(edits)) {
        const ri = Number(riStr);
        if (deletes.has(ri)) continue;
        const row = result.rows[ri];
        if (!row) continue;
        const pk = pkIdx.map((ci) => ({ col: result.columns[ci], val: row[ci] }));
        const set = Object.entries(edits[ri]).map(([ciStr, v]) => ({
          col: result.columns[Number(ciStr)],
          val: v,
        }));
        if (set.length === 0) continue;
        await api.applyEdit({
          connId: browseCtx.connId,
          database: browseCtx.db,
          table: browseCtx.table,
          pk,
          set,
        });
      }
      // 2. INSERTs — omit empty cells so DB defaults apply.
      for (const insertRow of inserts) {
        const values = Object.entries(insertRow)
          .map(([ciStr, v]) => ({ col: result.columns[Number(ciStr)], val: v }))
          .filter((v) => v.val !== "");
        if (values.length === 0) continue;
        await api.insertRow(
          browseCtx.connId,
          browseCtx.db,
          browseCtx.table,
          values
        );
      }
      // 3. DELETEs — locate by original PK snapshot.
      for (const ri of deletes) {
        const row = result.rows[ri];
        if (!row) continue;
        const pk = pkIdx.map((ci) => ({ col: result.columns[ci], val: row[ci] }));
        await api.deleteRow(browseCtx.connId, browseCtx.db, browseCtx.table, pk);
      }
      clearEditState();
      await browseTable(
        browseCtx.connId,
        browseCtx.db,
        browseCtx.table,
        browseCtx.page,
        browseCtx.pageSize
      );
    } catch (e) {
      showToast("保存失败: " + String(e));
    }
  };

  const handleUndoEdit = () => clearEditState();

  // Append a blank insert row. The user fills in cells; empty cells are omitted
  // from the eventual INSERT so DB defaults (AUTO_INCREMENT etc) apply.
  const addInsertRow = () => {
    setInserts((prev) => [...prev, {}]);
  };

  // Remove a pending insert row (before it's committed).
  const removeInsertRow = (ii: number) => {
    setInserts((prev) => prev.filter((_, i) => i !== ii));
  };

  // Update a cell in a pending insert row.
  const setInsertCell = (ii: number, ci: number, val: string) => {
    setInserts((prev) => {
      const next = [...prev];
      next[ii] = { ...(next[ii] ?? {}), [ci]: val };
      return next;
    });
  };

  // Render the result grid. When `editable`, cells become double-click-to-edit
  // with dirty highlighting; rows get a delete toggle; and a "new row" is
  // appended at the bottom for INSERT. Otherwise it's a plain read-only table
  // (or Redis lines). Primary-key columns are tagged with a key glyph.
  const renderData = () => {
    const fmt = fmtCell;
    if (active?.loading || running) {
      return (
        <div className="table-loading-container">
          <div className="table-loading-spinner" />
          <div className="table-loading-text">
            正在读取 <b>{active?.name || "数据"}</b> 表数据…
          </div>
          <div className="table-loading-sub">
            {active?.browseCtx ? `正在连接数据库执行查询 (第 ${(active.browseCtx.page || 0) + 1} 页)…` : "正在执行查询…"}
            <ElapsedTimer prefix=" · 已耗时 " startedAt={active?.busyStartedAt} />
          </div>
        </div>
      );
    }
    if (!result) return <div className="empty">执行查询以查看结果</div>;
    if (result.kind === "redis") {
      // ADR-025 Phase A1: when browsing a single key, `value` is populated with
      // a structured view — render a type-aware viewer.  Fall back to flat lines
      // for ad-hoc queries (backward-compatible).
      if (result.value) {
        return (
          <RedisValueViewer
            value={result.value}
            ttl={result.ttl}
            size={result.size}
          />
        );
      }
      return (
        <div className="redis-result">
          {result.lines.map((l, i) => (
            <div key={i} className="redis-line">
              {l}
            </div>
          ))}
          {result.note && (
            <div
              className={
                "redis-note" +
                (result.lines.length === 0 ? " redis-error" : "")
              }
            >
              <span>{result.note}</span>
              {result.lines.length === 0 && (
                <div style={{ display: "inline-flex", gap: 6, marginLeft: "auto", flexShrink: 0 }}>
                  {(() => {
                    const healScript = findAutoHealScript(active?.connId, result.note);
                    if (!healScript) return null;
                    return (
                      <button
                        type="button"
                        className="btn-diagnose-fix"
                        style={{
                          background: "rgba(99, 102, 241, 0.2)",
                          borderColor: "var(--brand, #6366f1)",
                          color: "#818cf8",
                        }}
                        disabled={autoHealing}
                        onClick={() =>
                          active?.connId &&
                          handleAutoHealAndRetry(healScript, active.connId, result.note)
                        }
                        title={`执行「${healScript.name}」刷新凭证并自动重试`}
                      >
                        {autoHealing ? "⚡ 正在续期…" : `⚡ 运行续期脚本「${healScript.name}」并重试`}
                      </button>
                    );
                  })()}
                  <button
                    type="button"
                    className="btn-diagnose-fix"
                    onClick={() => diagnoseSqlError(active?.sql, result.note)}
                    title="让 AI 分析该报错原因并提供修复 SQL"
                  >
                    💡 AI 诊断并修复
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      );
    }
    if (result.kind !== "table") {
      return (
        <div className="empty">未知结果类型：{String((result as any).kind)}</div>
      );
    }
    const cols = Array.isArray(result.columns) ? result.columns : [];
    const rows = Array.isArray(result.rows) ? result.rows : [];
    const pkSet = new Set(
      Array.isArray(result.primaryKeys) ? result.primaryKeys : []
    );
    if (cols.length === 0) {
      // Write statement: no result set, but the backend reported
      // rows_affected / last_insert_id — render a completion card instead of
      // a bare "无结果集".
      if (result.affected != null) {
        const id =
          result.lastInsertId != null && result.lastInsertId > 0
            ? result.lastInsertId
            : null;
        return (
          <div className="write-done">
            <div className="write-icon">✓</div>
            <div className="write-title">写操作执行成功</div>
            <div className="write-detail">
              {id != null ? (
                <>
                  影响 <b>{result.affected}</b> 行 · 自增ID <b>{id}</b>
                </>
              ) : (
                <>
                  影响 <b>{result.affected}</b> 行
                </>
              )}
            </div>
            <div className="write-hint">语句已提交，可执行 SELECT 验证结果</div>
          </div>
        );
      }
      return <div className="empty">无结果集</div>;
    }

    // --- #3: filter / search / sort on the in-memory page only ----------
    // `viewRows` carries the ORIGINAL row index so edits/deletes still map to
    // the real row even after sorting/filtering.
    let viewRows: { origRi: number; row: string[] }[] = rows.map((row, ri) => ({
      origRi: ri,
      row,
    }));
    if (Object.keys(colFilters).length > 0 || gridSearch.trim() || filterConditions.length > 0) {
      viewRows = viewRows.filter(({ row }) => rowMatches(row, cols));
    }
    if (gridSort) {
      const ci = gridSort.col;
      const dir = gridSort.dir === "asc" ? 1 : -1;
      viewRows = [...viewRows].sort((a, b) => {
        const av = a.row[ci] ?? "";
        const bv = b.row[ci] ?? "";
        const an = Number(av);
        const bn = Number(bv);
        if (!Number.isNaN(an) && !Number.isNaN(bn) && av !== "" && bv !== "") {
          return (an - bn) * dir;
        }
        const ad = Date.parse(av);
        const bd = Date.parse(bv);
        if (!Number.isNaN(ad) && !Number.isNaN(bd) && av !== "" && bv !== "") {
          return (ad - bd) * dir;
        }
        return av.localeCompare(bv) * dir;
      });
    }

    // --- Transpose View (inspired by DBX) ----------------------------------
    if (isTransposed && viewRows.length > 0) {
      const activeIdx = Math.min(Math.max(0, transposeRowIdx), viewRows.length - 1);
      const activeRowObj = viewRows[activeIdx];
      const activeRow = activeRowObj.row;
      const origRi = activeRowObj.origRi;

      const filteredCols = cols
        .map((c, i) => ({ colName: c, colIdx: i, val: activeRow[i] }))
        .filter(({ colName }) =>
          !transposeFilter.trim() || colName.toLowerCase().includes(transposeFilter.toLowerCase())
        );

      return (
        <div className="transpose-container">
          <div className="transpose-toolbar">
            <div className="transpose-nav">
              <button
                disabled={activeIdx <= 0}
                onClick={() => setTransposeRowIdx(activeIdx - 1)}
                title="查看上一条数据"
                className="transpose-nav-btn"
              >
                ◀ 上一条
              </button>
              <span className="transpose-pos">
                第 <b>{activeIdx + 1}</b> / {viewRows.length} 条
                <span className="transpose-orig-idx">（原始行 #{origRi + 1}）</span>
              </span>
              <button
                disabled={activeIdx >= viewRows.length - 1}
                onClick={() => setTransposeRowIdx(activeIdx + 1)}
                title="查看下一条数据"
                className="transpose-nav-btn"
              >
                下一条 ▶
              </button>
            </div>
            <div className="transpose-search">
              <input
                placeholder="筛选字段名…"
                value={transposeFilter}
                onChange={(e) => setTransposeFilter(e.target.value)}
                className="transpose-filter-input"
              />
              {transposeFilter && (
                <button
                  className="clear-filter"
                  onClick={() => setTransposeFilter("")}
                  title="清空字段过滤"
                  style={{ marginLeft: 4 }}
                >
                  ×
                </button>
              )}
            </div>
            <div className="transpose-hint">
              双击单元格查看完整内容 · 右键复制
            </div>
          </div>
          <div className="transpose-table-wrap">
            <table className="transpose-table">
              <thead>
                <tr>
                  <th style={{ width: "48px" }}>#</th>
                  <th style={{ width: "220px" }}>字段名</th>
                  <th>字段值</th>
                </tr>
              </thead>
              <tbody>
                {filteredCols.map(({ colName, colIdx, val }, idx) => {
                  const isPk = pkSet.has(colName);
                  const ov = edits[origRi]?.[colIdx];
                  const rawVal = ov ?? val;
                  const text = fmt(rawVal);
                  const cls = getCellStyleClass(text, rawVal);
                  return (
                    <tr key={colIdx} className="transpose-row">
                      <td className="row-num">{idx + 1}</td>
                      <td className={"transpose-col-name" + (isPk ? " pk" : "")}>
                        <span>{colName}</span>
                        {isPk && <span className="th-pk-badge" title="主键">🔑</span>}
                      </td>
                      <td
                        className="transpose-col-val"
                        onDoubleClick={() => openCellView(origRi, colIdx)}
                        onContextMenu={(e) => onCellCtx(origRi, colIdx, e)}
                        title="双击查看完整内容 · 右键复制"
                      >
                        {cls ? <span className={cls}>{text}</span> : text}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      );
    }
    return (
      <>
      <table className={"result-table" + (dragging ? " selecting" : "")}>
        <thead>
          <tr>
            {(() => {
              const allVis = viewRows.map((r) => r.origRi);
              const isAllSelected = allVis.length > 0 && allVis.every((ri) => selRows.has(ri));
              return (
                <th
                  className={"row-num row-num-header" + (isAllSelected ? " all-selected" : "")}
                  onClick={() => onSelectAllClick(viewRows)}
                  onContextMenu={(e) => onSelectAllCtx(viewRows, e)}
                  title={
                    isAllSelected
                      ? "已全选表格 · 点击取消全选 · 右键复制所有行"
                      : "点击全选整个表格 · 右键复制所有行"
                  }
                >
                  {isAllSelected ? "✓" : "#"}
                </th>
              );
            })()}
            {cols.map((c, i) => {
              const isSorted = gridSort?.col === i;
              const sortDir = isSorted ? gridSort.dir : null;
              const sortTitle = !isSorted
                ? "点击按此列升序排序"
                : sortDir === "asc"
                ? "当前升序 · 点击切换为降序 (右键直接取消)"
                : "当前降序 · 点击取消排序";

              return (
                <th
                  key={i}
                  className={
                    (pkSet.has(c) ? "pk " : "") +
                    (selCols.has(i) ? "col-selected " : "") +
                    (isSorted ? "col-sorted " : "") +
                    (colFilters[i] ? "col-filtered " : "")
                  }
                  onClick={(e) => onColClick(i, e)}
                  onContextMenu={(e) => onColCtx(i, e)}
                  title="点击选中列 · Ctrl+点击多选 · Shift+点击范围选 · 右键列操作"
                >
                  <div className="th-cell">
                    <span className="th-text" title={c}>{c}</span>
                    {pkSet.has(c) ? <span className="th-pk-badge" title="主键">🔑</span> : null}
                    <button
                      type="button"
                      className={`th-sort-btn ${isSorted ? "active " + sortDir : ""}`}
                      onClick={(e) => toggleColSort(i, e)}
                      onContextMenu={(e) => {
                        if (isSorted) cancelColSort(e);
                      }}
                      title={sortTitle}
                      aria-label={sortTitle}
                    >
                      {sortDir === "asc" ? (
                        <svg viewBox="0 0 16 16" width="11" height="11" fill="currentColor">
                          <path d="M4 10.5L8 5.5l4 5H4z" />
                        </svg>
                      ) : sortDir === "desc" ? (
                        <svg viewBox="0 0 16 16" width="11" height="11" fill="currentColor">
                          <path d="M4 5.5L8 10.5l4-5H4z" />
                        </svg>
                      ) : (
                        <svg viewBox="0 0 16 16" width="11" height="11" fill="currentColor">
                          <path d="M4.5 6.5L8 3l3.5 3.5h-7zM11.5 9.5L8 13l-3.5-3.5h7z" />
                        </svg>
                      )}
                    </button>
                    {colFilters[i] ? <span className="filter-dot" title="已筛选">⚲</span> : null}
                  </div>
                </th>
              );
            })}
          </tr>
          {active?.kind === "table" && filterRowVisible && (
            <InlineFilterRow
              columns={cols}
              editable={editable}
              colFilters={inlineColFilters}
              onColChange={handleInlineColChange}
              onColClear={handleInlineColClear}
              onApply={() => {
                if (browseCtx) {
                  const sql = buildWhereSql(filterConditions);
                  void handleFilterApply(sql);
                }
              }}
            />
          )}
        </thead>
        <tbody>
          {viewRows.map(({ origRi: ri, row }, vi) => {
            const isDeleted = deletes.has(ri);
            return (
              <tr
                key={ri}
                className={
                  (isDeleted ? "row-deleted " : "") +
                  (selRows.has(ri) ? "row-selected" : "")
                }
              >
                <td
                  className="row-num"
                  onMouseDown={(e) => onRowMouseDown(ri, e)}
                  onMouseEnter={() => onRowMouseEnter(ri)}
                  onClick={(e) => onRowClick(ri, e)}
                  onContextMenu={(e) => onRowCtx(ri, e)}
                  title="当前显示顺序行号 · 点击选中整行 · 右键复制行"
                >
                  {vi + 1}
                </td>
                {row.map((v, ci) => {
                  const ov = edits[ri]?.[ci];
                  const isEditing =
                    editing?.ri === ri && editing?.ci === ci && !isDeleted;
                  const isCellSel =
                    selCell?.ri === ri && selCell?.ci === ci;
                  return (
                    <td
                      key={ci}
                      className={
                        (ov !== undefined ? "dirty " : "") +
                        (editable && !isDeleted ? "editable " : "") +
                        (selCols.has(ci) ? "col-selected " : "") +
                        (isCellSel ? "cell-selected " : "")
                      }
                      title={
                        editable && !isDeleted
                          ? "单击选中单元格 · 双击编辑 · Alt+单击快速过滤 · 右键复制 · 双击查看完整内容"
                          : "单击选中单元格 · Alt+单击快速过滤 · 右键复制 · 双击查看完整内容"
                      }
                      onMouseEnter={(e) => {
                        const t = e.currentTarget as HTMLTableCellElement;
                        if (t.scrollWidth > t.clientWidth + 1) {
                          cancelCellTipHide();
                          const r = t.getBoundingClientRect();
                          // Anchor just below the cell so the tip is visible
                          // without the cursor having to leave the cell.
                          setCellTip({
                            text: String(ov ?? v ?? ""),
                            x: r.left,
                            y: r.bottom + 6,
                            maxW: r.width,
                          });
                        }
                      }}
                      onMouseLeave={() => scheduleCellTipHide()}
                      onClick={(e) => {
                        if (e.altKey) {
                          e.preventDefault();
                          e.stopPropagation();
                          const cname = cols[ci];
                          if (cname) {
                            handleQuickFilterFromCell(cname, "=", String(ov ?? v ?? ""));
                            showToast(`已按此值快速过滤: ${cname} = '${String(ov ?? v ?? "")}'`);
                          }
                          return;
                        }
                        onCellClick(ri, ci);
                      }}
                      onContextMenu={(e) => onCellCtx(ri, ci, e)}
                      onDoubleClick={() => {
                        if (editable && !isDeleted) {
                          setCtxMenu(null);
                          setEditing({ ri, ci });
                          setDraft(v);
                        } else {
                          openCellView(ri, ci);
                        }
                      }}
                    >
                      {isEditing ? (
                        <input
                          className="cell-edit"
                          autoFocus
                          value={draft}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => setDraft(e.target.value)}
                          onBlur={commitCell}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") commitCell();
                            else if (e.key === "Escape") setEditing(null);
                          }}
                        />
                      ) : (() => {
                        const raw = ov ?? v;
                        const text = fmt(raw);
                        const cls = getCellStyleClass(text, raw);
                        return cls ? <span className={cls}>{text}</span> : text;
                      })()}
                    </td>
                  );
                })}
              </tr>
            );
          })}
          {inserts.map((ins, ii) => (
            <tr key={"ins-" + ii} className="row-insert">
              <td
                className="row-num"
                title="点击移除该新增行"
                onClick={() => removeInsertRow(ii)}
                style={{ cursor: "pointer", color: "var(--danger-500)" }}
              >
                ×
              </td>
              {cols.map((_, ci) => (
                <td key={ci} className="insert-cell">
                  <input
                    className="cell-edit"
                    placeholder="—"
                    value={ins[ci] ?? ""}
                    onChange={(e) => setInsertCell(ii, ci, e.target.value)}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="grid-status">
        显示 {viewRows.length} / 共 {rows.length} 行
        {Object.keys(colFilters).length > 0 && " · 已按列筛选"}
        {gridSort && (
          <span className="grid-status-sort">
            {" "}· 已按「{cols[gridSort.col]}」{gridSort.dir === "asc" ? "升序" : "降序"}
            <button
              type="button"
              className="clear-sort-btn"
              onClick={() => setGridSort(null)}
              title="取消排序并恢复原顺序"
            >
              取消排序
            </button>
          </span>
        )}
      </div>
      </>
    );
  };

  /// Re-fetch structure + volume stats for the table currently shown, without
  /// leaving the 数据体量 tab (INFORMATION_SCHEMA is a snapshot — especially
  /// UPDATE_TIME and the row estimate drift).
  const refreshStructureStats = async () => {
    if (!structureView || structRefreshing) return;
    const { connId, db, table } = structureView;
    setStructRefreshing(true);
    try {
      const data = await api.describeTable(connId, db, table);
      setStructureView((prev) =>
        prev && prev.connId === connId && prev.db === db && prev.table === table
          ? { ...prev, data }
          : prev
      );
    } catch (e) {
      showToast("刷新失败: " + String(e));
    } finally {
      setStructRefreshing(false);
    }
  };

  /// Exact COUNT(*) for the shown table — explicit click only, because it is a
  /// full scan on big InnoDB tables (the estimate above is instant).
  const loadExactRowCount = async () => {
    if (!structureView) return;
    const { connId, db, table } = structureView;
    const key = `${connId}|${db}|${table}`;
    setExactRowCount({ key, loading: true, value: null, error: null });
    try {
      const n = await api.tableRowCount(connId, db, table, queryTimeoutSecs);
      setExactRowCount({ key, loading: false, value: n, error: null });
    } catch (e) {
      setExactRowCount({ key, loading: false, value: null, error: String(e) });
    }
  };

  // Render the table structure view (ADR-020): a columns table (like
  // DESCRIBE), an indexes table (grouped by index name), the volume stats and
  // the DDL in a scrollable <pre>. Shown in place of the data grid when
  // `structureView` is set.
  const renderStructure = () => {
    if (!structureView) return null;
    const { connId, data, db, table } = structureView;

    // Volume stats come from INFORMATION_SCHEMA.TABLES in the same
    // describe_table round trip; `exact` is the on-demand COUNT(*) and is
    // ignored when it belongs to a different table.
    const stats: TableStats | null = data.stats ?? null;
    const dataBytes = stats?.data_length ?? null;
    const indexBytes = stats?.index_length ?? null;
    const totalBytes = (dataBytes ?? 0) + (indexBytes ?? 0);
    const hasSize = dataBytes != null || indexBytes != null;
    const dataPct = totalBytes > 0 ? Math.round(((dataBytes ?? 0) / totalBytes) * 100) : 0;
    const indexPct = totalBytes > 0 ? 100 - dataPct : 0;
    const statsKey = `${connId}|${db}|${table}`;
    const exact = exactRowCount && exactRowCount.key === statsKey ? exactRowCount : null;

    // Group index entries by index name
    const idxMap = new Map<string, { columns: string[]; unique: boolean }>();
    for (const idx of data.indexes) {
      const e = idxMap.get(idx.name) ?? { columns: [], unique: idx.unique };
      e.columns.push(idx.column);
      idxMap.set(idx.name, e);
    }

    const indexesList = [...idxMap.entries()].map(([name, e]) => {
      const isPk = name === "PRIMARY";
      const isUnique = e.unique;
      const typeLabel = isPk ? "PRIMARY KEY" : isUnique ? "UNIQUE KEY" : "INDEX";
      const badgeClass = isPk ? "pk" : isUnique ? "uni" : "idx";
      return {
        name,
        columns: e.columns,
        unique: isUnique,
        isPk,
        typeLabel,
        badgeClass,
      };
    });

    return (
      <div className="structure-view-pro">
        {/* 1. 顶部表信息条 (Header Bar) */}
        <div className="struct-top-bar">
          <div className="struct-title-group">
            <span className="struct-table-icon">📋</span>
            <span className="struct-table-name" title={`${db}.${table}`}>
              <span className="struct-db-dim">{db}.</span>{table}
            </span>
            {data.table_comment && (
              <span className="struct-table-comment" title={data.table_comment}>
                🏷️ {data.table_comment}
              </span>
            )}
          </div>

          <div className="struct-header-actions">
            <button
              type="button"
              className="struct-action-btn"
              onClick={() => {
                void copyText(`${db}.${table}`);
                showToast("已复制表名");
              }}
              title="复制表名"
            >
              📋 复制表名
            </button>
            <button
              type="button"
              className="struct-action-btn"
              onClick={() => {
                void copyText(data.create_sql);
                showToast("已复制建表 DDL");
              }}
              title="复制完整 DDL"
            >
              📝 复制 DDL
            </button>
          </div>
        </div>

        {/* 2. 子标签切换器 (Segmented Pills) */}
        <div className="struct-subtabs-bar">
          <button
            type="button"
            className={"struct-subtab-btn" + (structSubTab === "columns" ? " active" : "")}
            onClick={() => setStructSubTab("columns")}
          >
            <span>📋 字段列表</span>
            <span className="struct-tab-pill">{data.columns.length}</span>
          </button>
          <button
            type="button"
            className={"struct-subtab-btn" + (structSubTab === "indexes" ? " active" : "")}
            onClick={() => setStructSubTab("indexes")}
          >
            <span>⚡ 索引列表</span>
            <span className="struct-tab-pill">{indexesList.length}</span>
          </button>
          <button
            type="button"
            className={"struct-subtab-btn" + (structSubTab === "volume" ? " active" : "")}
            onClick={() => setStructSubTab("volume")}
          >
            <span>📊 数据体量</span>
          </button>
          <button
            type="button"
            className={"struct-subtab-btn" + (structSubTab === "ddl" ? " active" : "")}
            onClick={() => setStructSubTab("ddl")}
          >
            <span>📝 建表 DDL</span>
          </button>
        </div>

        {/* 3. 子标签内容区 */}
        <div className="struct-body-scroll">
          {/* TAB 1: 字段列表 */}
          {structSubTab === "columns" && (
            <div className="struct-table-container">
              <table className="struct-data-table">
                <thead>
                  <tr>
                    <th style={{ width: 42, textAlign: "center" }}>#</th>
                    <th style={{ minWidth: 150 }}>字段名 (Field)</th>
                    <th style={{ minWidth: 130 }}>类型 (Type)</th>
                    <th style={{ minWidth: 220 }}>说明 / 业务注释 (Comment)</th>
                    <th style={{ width: 100 }}>键 (Key)</th>
                    <th style={{ width: 90 }}>允许空 (Null)</th>
                    <th style={{ minWidth: 120 }}>默认值 (Default)</th>
                    <th style={{ minWidth: 140 }}>额外属性 (Extra)</th>
                  </tr>
                </thead>
                <tbody>
                  {data.columns.map((c, i) => {
                    const isPk = c.key === "PRI";
                    const isUni = c.key === "UNI";
                    const isMul = c.key === "MUL";
                    const isAutoInc = c.extra.toLowerCase().includes("auto_increment");

                    return (
                      <tr key={i} className={isPk ? "row-pk" : ""}>
                        <td className="cell-num">{i + 1}</td>
                        <td className="cell-field">
                          <span className="field-name-wrap">
                            {isPk && <span className="pk-key-icon" title="主键">🔑</span>}
                            <span className={"field-name" + (isPk ? " is-pk" : "")}>{c.name}</span>
                          </span>
                        </td>
                        <td className="cell-type">
                          <span className="type-badge">{c.column_type}</span>
                        </td>
                        <td className="cell-comment">
                          {c.comment ? (
                            <span className="comment-text">{c.comment}</span>
                          ) : (
                            <span className="dim-dash">—</span>
                          )}
                        </td>
                        <td className="cell-key">
                          {isPk ? (
                            <span className="key-badge pk">PRI</span>
                          ) : isUni ? (
                            <span className="key-badge uni">UNI</span>
                          ) : isMul ? (
                            <span className="key-badge mul">MUL</span>
                          ) : (
                            <span className="dim-dash">—</span>
                          )}
                        </td>
                        <td className="cell-null">
                          {c.nullable ? (
                            <span className="null-tag yes">NULL</span>
                          ) : (
                            <span className="null-tag no">NOT NULL</span>
                          )}
                        </td>
                        <td className="cell-default">
                          {c.default != null ? (
                            <span className="default-val">{c.default}</span>
                          ) : (
                            <span className="dim-dash">—</span>
                          )}
                        </td>
                        <td className="cell-extra">
                          {isAutoInc ? (
                            <span className="extra-badge auto-inc">auto_increment</span>
                          ) : c.extra ? (
                            <span className="extra-text">{c.extra}</span>
                          ) : (
                            <span className="dim-dash">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* TAB 2: 索引列表 */}
          {structSubTab === "indexes" && (
            <div className="struct-indexes-wrapper">
              {indexesList.length === 0 ? (
                <div className="struct-empty-box">暂无索引信息</div>
              ) : (
                <table className="struct-data-table compact-index-table">
                  <thead>
                    <tr>
                      <th style={{ width: 42, textAlign: "center" }}>#</th>
                      <th style={{ minWidth: 180 }}>索引名 (Name)</th>
                      <th style={{ width: 140 }}>索引类型 (Type)</th>
                      <th style={{ minWidth: 260 }}>包含列 (Columns)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {indexesList.map((idx, i) => (
                      <tr key={idx.name}>
                        <td className="cell-num">{i + 1}</td>
                        <td className="cell-idx-name">
                          {idx.isPk && <span style={{ marginRight: 5 }}>🔑</span>}
                          <span className={"idx-name-text" + (idx.isPk ? " is-pk" : "")}>{idx.name}</span>
                        </td>
                        <td>
                          <span className={`idx-type-badge ${idx.badgeClass}`}>
                            {idx.typeLabel}
                          </span>
                        </td>
                        <td className="cell-idx-cols">
                          <div className="idx-col-chips">
                            {idx.columns.map((colName) => (
                              <span key={colName} className="idx-col-chip">
                                {colName}
                              </span>
                            ))}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {/* TAB 3: 数据体量 */}
          {structSubTab === "volume" && (
            <div className="struct-volume-wrapper">
              <div className="volume-toolbar">
                <span className="volume-source">数据来源：INFORMATION_SCHEMA.TABLES</span>
                <button
                  type="button"
                  className="struct-action-btn"
                  onClick={() => void refreshStructureStats()}
                  disabled={structRefreshing}
                  title="重新读取表的大小、行数与更新时间"
                >
                  {structRefreshing ? "刷新中…" : "↻ 刷新统计"}
                </button>
              </div>
              {stats ? (
                <>
                  {/* 总容量 + 数据/索引占比 */}
                  <div className="volume-overview">
                    <div className="volume-hero">
                      <div className="volume-hero-label">表总大小</div>
                      <div className="volume-hero-value">{hasSize ? fmtBytes(totalBytes) : "—"}</div>
                      <div
                        className="volume-ratio"
                        role="img"
                        aria-label={`数据占 ${dataPct}%，索引占 ${indexPct}%`}
                      >
                        <span className="volume-ratio-seg data" style={{ width: `${dataPct}%` }} />
                        <span className="volume-ratio-seg index" style={{ width: `${indexPct}%` }} />
                      </div>
                      <div className="volume-legend">
                        <span className="volume-legend-item">
                          <i className="volume-legend-dot data" aria-hidden="true" />
                          数据 <b>{dataPct}%</b>
                        </span>
                        <span className="volume-legend-item">
                          <i className="volume-legend-dot index" aria-hidden="true" />
                          索引 <b>{indexPct}%</b>
                        </span>
                      </div>
                    </div>

                    <div className="volume-metrics">
                      <div className="volume-metric">
                        <span className="volume-metric-icon" aria-hidden="true">
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                            <path d="M4 6h16M4 12h16M4 18h10" />
                          </svg>
                        </span>
                        <div className="volume-metric-body">
                          <div className="volume-metric-label">数据行数（估算）</div>
                          <div className="volume-metric-value">
                            {stats.table_rows != null ? fmtNum(stats.table_rows) : "—"}
                          </div>
                        </div>
                      </div>
                      <div className="volume-metric">
                        <span className="volume-metric-icon" aria-hidden="true">
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <ellipse cx="12" cy="5" rx="8" ry="3" />
                            <path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5" />
                            <path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3" />
                          </svg>
                        </span>
                        <div className="volume-metric-body">
                          <div className="volume-metric-label">数据大小</div>
                          <div className="volume-metric-value">{fmtBytes(stats.data_length)}</div>
                        </div>
                      </div>
                      <div className="volume-metric">
                        <span className="volume-metric-icon index" aria-hidden="true">
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M12 3 3 8l9 5 9-5-9-5Z" />
                            <path d="m3 13 9 5 9-5" />
                          </svg>
                        </span>
                        <div className="volume-metric-body">
                          <div className="volume-metric-label">索引大小</div>
                          <div className="volume-metric-value">{fmtBytes(stats.index_length)}</div>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* 精确行数：按需 COUNT(*)，不参与自动统计 */}
                  <div className="volume-precise">
                    <div className="volume-precise-main">
                      <div className="volume-precise-head">
                        <span className="volume-precise-label">精确行数</span>
                        <span className="volume-precise-value">
                          {exact?.loading ? (
                            <span className="volume-precise-muted">统计中…</span>
                          ) : exact?.value != null ? (
                            fmtNum(exact.value)
                          ) : exact?.error ? (
                            <span className="volume-precise-error" title={exact.error}>统计失败</span>
                          ) : (
                            <span className="volume-precise-muted">未统计</span>
                          )}
                        </span>
                      </div>
                      <div className="volume-precise-hint">执行 SELECT COUNT(*) · 大表可能较慢</div>
                    </div>
                    <button
                      type="button"
                      className="struct-action-btn volume-precise-btn"
                      onClick={() => void loadExactRowCount()}
                      disabled={!!exact?.loading}
                      title="执行 SELECT COUNT(*)，大表可能耗时较长"
                    >
                      {exact?.loading ? "统计中…" : exact?.value != null ? "重新统计" : "精确统计"}
                    </button>
                  </div>

                  {/* 表属性明细 */}
                  <div className="volume-facts">
                    {[
                      { label: "表类型", value: stats.table_type || "—" },
                      { label: "存储引擎", value: stats.engine || "—" },
                      { label: "行格式", value: stats.row_format || "—" },
                      { label: "排序规则", value: stats.collation || "—" },
                      {
                        label: "自增当前值",
                        value: stats.auto_increment != null ? fmtNum(stats.auto_increment) : "—",
                      },
                      { label: "碎片空间", value: fmtBytes(stats.data_free) },
                      { label: "创建时间", value: stats.create_time || "—" },
                      { label: "最后更新", value: stats.update_time || "—" },
                    ].map((f) => (
                      <div key={f.label} className="volume-fact">
                        <div className="volume-fact-label">{f.label}</div>
                        <div className="volume-fact-value" title={f.value}>{f.value}</div>
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <div className="struct-empty-box">
                  当前账号无法读取 INFORMATION_SCHEMA.TABLES，暂无体量数据
                </div>
              )}
            </div>
          )}

          {/* TAB 4: DDL 语句 */}
          {structSubTab === "ddl" && (
            <div className="struct-ddl-wrapper">
              <div className="struct-ddl-toolbar">
                <span className="ddl-lang-badge">SQL (MySQL DDL)</span>
                <button
                  type="button"
                  className="struct-action-btn"
                  onClick={() => {
                    void copyText(data.create_sql);
                    showToast("已复制全部 DDL");
                  }}
                >
                  📋 复制全部 DDL
                </button>
              </div>
              <pre className="struct-ddl-code">{data.create_sql}</pre>
            </div>
          )}
        </div>
      </div>
    );
  };

  // Render the ER / table-relationship view (ADR-021)
  const renderRelationships = () => {
    if (!relationshipView) return null;
    const { db, fks } = relationshipView;
    const currentTable =
      relationshipView.table ||
      browseCtx?.table ||
      extractTableFromSql(active?.sql || editorRef.current?.getDoc() || "") ||
      null;

    if (fks.length === 0) {
      return (
        <div className="structure-view">
          <div className="relation-notice-box info">
            <span className="notice-icon">ℹ️</span>
            <div>
              <div className="notice-title">数据库「{db}」中未定义物理外键约束 (FOREIGN KEY)</div>
              <div className="notice-desc">
                现代生产业务库大多在业务代码逻辑层实现关联以保障性能，未在 MySQL 建立外键约束。
              </div>
            </div>
          </div>
        </div>
      );
    }

    // 与当前表相关的外键列表（作为子表或父表）
    const currentTableFks = currentTable
      ? fks.filter(
          (fk) =>
            fk.table_name.toLowerCase() === currentTable.toLowerCase() ||
            fk.referenced_table.toLowerCase() === currentTable.toLowerCase()
        )
      : [];

    // 根据模式决定展示哪些外键
    let displayedFks =
      relFilterMode === "current" && currentTable ? currentTableFks : fks;

    if (relSearch.trim()) {
      const q = relSearch.trim().toLowerCase();
      displayedFks = displayedFks.filter(
        (fk) =>
          fk.table_name.toLowerCase().includes(q) ||
          fk.referenced_table.toLowerCase().includes(q) ||
          fk.column_name.toLowerCase().includes(q) ||
          fk.referenced_column.toLowerCase().includes(q) ||
          fk.constraint_name.toLowerCase().includes(q)
      );
    }

    const diagramCode =
      displayedFks.length > 0
        ? "erDiagram\n" +
          displayedFks
            .map(
              (fk) =>
                `    ${fk.table_name} }o--|| ${fk.referenced_table} : "${fk.column_name} = ${fk.referenced_column}"`
            )
            .join("\n")
        : "";

    return (
      <div className="structure-view relation-container">
        {/* 顶部控制栏：当前表/全库切换 + 搜索框 + 列表/关系图切换 */}
        <div className="relation-toolbar">
          <div className="relation-toolbar-left">
            {currentTable && (
              <div className="relation-tabs-toggle">
                <button
                  type="button"
                  className={`relation-toggle-btn ${relFilterMode === "current" ? "active" : ""}`}
                  onClick={() => setRelFilterMode("current")}
                  title={`只看与当前表 ${currentTable} 有关的外键关联`}
                >
                  当前表：{currentTable} ({currentTableFks.length})
                </button>
                <button
                  type="button"
                  className={`relation-toggle-btn ${relFilterMode === "all" ? "active" : ""}`}
                  onClick={() => setRelFilterMode("all")}
                  title="查看当前数据库全部外键关系"
                >
                  全部外键 ({fks.length})
                </button>
              </div>
            )}
            <div className="relation-search-box">
              <input
                type="text"
                placeholder="搜索关联表或外键列…"
                value={relSearch}
                onChange={(e) => setRelSearch(e.target.value)}
              />
              {relSearch && (
                <button
                  type="button"
                  className="relation-search-clear"
                  onClick={() => setRelSearch("")}
                  title="清空搜索"
                >
                  ✕
                </button>
              )}
            </div>
          </div>
          <div className="relation-toolbar-right">
            <div className="relation-view-toggle">
              <button
                type="button"
                className={`relation-toggle-btn ${relViewMode === "table" ? "active" : ""}`}
                onClick={() => setRelViewMode("table")}
                title="表格列表视图"
              >
                📋 列表
              </button>
              <button
                type="button"
                className={`relation-toggle-btn ${relViewMode === "diagram" ? "active" : ""}`}
                onClick={() => setRelViewMode("diagram")}
                title="Mermaid 矢量关系图"
              >
                📊 关系图
              </button>
            </div>
          </div>
        </div>

        {/* 若当前表无物理外键，显示醒目友好的提示横幅 */}
        {currentTable && currentTableFks.length === 0 && (
          <div className="relation-notice-box">
            <span className="notice-icon">💡</span>
            <div className="notice-content">
              <div className="notice-title">
                表「<span className="notice-hl">{currentTable}</span>」在 MySQL 中未定义物理外键约束 (FOREIGN KEY)
              </div>
              <div className="notice-desc">
                互联网生产库通常在应用代码层维系关联逻辑以保障性能。下方已为您展示当前库中存在的其他物理外键（共 {fks.length} 条），您可通过上方搜索框检索指定表。
              </div>
            </div>
          </div>
        )}

        {/* 内容展示区 */}
        {relViewMode === "diagram" ? (
          <div className="relation-diagram-box">
            {diagramCode ? (
              <MermaidDiagram code={diagramCode} />
            ) : (
              <div className="empty">没有可绘制的关系图</div>
            )}
          </div>
        ) : (
          <div className="relation-table-box">
            <table className="result-table struct-table">
              <thead>
                <tr>
                  <th>Constraint</th>
                  <th>子表 (从表)</th>
                  <th>外键列</th>
                  <th style={{ textAlign: "center", width: 40 }}>关系</th>
                  <th>父表 (主表)</th>
                  <th>关联主键列</th>
                </tr>
              </thead>
              <tbody>
                {displayedFks.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      style={{
                        textAlign: "center",
                        padding: "24px 0",
                        color: "var(--text-tertiary)",
                      }}
                    >
                      {currentTable && relFilterMode === "current"
                        ? `表「${currentTable}」暂无物理外键关联，可切换为「全部外键」查看`
                        : "未匹配到外键关系"}
                    </td>
                  </tr>
                ) : (
                  displayedFks.map((fk, i) => {
                    const isChildMatch =
                      currentTable &&
                      fk.table_name.toLowerCase() === currentTable.toLowerCase();
                    const isParentMatch =
                      currentTable &&
                      fk.referenced_table.toLowerCase() === currentTable.toLowerCase();
                    return (
                      <tr
                        key={i}
                        className={isChildMatch || isParentMatch ? "row-matched" : ""}
                      >
                        <td className="col-name">{fk.constraint_name}</td>
                        <td>
                          <span className={isChildMatch ? "table-badge-match" : ""}>
                            {fk.table_name}
                          </span>
                        </td>
                        <td>
                          <code>{fk.column_name}</code>
                        </td>
                        <td style={{ textAlign: "center", color: "var(--brand)" }}>→</td>
                        <td>
                          <span className={isParentMatch ? "table-badge-match" : ""}>
                            {fk.referenced_table}
                          </span>
                        </td>
                        <td>
                          <code>{fk.referenced_column}</code>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  };

  // Render the EXPLAIN execution-plan tree (#6): a nested tree of table accesses
  // coloured by scan type, plus a flame-style horizontal bar per node by cost.
  const renderExplain = (v: ExplainVisual) => {
    // Colour a node by its access type (ALL / index / range / ref / const ...).
    const scanClass = (t: string) => {
      switch (t) {
        case "ALL":
          return "scan-all";
        case "index":
          return "scan-index";
        case "range":
        case "index_merge":
          return "scan-range";
        case "ref":
        case "ref_or_null":
        case "unique_subquery":
        case "index_subquery":
          return "scan-ref";
        case "eq_ref":
          return "scan-eqref";
        case "const":
        case "system":
          return "scan-const";
        default:
          return "scan-other";
      }
    };
    // Maximum cost across the whole tree, to scale the flame bars.
    const maxCost = (() => {
      let m = 0;
      const walk = (ns: ExplainNode[]) => {
        for (const n of ns) {
          if (n.cost > m) m = n.cost;
          walk(n.children);
        }
      };
      walk(v.nodes);
      return m || 1;
    })();
    const renderNode = (n: ExplainNode, depth: number): JSX.Element => (
      <div key={n.name + depth + (n.key || "")} className="explain-node">
        <div className="explain-row">
          <span className={"explain-scan " + scanClass(n.access_type)}>
            {n.access_type || "—"}
          </span>
          <span className="explain-name">{n.name}</span>
          {n.key && <span className="explain-key">key={n.key}</span>}
          <span className="explain-meta">rows={n.rows}</span>
          <span className="explain-meta">cost={Number(n.cost).toFixed(2)}</span>
          {n.extra && <span className="explain-extra">{n.extra}</span>}
          {/* Flame bar: width proportional to this node's cost. */}
          <span className="explain-flame">
            <span
              className={"explain-flame-bar " + scanClass(n.access_type)}
              style={{ width: `${Math.max(2, (n.cost / maxCost) * 100)}%` }}
            />
          </span>
        </div>
        {n.children.length > 0 && (
          <div className="explain-children">
            {n.children.map((c) => renderNode(c, depth + 1))}
          </div>
        )}
      </div>
    );
    return (
      <div className="explain-view">
        {v.nodes.length === 0 && (
          <div className="empty">解析到的执行计划为空（可能是非 SELECT 语句）</div>
        )}
        {v.nodes.map((n) => renderNode(n, 0))}
        {v.format === "legacy" && v.raw && (
          <pre className="explain-raw">{v.raw}</pre>
        )}
      </div>
    );
  };

  const insertColumn = useCallback((name: string) => {
    editorRef.current?.insert(name);
  }, []);

  const insertText = useCallback((text: string) => {
    editorRef.current?.insert(text);
  }, []);

  // --- Tab management -------------------------------------------------------
  const switchTab = (id: string) => {
    if (id === activeTabId) return;
    // Save current active tab's filter state into synchronous ref
    tabFiltersRef.current[activeTabIdRef.current] = {
      conditions: filterConditions,
      inlineFilters: inlineColFilters,
      filterRowOpen: filterRowVisible,
    };

    activeTabIdRef.current = id;
    setActiveTabId(id);
    clearEditState();

    const t = tabs.find((x) => x.id === id);
    if (t) {
      if (t.kind !== "table") {
        editorRef.current?.replaceValue(t.sql);
      }
      _setRunInfo(t.runInfo || null);
    }

    // Restore target tab's filter state from synchronous ref
    const saved = tabFiltersRef.current[id];
    const nextConds = saved?.conditions || [];
    const nextInline = saved?.inlineFilters || {};
    const nextRowOpen = saved?.filterRowOpen !== false;

    setFilterConditions((prev) => (prev.length === 0 && nextConds.length === 0 ? prev : nextConds));
    setInlineColFilters((prev) => (Object.keys(prev).length === 0 && Object.keys(nextInline).length === 0 ? prev : nextInline));
    setFilterRowVisible((prev) => (prev === nextRowOpen ? prev : nextRowOpen));
  };

  // `newTab` accepts an explicit connection/database so a "new query" spawned
  // from a tree node binds to that exact context (Phase 26). Called with no
  // args it inherits the current tree selection (selId / selDb).
  const newTab = (connId?: string, db?: string | null) => {
    // Save current active tab's filter state first
    tabFiltersRef.current[activeTabIdRef.current] = {
      conditions: filterConditions,
      inlineFilters: inlineColFilters,
      filterRowOpen: filterRowVisible,
    };

    const id = genTabId();
    const n = tabs.length + 1;
    const cid = connId ?? selId;
    const cdb = db !== undefined ? db : selDb;
    setTabs((prev) => [
      ...prev,
      {
        id,
        name: "查询 " + n,
        kind: "query",
        sql: "",
        result: null,
        browseCtx: null,
        connId: cid,
        db: cdb,
        qid: genQid(),
        runInfo: null,
      },
    ]);
    tabFiltersRef.current[id] = {
      conditions: [],
      inlineFilters: {},
      filterRowOpen: true,
    };
    setFilterConditions([]);
    setInlineColFilters({});
    setFilterRowVisible(true);
    _setRunInfo(null);

    activeTabIdRef.current = id;
    setActiveTabId(id);
    clearEditState();
    editorRef.current?.replaceValue("");
    editorRef.current?.view.focus();
  };

  // "New query" spawned from a tree node: select that connection and open a
  // fresh tab bound to the node's connection + database.
  const onNewQuery = (connId: string, db: string | null) => {
    setSelId(connId);
    newTab(connId, db);
  };

  // Open the database-switch popup for the active tab. The popup shows the
  // connection hierarchy (env → group → conn) and fetches a connection's
  // database list only when the connection is expanded — nothing is cached
  // globally.
  const openDbPicker = (onSelect?: (connId: string, db: string | null) => void) => {
    setDbPickerCallback(() => onSelect ?? null);
    setDbPickerOpen(true);
  };
  const changeTabContext = (connId: string, db: string | null) => {
    setActiveTab((t) => ({ ...t, connId, db }));
    setDbPickerOpen(false);
  };
  // Chat's own conn / db context, independent of the active SQL tab.
  // The composer + menu's "选择数据库" updates this state without
  // touching the SQL tab's context at all (the original behaviour
  // routed the picker's onSelect through changeTabContext, which made
  // the SQL tab's title bar / status bar jump on every pick).
  // Initialized lazily from `selId` on first render so the chat starts
  // pointed at the same connection the user has in the tree.
  const [chatConnId, setChatConnId] = useState<string | null>(null);
  const [chatDb, setChatDb] = useState<string | null>(null);
  /// Files attached to the next chat turn (.md / .txt / .json / .csv / .log
  /// — anything readTextFile can swallow). Read once on attach, kept in
  /// memory for the lifetime of the session, cleared the moment we send the
  /// turn (same lifecycle as `pendingRefs` and `pendingConvRefs`).
  const [chatAttachments, setChatAttachments] = useState<
    { id: string; name: string; content: string; size: number }[]
  >([]);
  const onChatConnChange = (connId: string, db: string | null) => {
    setChatConnId(connId);
    setChatDb(db);
    setDbPickerOpen(false);
  };

  // 数据库下拉树形导航与 Tab 右键菜单状态
  const [dbNavOpen, setDbNavOpen] = useState(false);
  const [dbNavFilterText, setDbNavFilterText] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [tabContextMenu, setTabContextMenu] = useState<{ x: number; y: number; tabId: string } | null>(null);
  const dbNavRef = useRef<HTMLDivElement>(null);

  // 点击外部自动关闭下拉弹窗，ESC 键也可关闭
  useEffect(() => {
    if (!dbNavOpen) {
      setDbNavFilterText("");
      return;
    }
    const onMouseDown = (e: MouseEvent) => {
      if (dbNavRef.current && !dbNavRef.current.contains(e.target as Node)) {
        setDbNavOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDbNavOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [dbNavOpen]);

  const toggleGroupCollapse = (key: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const tabListRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  // 检测 Tab 列表左右滑动可用状态
  const checkTabScrollState = useCallback(() => {
    const el = tabListRef.current;
    if (!el) return;
    const { scrollLeft, scrollWidth, clientWidth } = el;
    setCanScrollLeft(scrollLeft > 2);
    setCanScrollRight(scrollLeft + clientWidth < scrollWidth - 2);
  }, []);

  // 活跃 Tab 变更时自动平滑滚入视野并刷新滑动箭头
  useEffect(() => {
    if (!tabListRef.current) return;
    const activeEl = tabListRef.current.querySelector<HTMLElement>(".tab.active");
    if (activeEl) {
      activeEl.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    }
    const timer = setTimeout(checkTabScrollState, 250);
    return () => clearTimeout(timer);
  }, [activeTabId, checkTabScrollState]);

  // 监听 Tab 数量变化与窗口缩放
  useEffect(() => {
    checkTabScrollState();
    window.addEventListener("resize", checkTabScrollState);
    return () => window.removeEventListener("resize", checkTabScrollState);
  }, [tabs.length, checkTabScrollState]);

  // 鼠标滚轮在 Tab 栏滚动时，直接转化为横向平滑滚动
  const handleTabListWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY !== 0) {
      e.currentTarget.scrollLeft += e.deltaY;
    }
  };

  // 点击左右滑动箭头按钮左右平移
  const scrollTabList = (dir: "left" | "right") => {
    const el = tabListRef.current;
    if (!el) return;
    const step = 260;
    el.scrollBy({ left: dir === "left" ? -step : step, behavior: "smooth" });
  };

  // 通用 Tab 批量关闭函数（支持单关、多关、关左侧、关右侧、关其他、关所有、按库关）
  const closeTabsByIds = useCallback(
    (idsToClose: string[]) => {
      const closeSet = new Set(idsToClose);
      if (closeSet.size === 0) return;

      for (const id of idsToClose) {
        delete tabFiltersRef.current[id];
      }

      const remaining = tabs.filter((t) => !closeSet.has(t.id));

      if (remaining.length === 0) {
        const newId = genTabId();
        const freshTab: QueryTab = {
          id: newId,
          name: "查询 1",
          kind: "query",
          sql: "",
          result: null,
          browseCtx: null,
          connId: selId,
          db: selDb,
          qid: genQid(),
          runInfo: null,
        };
        tabFiltersRef.current[newId] = {
          conditions: [],
          inlineFilters: {},
          filterRowOpen: true,
        };
        setTabs([freshTab]);
        activeTabIdRef.current = newId;
        setActiveTabId(newId);
        clearEditState();
        editorRef.current?.replaceValue("");
        _setRunInfo(null);
        setFilterConditions([]);
        setInlineColFilters({});
        setFilterRowVisible(true);
        return;
      }

      setTabs(remaining);

      if (closeSet.has(activeTabId)) {
        const oldIdx = tabs.findIndex((t) => t.id === activeTabId);
        let nextTab = remaining[0];
        if (oldIdx > 0) {
          for (let i = oldIdx - 1; i >= 0; i--) {
            if (!closeSet.has(tabs[i].id)) {
              nextTab = tabs[i];
              break;
            }
          }
        }
        activeTabIdRef.current = nextTab.id;
        setActiveTabId(nextTab.id);
        clearEditState();
        if (nextTab.kind !== "table") {
          editorRef.current?.replaceValue(nextTab.sql);
        }
        _setRunInfo(nextTab.runInfo || null);
        const saved = tabFiltersRef.current[nextTab.id];
        if (saved) {
          setFilterConditions(saved.conditions || []);
          setInlineColFilters(saved.inlineFilters || {});
          setFilterRowVisible(saved.filterRowOpen !== false);
        } else {
          setFilterConditions([]);
          setInlineColFilters({});
          setFilterRowVisible(true);
        }
      }
    },
    [tabs, activeTabId, selId, selDb, clearEditState]
  );

  const closeTab = useCallback(
    (id: string) => {
      closeTabsByIds([id]);
    },
    [closeTabsByIds]
  );

  // 按照数据库进行分组聚合 (按连接 + 数据库组织)
  const dbGroups = useMemo(() => {
    const map = new Map<
      string,
      {
        key: string;
        label: string;
        connName: string;
        dbName: string;
        tabs: QueryTab[];
      }
    >();

    for (const t of tabs) {
      const conn = findConn(t.connId);
      const connName = conn?.name || (t.connId ? "未知连接" : "未连接");
      const dbName = t.db ? t.db : "默认库";
      const key = `${t.connId || "none"}::${t.db || "default"}`;

      let g = map.get(key);
      if (!g) {
        g = {
          key,
          label: conn ? `${conn.name} · ${dbName}` : dbName,
          connName,
          dbName,
          tabs: [],
        };
        map.set(key, g);
      }
      g.tabs.push(t);
    }

    return Array.from(map.values());
  }, [tabs, findConn]);

  // 搜索关键词过滤数据库分组与查询页签
  const filteredDbGroups = useMemo(() => {
    if (!dbNavFilterText.trim()) return dbGroups;
    const q = dbNavFilterText.trim().toLowerCase();
    return dbGroups
      .map((g) => {
        const groupMatches =
          g.label.toLowerCase().includes(q) ||
          g.connName.toLowerCase().includes(q) ||
          g.dbName.toLowerCase().includes(q);
        const matchingTabs = g.tabs.filter(
          (t) => groupMatches || t.name.toLowerCase().includes(q)
        );
        if (matchingTabs.length === 0) return null;
        return {
          ...g,
          tabs: matchingTabs,
        };
      })
      .filter((g): g is NonNullable<typeof g> => g !== null);
  }, [dbGroups, dbNavFilterText]);

  // 展开树形导航时：默认只展开当前打开的 Tab 所在的数据库分组，其余全部收缩折叠
  useEffect(() => {
    if (dbNavOpen) {
      const activeGroupKey = dbGroups.find((g) =>
        g.tabs.some((t) => t.id === activeTabId)
      )?.key;
      const nextCollapsed: Record<string, boolean> = {};
      for (const g of dbGroups) {
        nextCollapsed[g.key] = g.key !== activeGroupKey;
      }
      setCollapsedGroups(nextCollapsed);
    }
  }, [dbNavOpen]);

  // 统一关闭某个数据库分组下的所有 Tab
  const closeDbGroupTabs = (key: string) => {
    const group = dbGroups.find((g) => g.key === key);
    if (!group) return;
    closeTabsByIds(group.tabs.map((t) => t.id));
  };

  // Tab 右键菜单项配置
  const tabContextMenuItems: MenuItem[] = useMemo(() => {
    if (!tabContextMenu) return [];
    const targetId = tabContextMenu.tabId;
    const idx = tabs.findIndex((t) => t.id === targetId);
    if (idx === -1) return [];

    return [
      {
        type: "item",
        label: "关闭",
        onClick: () => {
          closeTabsByIds([targetId]);
          setTabContextMenu(null);
        },
      },
      {
        type: "item",
        label: "关闭其他",
        disabled: tabs.length <= 1,
        onClick: () => {
          closeTabsByIds(tabs.filter((t) => t.id !== targetId).map((t) => t.id));
          setTabContextMenu(null);
        },
      },
      { type: "sep" },
      {
        type: "item",
        label: "关闭左侧",
        disabled: idx <= 0,
        onClick: () => {
          closeTabsByIds(tabs.slice(0, idx).map((t) => t.id));
          setTabContextMenu(null);
        },
      },
      {
        type: "item",
        label: "关闭右侧",
        disabled: idx >= tabs.length - 1,
        onClick: () => {
          closeTabsByIds(tabs.slice(idx + 1).map((t) => t.id));
          setTabContextMenu(null);
        },
      },
      { type: "sep" },
      {
        type: "item",
        label: "关闭所有",
        danger: true,
        onClick: () => {
          closeTabsByIds(tabs.map((t) => t.id));
          setTabContextMenu(null);
        },
      },
    ];
  }, [tabContextMenu, tabs, closeTabsByIds]);

  /// 将代码块中的 SQL 一键导入到查询中（相同数据库实例追加在末尾，否则新建查询）。
  /// `binding` 是消息上记录的库上下文（AI 回复时用的连接/库）——优先于当前
  /// Chat 绑定，这样重开应用后从历史消息导入 SQL 仍能直接定位到当初的库。
  const handleImportToEditor = useCallback(
    (sqlText: string, binding?: ChatDbBinding) => {
      if (!sqlText || !sqlText.trim()) {
        showToast("代码块内容为空");
        return;
      }
      const sql = sqlText.trim();
      const targetConnId = binding?.conn_id || chatConnId || active?.connId || selId || "";
      const targetDb = binding
        ? binding.db
        : chatDb !== undefined
        ? chatDb
        : (active?.db ?? selDb ?? null);

      // 寻找相同数据库实例的已有查询标签页
      // 优先级：
      // 1. 当前 active 标签页连接与库均匹配
      // 2. 其他标签页中连接与库完全匹配
      // 3. 当前 active 标签页连接匹配
      // 4. 其他标签页中相同连接匹配
      let targetTab: QueryTab | null = null;
      if (targetConnId) {
        if (active && active.connId === targetConnId && (!targetDb || active.db === targetDb)) {
          targetTab = active;
        } else {
          const exactMatch = tabs.find(
            (t) => t.connId === targetConnId && (targetDb ? t.db === targetDb : true)
          );
          if (exactMatch) {
            targetTab = exactMatch;
          } else if (active && active.connId === targetConnId) {
            targetTab = active;
          } else {
            targetTab = tabs.find((t) => t.connId === targetConnId) || null;
          }
        }
      }

      if (targetTab) {
        // 存在相同数据库实例的查询：在最后追加
        const currentSql =
          targetTab.id === activeTabIdRef.current
            ? (editorRef.current?.getDoc() ?? targetTab.sql)
            : targetTab.sql;
        const trimmed = currentSql.trim();
        const newDoc = trimmed ? `${trimmed}\n\n${sql}\n` : `${sql}\n`;

        setTabs((prev) =>
          prev.map((t) =>
            t.id === targetTab.id
              ? { ...t, sql: newDoc, db: t.db || targetDb }
              : t
          )
        );

        if (targetTab.id !== activeTabIdRef.current) {
          activeTabIdRef.current = targetTab.id;
          setActiveTabId(targetTab.id);
          clearEditState();
        }

        editorRef.current?.replaceValue(newDoc);
        editorRef.current?.view.focus();

        if (editorRef.current?.scrollToBottom) {
          editorRef.current.scrollToBottom();
        } else {
          const ed = editorRef.current?.editor;
          if (ed && typeof ed.getModel === "function") {
            const model = ed.getModel();
            if (model) {
              const lineCount = model.getLineCount();
              ed.revealLine(lineCount);
              ed.setPosition({
                lineNumber: lineCount,
                column: model.getLineMaxColumn(lineCount),
              });
            }
          }
        }

        showToast(`已追加到「${targetTab.name}」末尾`);
      } else {
        // 不存在相同实例的查询：建一个新的，包含数据库连接和 SQL
        const id = genTabId();
        const n = tabs.length + 1;
        const newDoc = `${sql}\n`;
        const newTabObj: QueryTab = {
          id,
          name: "查询 " + n,
          sql: newDoc,
          result: null,
          browseCtx: null,
          connId: targetConnId,
          db: targetDb,
          qid: genQid(),
        };

        setTabs((prev) => [...prev, newTabObj]);
        activeTabIdRef.current = id;
        setActiveTabId(id);
        clearEditState();
        editorRef.current?.replaceValue(newDoc);
        editorRef.current?.view.focus();

        showToast(
          targetConnId
            ? `已新建「${newTabObj.name}」并导入 SQL`
            : `已新建「${newTabObj.name}」并导入 SQL（未指定连接）`
        );
      }
    },
    [chatConnId, chatDb, active, selId, selDb, tabs, showToast, clearEditState]
  );

  /// 将代码块中的 SQL 在新标签页打开（不覆盖或追加到已有编辑器草稿中，保持独立）。
  const handleOpenInNewTab = useCallback(
    (sqlText: string, binding?: ChatDbBinding) => {
      if (!sqlText || !sqlText.trim()) {
        showToast("代码块内容为空");
        return;
      }
      const sql = sqlText.trim();
      const targetConnId = binding?.conn_id || chatConnId || active?.connId || selId || "";
      const targetDb = binding
        ? binding.db
        : chatDb !== undefined
        ? chatDb
        : (active?.db ?? selDb ?? null);

      const id = genTabId();
      const n = tabs.length + 1;
      const newDoc = `${sql}\n`;
      const newTabObj: QueryTab = {
        id,
        name: "查询 " + n,
        sql: newDoc,
        result: null,
        browseCtx: null,
        connId: targetConnId,
        db: targetDb,
        qid: genQid(),
      };

      setTabs((prev) => [...prev, newTabObj]);
      activeTabIdRef.current = id;
      setActiveTabId(id);
      clearEditState();
      setTimeout(() => {
        editorRef.current?.replaceValue(newDoc);
        editorRef.current?.view.focus();
      }, 30);

      showToast(
        targetConnId
          ? `已在新标签页「${newTabObj.name}」打开 SQL`
          : `已在新标签页「${newTabObj.name}」打开 SQL（未绑定连接）`
      );
    },
    [chatConnId, chatDb, active, selId, selDb, tabs, showToast, clearEditState]
  );

  // --- Inline AI Composer (Cmd+K) handlers --------------------------------
  const handleOpenInlineAi = useCallback(() => {
    const ed = editorRef.current;
    if (!ed) return;
    const sel = ed.getSelection();
    const range = ed.getSelectionRange ? ed.getSelectionRange() : { from: 0, to: 0 };
    const cursor = ed.getCursorPosition ? ed.getCursorPosition() : 0;
    const from = range.from !== range.to ? range.from : cursor;
    const to = range.from !== range.to ? range.to : cursor;

    inlineAiSnapshotRef.current = {
      from,
      to,
      currentEnd: to,
      origText: sel,
      streamedText: "",
    };
    setInlineAiSelectedSql(sel);
    setInlineAiGenerated(false);
    setInlineAiGenerating(false);
    setInlineAiOpen(true);
  }, []);

  handleOpenInlineAiRef.current = handleOpenInlineAi;

  const handleInlineAiSubmit = async (promptText: string) => {
    const ed = editorRef.current;
    const snap = inlineAiSnapshotRef.current;
    if (!ed || !snap) return;

    setInlineAiGenerating(true);
    setInlineAiThinking(false);
    snap.streamedText = "";
    let rawBuffer = "";
    let curLen = 0;

    const targetConnId = active?.connId || chatConnId;
    const targetDb = active?.db ?? chatDb ?? null;

    try {
      await api.inlineGenerateSql(
        promptText,
        snap.origText,
        targetConnId,
        targetDb,
        (delta) => {
          rawBuffer += delta;
          const parsed = splitThinkContent(rawBuffer);
          setInlineAiThinking(parsed.isThinking);

          // 纯净 SQL 处理：彻底剥离可能存在的 ```sql 或 ``` 代码围栏
          let cleanSql = parsed.content.trimStart();
          if (cleanSql.startsWith("```")) {
            cleanSql = cleanSql.replace(/^```[a-zA-Z]*\r?\n?/, "");
          }
          if (cleanSql.endsWith("```")) {
            cleanSql = cleanSql.replace(/\r?\n?```$/, "");
          }

          // 只有真正产生 SQL 正文时，才往编辑器中写入（思考过程绝对不写入编辑器）
          if (cleanSql !== snap.streamedText) {
            snap.streamedText = cleanSql;
            ed.replaceRange(snap.from, snap.from + curLen, cleanSql);
            curLen = cleanSql.length;
            snap.currentEnd = snap.from + curLen;
          }
        }
      );
      setInlineAiGenerated(true);
    } catch (e) {
      showToast("生成失败: " + String(e));
    } finally {
      setInlineAiGenerating(false);
      setInlineAiThinking(false);
    }
  };

  const handleInlineAiAccept = () => {
    setInlineAiOpen(false);
    setInlineAiGenerated(false);
    inlineAiSnapshotRef.current = null;
    editorRef.current?.view.focus();
    showToast("✓ 已采纳生成的 SQL");
  };

  const handleInlineAiReject = () => {
    const ed = editorRef.current;
    const snap = inlineAiSnapshotRef.current;
    if (ed && snap) {
      ed.replaceRange(snap.from, snap.currentEnd, snap.origText);
    }
    setInlineAiOpen(false);
    setInlineAiGenerated(false);
    inlineAiSnapshotRef.current = null;
    editorRef.current?.view.focus();
    showToast("已撤销并恢复原始代码");
  };

  // --- SQL Error AI Quick Fix ---------------------------------------------
  const diagnoseSqlError = (failedSql?: string, errMsg?: string) => {
    const sql =
      failedSql ||
      editorRef.current?.getSelection().trim() ||
      editorRef.current?.getStatement().trim() ||
      active?.sql ||
      "";
    const err =
      errMsg ||
      (runInfo?.kind === "err" ? runInfo.text : "") ||
      (active?.result?.kind === "redis" ? active.result.note : "") ||
      "执行失败";

    if (!active?.connId) {
      showToast("请先选择数据库连接");
      return;
    }

    const ref: SqlReference = {
      conn_id: active.connId,
      tab_id: active.id,
      db: active.db ?? null,
      scope: "statement",
      sql: sql.trim(),
    };

    setChatConnId(active.connId);
    setChatDb(active.db ?? null);
    setPendingRefs([ref]);
    setChatOpen(true);
    localStorage.setItem("cq_chat_open", "1");

    const promptMsg = `执行这段 SQL 报错：\n\`\`\`\n${err}\n\`\`\`\n请帮我排查具体原因（比如列名拼写错误、表不存在、字段约束或语法问题），并直接给出修复后的完整 SQL。`;

    setTimeout(() => {
      const input = document.getElementById("chat-input") as HTMLTextAreaElement | null;
      if (input) {
        input.value = promptMsg;
        input.focus();
        input.style.height = "auto";
        input.style.height = Math.min(input.scrollHeight, 180) + "px";
      }
    }, 50);

    showToast("已将报错与 SQL 装配至 AI 诊断");
  };

  // --- Query history / saved snippets --------------------------------------
  const openHistory = async () => {
    try {
      setHistory(await api.listQueries());
      setHistoryOpen(true);
    } catch (e) {
      showToast("读取历史失败: " + String(e));
    }
  };

  const loadQuery = (item: QueryItem) => {
    // Restore the connection + database the query was logged under, so the
    // user lands back in the same context they ran it from. If the connection
    // has been deleted, fall back to loading only the SQL into the current tab.
    const conn = item.conn_id ? findConn(item.conn_id) : undefined;
    if (conn) setSelId(conn.id);
    if (conn && item.db) {
      setTargetFocus({ connId: conn.id, db: item.db });
    }
    setActiveTab((t) => ({
      ...t,
      sql: item.sql,
      connId: conn ? conn.id : t.connId,
      db: conn ? (item.db ?? "") : t.db,
      // Carry a snippet's name onto the tab so the title stays meaningful.
      ...(item.name ? { name: item.name } : {}),
    }));
    editorRef.current?.replaceValue(item.sql);
    editorRef.current?.view.focus();
    setHistoryOpen(false);
  };

  const saveSnippetFromItem = async (item: QueryItem) => {
    const name = await promptAsync("片段名称", item.name ?? "我的查询");
    if (!name || !name.trim()) return;
    try {
      // 已是片段 → 原地重命名；历史条目 → 复制为片段（新插命名行，不改
      // 原行）。原地提升会让该行脱离版本组，组头一走整组的版本展示就散了。
      await api.saveQuery(
        item.name ? item.id : null,
        name.trim(),
        item.sql,
        item.conn_id,
        item.db
      );
      setHistory(await api.listQueries());
    } catch (e) {
      showToast("保存失败: " + String(e));
    }
  };

  const saveCurrentAsSnippet = async () => {
    const sql = editorRef.current?.getDoc() ?? "";
    if (!sql.trim()) return;
    const name = await promptAsync("片段名称", "我的查询");
    if (!name || !name.trim()) return;
    try {
      await api.saveQuery(null, name.trim(), sql, active.connId || selId || null, active.db);
      showToast("已保存为片段");
    } catch (e) {
      showToast("保存失败: " + String(e));
    }
  };

  const deleteQueryItem = async (item: QueryItem) => {
    const hasVersions = (item.versions?.length ?? 0) > 0;
    if (
      !(await confirmAsync(
        hasVersions
          ? `删除该记录及其全部 ${item.versions!.length} 个历史版本？`
          : "删除该记录？"
      ))
    )
      return;
    try {
      await api.deleteQuery(item.id, item.group_id ?? null);
      setHistory(await api.listQueries());
    } catch (e) {
      showToast("删除失败: " + String(e));
    }
  };

  /// Open the write-guardrail audit trail. Loaded on demand rather than kept
  /// in state: it's a rarely-opened forensic view, and the table only grows.
  const openAudit = async () => {
    setAuditOpen(true);
    try {
      setAuditRows(await api.listAuditLogs(200));
    } catch (e) {
      setAuditRows([]);
      showToast("读取审计日志失败: " + String(e));
    }
  };

  // --- Conversations (docs/chat-conversation-design.md) ----------------------

  /// Persisted messages -> transcript. Plan/ref cards carry their structured
  /// data in `meta` on the wire and are reconstructed for display here.
  const storedToChat = (msgs: StoredChatMessage[]): ChatItem[] =>
    msgs.map((m) => {
      if (m.role === "plan") {
        const meta = m.meta as { steps?: string[] } | null;
        return { role: "plan", content: m.content, steps: meta?.steps ?? [] };
      }
      if (m.role === "ref") {
        const meta = m.meta as { refs?: SqlReference[] } | null;
        return { role: "ref", content: m.content, refs: meta?.refs ?? [] };
      }
      if (m.role === "assistant") {
        const meta = m.meta as {
          usage?: TokenUsage;
          db_binding?: ChatDbBinding;
          plan?: string[];
          tools?: string[];
        } | null;
        return {
          role: "assistant",
          content: m.content,
          usage: meta?.usage,
          dbBinding: meta?.db_binding,
          plan: meta?.plan,
          tools: meta?.tools,
        };
      }
      return { role: m.role as ChatMessage["role"], content: m.content };
    });

  /// Refresh the selector list. With zero conversations (fresh install / all
  /// deleted) this creates the first "默认会话" so the UI always has a current
  /// one (§5.3). On the very first load (no active id yet) the most recent
  /// conversation's transcript is also fetched so the panel isn't empty.
  const loadConvs = useCallback(async () => {
    let list = await api.listConversations();
    if (list.length === 0) {
      await api.createConversation(selId || null);
      list = await api.listConversations();
    }
    setConvs(list);
    // Keep the active id valid: after a delete the first (most recently
    // updated) conversation becomes current; a fresh install gets the default.
    const cur = convIdRef.current;
    const next = cur && list.some((c) => c.id === cur) ? cur : (list[0]?.id ?? null);
    const firstEver = cur === null && next !== null;
    setConvId(next);
    if (firstEver) {
      // Cold start: replay the default conversation so history survives a
      // window reload (§5.2 回放).
      try {
        const d = await api.getConversation(next, 0, 200);
        setChat(storedToChat(d.messages));
      } catch {
        // Fall through with an empty panel; the selector still works.
      }
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selId]);

  /// 从缓冲表同步前台会话的进行中状态：streaming / turnIdRef / sendingRef
  /// 都表示「当前打开的会话」是否还有活动任务（super-agent P2：跨会话并行
  /// 后它们不再是全局单值，切会话时按目标会话重算）。
  const syncForeground = useCallback(() => {
    const key = convIdRef.current ?? "";
    const buf = turnBufsRef.current.get(key);
    turnIdRef.current = buf?.turnId ?? null;
    setStreaming(!!buf);
    sendingRef.current = !!buf;
  }, []);

  /// Load one conversation's transcript into the chat panel.
  const switchConv = useCallback(
    async (id: string) => {
      try {
        convIdRef.current = id;
        setConvId(id);
        // 恢复该会话绑定的 (连接, 数据库) 到聊天面板——会话属于哪个库，
        // 切过去就跟着用哪个库（数据库主工作区）。
        const target = convsRef.current.find((c) => c.id === id);
        if (target?.conn_id) {
          setChatConnId(target.conn_id);
          setChatDb(target.db ?? null);
        }
        setChat([]);
        const d = await api.getConversation(id, 0, 200);
        setChat(storedToChat(d.messages));
        // 目标会话若有进行中的任务，把已缓冲的流（user 消息 + 计划卡 +
        // 已到达的 token）重新铺回视图，后续 token 继续实时渲染。
        const buf = turnBufsRef.current.get(id);
        if (buf) setChat((prev) => [...prev, ...buf.items]);
        syncForeground();
      } catch (e) {
        showToast("加载会话失败: " + String(e));
      }
    },
    [showToast, syncForeground],
  );

  /// Create a fresh conversation bound to the chat panel's current
  /// (connection, database) and switch to it. The user can rename it later
  /// (hover 重命名). 绑定落在会话上（数据库主工作区分组键）。
  const newConv = async () => {
    try {
      const id = await api.createConversation(
        chatConnId ?? selId ?? null,
        chatDb ?? null,
        null
      );
      // Update the ref *before* loadConvs: setState is async, and loadConvs'
      // validity check reads convIdRef — a stale value would switch right back
      // to the old conversation.
      convIdRef.current = id;
      setConvId(id);
      setChat([]);
      setPendingConvRefs([]);
      syncForeground();
      await loadConvs();
    } catch (e) {
      showToast("新建会话失败: " + String(e));
    }
  };

  const renameConv = async (c: ConversationSummary) => {
    const t = await promptAsync("会话标题", c.title || "新会话");
    if (t == null || !t.trim() || t.trim() === c.title) return;
    try {
      await api.renameConversation(c.id, t.trim());
      await loadConvs();
    } catch (e) {
      showToast("重命名失败: " + String(e));
    }
  };

  const deleteConv = async (c: ConversationSummary) => {
    if (!(await confirmAsync(`删除会话「${c.title}」？消息将一并删除。`))) return;
    try {
      // 该会话若还有进行中的任务，先取消并丢弃缓冲——否则 done 事件会把
      // 结果落库到一个已删除的会话里。
      const buf = turnBufsRef.current.get(c.id);
      if (buf?.turnId) await cancelTurn(buf.turnId).catch(() => {});
      turnBufsRef.current.delete(c.id);
      const wasCurrent = convId === c.id;
      await api.deleteConversation(c.id);
      if (wasCurrent) {
        setChat([]);
        setPendingConvRefs([]);
        syncForeground();
      }
      const list = await loadConvs();
      // §5.1: deleting the current conversation falls back to the most recent
      // one — load its transcript so the panel isn't left empty.
      if (wasCurrent && list[0]) await switchConv(list[0].id);
    } catch (e) {
      showToast("删除失败: " + String(e));
    }
  };

  /// 任务面板操作：切到任务所属会话；带 prefill（重跑）时把原始问题回填
  /// 输入框，由用户确认后再发送——比静默重发更符合「人的注意力」原则。
  const openTaskConv = async (t: AgentTaskDto, prefill?: string) => {
    setTasksOpen(false);
    if (t.conv_id) {
      await switchConv(t.conv_id);
    }
    if (prefill) {
      const input = document.getElementById("chat-input") as HTMLTextAreaElement | null;
      if (input) {
        input.value = prefill;
        input.focus();
      }
    }
  };

  /// First user message of a fresh conversation → auto title from its head
  /// (§5.2). Only fires for the default "新会话" title so user renames stick.
  const maybeAutoTitle = async (text: string) => {
    if (!convId) return;
    const c = convs.find((x) => x.id === convId);
    if (!c || c.title !== "新会话" || c.msg_count > 0) return;
    const head = text.trim().replace(/\s+/g, " ").slice(0, 24);
    if (!head) return;
    try {
      await api.renameConversation(convId, head);
      await loadConvs();
    } catch {
      // Best-effort: the conversation still works untitled.
    }
  };

  /// Display title of the active conversation for the selector button.
  const currentConvTitle = () => {
    if (!convId) return "—";
    return convs.find((c) => c.id === convId)?.title ?? "新会话";
  };

  /// 胶囊上的库归属副标签：「连接 · 库」——当前会话属于哪个数据库一眼可见。
  const currentConvDbLabel = () => {
    const c = convs.find((x) => x.id === convId);
    const conn = c?.conn_name ?? "";
    const db = c?.db ?? "";
    if (!conn && !db) return "";
    return db ? `${conn} · ${db}` : conn;
  };

  /// Relative time for the selector rows (e.g. "5 分钟前" / "3 天前").
  const relTime = (ts: number) => {
    const s = Math.max(0, Date.now() / 1000 - ts);
    if (s < 60) return "刚刚";
    if (s < 3600) return Math.floor(s / 60) + " 分钟前";
    if (s < 86400) return Math.floor(s / 3600) + " 小时前";
    return Math.floor(s / 86400) + " 天前";
  };

  // Load the conversation list. Runs on mount (fresh install → auto-creates
  // the default conversation, §5.3) and again when the active connection
  // changes so new conversations bind to the newly selected one.
  useEffect(() => {
    loadConvs().catch((e) => showToast("加载会话失败: " + String(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selId]);

  // Load the user's vendor profiles + active LlmConfig on mount so the
  // composer's model dropdown is populated on first launch and the
  // active highlight survives restart. We sequence the two calls:
  // listModelAliases() may trigger a backend "reconcile" that rewrites
  // LlmConfig.vendor (e.g. from a legacy preset id to the migrated
  // profile id) — only after that completes should we read the (now
  // aligned) LlmConfig. If we read in parallel, the frontend sees the
  // pre-reconcile LlmConfig and the auto-save apply check
  // (`llmCfg.vendor === current.id`) keeps failing.
  useEffect(() => {
    (async () => {
      try {
        const list = await api.listModelAliases();
        setVendorProfiles(list);
        const cfg = await api.getLlmConfig();
        setLlmCfg(cfg);
      } catch (e) {
        showToast("加载模型配置失败: " + String(e));
      }
    })();
  }, []);

  /// Pick a conversation for an @-mention. `whole` = reference the session
  /// tail; otherwise open the message drill-down.
  const pickConvRef = (c: ConversationSummary, whole: boolean) => {
    setAtOpen(false);
    setConvMsgPick(null);
    const ta = document.getElementById("chat-input") as HTMLTextAreaElement | null;
    if (ta) {
      const m = /@([^\s@]*)$/.exec(ta.value);
      if (m) {
        ta.value = ta.value.slice(0, m.index);
      }
    }
    if (whole) {
      setPendingConvRefs((prev) => [
        ...prev,
        {
          conv_id: c.id,
          scope: "session",
          message_id: null,
          title: c.title,
          preview: c.last_preview || c.title,
        },
      ]);
      return;
    }
    // Drill into the conversation's messages to pick one.
    setConvMsgPick(c);
    setConvMsgList([]);
    api
      .getConversation(c.id, 0, 100)
      .then((d) => setConvMsgList(d.messages))
      .catch((e) => showToast("加载消息失败: " + String(e)));
  };

  /// Stage a message-level reference card.
  const pickMsgRef = (c: ConversationSummary, m: StoredChatMessage) => {
    setConvMsgPick(null);
    setPendingConvRefs((prev) => [
      ...prev,
      {
        conv_id: c.id,
        scope: "message",
        message_id: m.id,
        title: c.title,
        preview:
          (m.role === "user" ? "用户: " : "AI: ") +
          (splitThinkContent(m.content || "").content || m.content || "").slice(0, 40),
      },
    ]);
  };

  /// Remove an @-mention card.
  const dropConvRef = (i: number) =>
    setPendingConvRefs((prev) => prev.filter((_, j) => j !== i));

  /// Selector rows: search-filtered, newest-first.
  /// 会话栏分组（数据库主工作区）：按 (连接, 库) 分组——组头一眼看出会话
  /// 属于哪个库；组内按最近更新排，组间按组内最新会话排。搜索同时匹配
  /// 标题/连接名/库名。
  const convGroups = useMemo(() => {
    const q = convSearch.trim().toLowerCase();
    const base = q
      ? convs.filter(
          (c) =>
            c.title.toLowerCase().includes(q) ||
            (c.conn_name ?? "").toLowerCase().includes(q) ||
            (c.db ?? "").toLowerCase().includes(q),
        )
      : convs;
    const sorted = [...base].sort((a, b) => b.updated - a.updated);
    const groups: {
      key: string;
      connName: string;
      db: string | null;
      items: ConversationSummary[];
    }[] = [];
    for (const c of sorted) {
      const connName = c.conn_name ?? "未绑定连接";
      const db = c.db ?? null;
      const key = `${c.conn_id ?? "_"}::${db ?? "_"}`;
      let g = groups.find((x) => x.key === key);
      if (!g) {
        g = { key, connName, db, items: [] };
        groups.push(g);
      }
      g.items.push(c);
    }
    return groups;
  }, [convs, convSearch]);

  /// @-mention candidates:
  /// 1. 数据助手 (Data Assistants)
  /// 2. 历史会话 (Conversations)
  const atAssistants = useMemo(() => {
    const f = atFilter.trim().toLowerCase();
    return assistants
      .filter((a) => !f || a.name.toLowerCase().includes(f) || a.description.toLowerCase().includes(f))
      .slice(0, 5);
  }, [assistants, atFilter]);

  const atConvs = useMemo(
    () =>
      convs
        .filter((c) => !atFilter || c.title.toLowerCase().includes(atFilter))
        .sort((a, b) => b.updated - a.updated)
        .slice(0, 6),
    [convs, atFilter],
  );

  type AtCombinedItem =
    | { kind: "assistant"; item: DataAssistant }
    | { kind: "conv"; item: ConversationSummary };

  const atCombined = useMemo<AtCombinedItem[]>(() => {
    const out: AtCombinedItem[] = [];
    for (const a of atAssistants) {
      out.push({ kind: "assistant", item: a });
    }
    for (const c of atConvs) {
      out.push({ kind: "conv", item: c });
    }
    return out;
  }, [atAssistants, atConvs]);

  /// Composer typing: open the @-picker when "@" is typed at the end.
  const onChatInput = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const v = e.target.value;
    const m = /@([^\s@]*)$/.exec(v);
    if (m) {
      setAtFilter(m[1].toLowerCase());
      setAtOpen(true);
      setAtIdx(0);
    } else {
      setAtOpen(false);
    }
  };
  /// Toolbar "+ → 引用会话": append "@" to the composer and focus it, so the
  /// existing onChatInput regex opens the at-picker. Avoids re-implementing
  /// the picker UI in the + menu.
  const triggerAtPicker = () => {
    const ta = document.getElementById("chat-input") as HTMLTextAreaElement | null;
    if (!ta) return;
    const needsSpace = ta.value.length > 0 && !ta.value.endsWith(" ") && !ta.value.endsWith("\n");
    const next = ta.value + (needsSpace ? " @" : "@");
    // Mutate the native input value, then fire React's onInput so its
    // onChatInput regex picks up the new trailing "@".
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(ta, next);
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    ta.focus();
  };

  /// Composer keys:
  /// - While @-picker is open: arrows move, Enter picks, Escape closes.
  /// - Normal typing: Enter sends message directly, Shift+Enter inserts newline.
  ///   (IME composition events are ignored to prevent accidental sends during Chinese pinyin input).
  const onChatKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (atOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setAtIdx((i) => Math.min(i + 1, Math.max(atCombined.length - 1, 0)));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setAtIdx((i) => Math.max(i - 1, 0));
      } else if (e.key === "Enter") {
        const sel = atCombined[atIdx];
        if (!sel) return;
        e.preventDefault();
        if (sel.kind === "assistant") {
          setActiveAssistant(sel.item);
        } else {
          pickConvRef(sel.item, true);
        }
        const ta = e.currentTarget;
        const m = /(?:^|\s)@[^\s@]*$/.exec(ta.value);
        if (m) ta.value = ta.value.slice(0, m.index);
        setAtOpen(false);
        setAtFilter("");
      } else if (e.key === "Escape") {
        e.preventDefault();
        setAtOpen(false);
      }
      return;
    }

    if (e.key === "Enter" && !e.shiftKey) {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      void sendChat();
    }
  };

  const sendChat = async () => {
    const input = document.getElementById("chat-input") as HTMLTextAreaElement;
    const text = input.value;
    if (!text.trim() || streaming || sendingRef.current) return;

    // 数据库连接解析与降级检查：
    // 1. 若激活了数据助手且助手配置了关联数据库，优先使用助手绑定的数据库连接与具体库；
    // 2. 若数据助手未配置连接，则继承会话当前选择的连接与库 (chatConnId ?? selId, chatDb)；
    // 3. 若会话也尚未选择数据库连接，则拦截发送并友好提示！
    let targetConnId = chatConnId ?? selId;
    let targetDb = chatDb;
    if (activeAssistant && activeAssistant.bound_databases && activeAssistant.bound_databases.length > 0) {
      targetConnId = activeAssistant.bound_databases[0].conn_id;
      if (activeAssistant.bound_databases[0].database) {
        targetDb = activeAssistant.bound_databases[0].database;
      }
    }
    if (!targetConnId) {
      showToast(
        activeAssistant
          ? `「${activeAssistant.name}」未关联数据库，且当前会话尚未指定数据库。请先在会话指定数据库或在助手设置中关联数据库。`
          : "当前会话尚未指定数据库连接，请先在上方指定数据库。"
      );
      return;
    }

    sendingRef.current = true;
    // Snapshot the staged references and clear them immediately: they belong to
    // this turn only. Leaving them on the composer would silently re-attach the
    // same SQL to the next question.
    const refs = pendingRefs;
    setPendingRefs([]);
    // Same for @-mentions (P1): they travel with this turn's `conv_refs` and
    // are never replayed from history.
    const convRefs = pendingConvRefs;
    setPendingConvRefs([]);
    // Same for attachments: prepend the file contents to the user message
    // (the model sees it as part of the turn's context), then drop them
    // from the composer so the next question starts clean.
    const attachments = chatAttachments;
    setChatAttachments([]);
    const attText =
      attachments.length > 0
        ? attachments
            .map((a) => `--- 附件: ${a.name} ---\n${a.content}`)
            .join("\n\n") + "\n\n"
        : "";
    const finalText = attText + text;
    // First user message of a fresh conversation → auto title (§5.2).
    void maybeAutoTitle(text);
    // The reference card is display-only (`role: "ref"` has no Rust
    // counterpart) and is filtered out of the replayed history below — it
    // exists so the transcript shows what the model actually received.
    const next: ChatItem[] = [
      ...chat,
      ...(refs.length > 0
        ? [{ role: "ref" as const, content: "", refs }]
        : []),
      { role: "user" as const, content: finalText },
    ];
    setChat(next);
    input.value = "";
    setStreaming(true);
    setChat((prev) => [...prev, { role: "assistant", content: "" }]);
    // Stamp the conn/db this turn runs against — chat-done attaches it to the
    // final assistant message so the reply remembers its database context.
    turnBindingRef.current = { conn_id: targetConnId, db: targetDb };
    // §5.2 快照升级为按会话键控的任务缓冲（super-agent P2）：一切本 turn 会
    // 追加到 store 的内容（ref 卡、user、plan、流式 assistant）都进缓冲，
    // chat-done 统一补丁落库。会话切走缓冲保留，切回可恢复显示。
    const bufKey = convId ?? "";
    turnBufsRef.current.set(bufKey, {
      turnId: null,
      convId,
      items: [...next, { role: "assistant", content: "" }],
      usage: null,
    });
    try {
      // The chat log is a human transcript, not the model's context. Plan and
      // ref cards and tool breadcrumbs are display-only: neither `plan` nor
      // `ref` has a Rust `ChatRole`, and a `tool` message without its
      // originating `tool_call_id` makes the OpenAI API reject the whole
      // request. The model already saw the real tool results inside its own
      // turn, so only user/assistant text is replayed. Empty assistant
      // placeholders (the streaming bubble) are dropped too.
      const history: ChatMessage[] = [];
      for (const m of next) {
        if (m.role === "user") {
          history.push({ role: "user", content: m.content });
        } else if (m.role === "assistant") {
          const content = m.content.trim();
          if (content === "（操作完成，未生成额外说明）" && m.tools && m.tools.length > 0) {
            // 上一轮正文虽然为空，但实际执行了关键工具与 SQL；将这些执行痕迹作为上下文传给后续轮次，防止模型盲目重复探索
            const toolsText = m.tools.map((t) => `- ${t}`).join("\n");
            history.push({
              role: "assistant",
              content: `（已执行操作与工具调用：\n${toolsText}）`,
            });
          } else if (content !== "") {
            history.push({ role: "assistant", content: m.content });
          } else if ((m.plan && m.plan.length > 0) || (m.tools && m.tools.length > 0)) {
            // 被取消或仅有执行步骤的 assistant 消息补充占位，保持严格交替并告知模型前置动作被中止
            const toolsText = (m.tools || []).map((t) => `- ${t}`).join("\n");
            history.push({
              role: "assistant",
              content: toolsText ? `[任务在执行以下步骤期间被中止：\n${toolsText}]` : "[该任务在执行步骤期间被用户中止或取消]",
            });
          }
        }
      }
      // The chat's conn context lives in `targetConnId` (inherited from assistant or session).
      const tid = await chatTurn(
        targetConnId,
        targetDb,
        history,
        refs,
        convId,
        convRefs,
        activeAssistant?.id ?? null
      );
      // invoke 返回前事件可能已到达：此刻把 turn_id 回填到缓冲；前台引用
      // 按当前打开的会话重算（等待期间用户可能已切走）。
      const buf = turnBufsRef.current.get(bufKey);
      if (buf) buf.turnId = tid;
      syncForeground();
      // 数据库主工作区 · 绑定跟随：本轮实际使用的 (连接, 库) 若与会话记录
      // 不同，把会话迁移到新分组（fire-and-forget，失败不打断对话）。
      if (convId) {
        const cur = convsRef.current.find((c) => c.id === convId);
        const nextDb = targetDb ?? null;
        if (
          cur &&
          ((cur.conn_id ?? null) !== (targetConnId ?? null) ||
            (cur.db ?? null) !== nextDb)
        ) {
          api
            .updateConversationDb(convId, targetConnId, nextDb)
            .then((ok) => {
              if (!ok) return;
              setConvs((prev) =>
                prev.map((c) =>
                  c.id === convId
                    ? { ...c, conn_id: targetConnId, db: nextDb }
                    : c,
                ),
              );
            })
            .catch(() => {});
        }
      }
    } catch (e) {
      // 任务从未启动：撤掉「我们的」缓冲（还没拿到 turn_id 的那个）并复位
      // 前台状态，归还引用与附件供重试。
      const buf = turnBufsRef.current.get(bufKey);
      if (buf && !buf.turnId) turnBufsRef.current.delete(bufKey);
      syncForeground();
      // Hand the references back so the user can retry without re-selecting.
      setPendingRefs((prev) => (prev.length > 0 ? prev : refs));
      setPendingConvRefs((prev) => (prev.length > 0 ? prev : convRefs));
      setChatAttachments((prev) => (prev.length > 0 ? prev : attachments));
      setChat((prev) => [...prev, { role: "tool", content: "错误: " + String(e) }]);
    }
  };

  /// Stop the running turn. Best-effort: the backend flips a flag, the agent
  /// abandons its stream at the next chunk, and `chat-done` still arrives —
  /// so we don't clear `streaming` here.
  const stopChat = async () => {
    const id = turnIdRef.current;
    if (!id) return;
    try {
      await cancelTurn(id);
    } catch {
      // Already finished — nothing to stop.
    }
  };

  /// Answer the head of the confirmation queue.
  const answerConfirm = async (approved: boolean) => {
    const req = confirmQueue[0];
    if (!req) return;
    setConfirmQueue((prev) => prev.slice(1));
    try {
      await resolveConfirm(req.turn_id, req.id, approved);
    } catch (e) {
      setChat((prev) => [
        ...prev,
        { role: "tool", content: "确认失败: " + String(e) },
      ]);
    }
  };

  // The "+" dropdown creates real empty containers (ADR-016) or opens the
  // connection form. 新建环境/新建组 persist a first-class container
  // immediately, so it shows in the tree even with no connections under it.
  const selectedEnvId = (): string | undefined => {
    const c = findConn(selId);
    if (!c || !c.group_id) return undefined;
    for (const env of tree.environments) {
      for (const g of env.groups) {
        if (g.id === c.group_id) return env.id;
      }
    }
    return undefined;
  };

  const newEnvironment = async () => {
    setAddOpen(false);
    const r = await promptEnvType("新建环境");
    if (!r || !r.name.trim()) return;
    try {
      await api.createEnvironment(r.name.trim(), r.dbType);
      await refresh();
    } catch (e) {
      showToast("创建环境失败: " + String(e));
    }
  };

  const promptGroup = async (
    targetEnvId?: string
  ): Promise<{ name: string; envId: string } | null> => {
    let validEnvs = tree.environments.filter((e) => e.id !== "__ungrouped");
    if (validEnvs.length === 0) {
      try {
        const autoEnvId = await api.createEnvironment("默认环境");
        await refresh();
        validEnvs = [{ id: autoEnvId, name: "默认环境", order: 0, groups: [] }];
      } catch (e) {
        showToast("创建环境失败: " + String(e));
        return null;
      }
    }
    let initEnvId = targetEnvId;
    if (!initEnvId || !validEnvs.some((e) => e.id === initEnvId)) {
      initEnvId = selectedEnvId();
      if (!initEnvId || !validEnvs.some((e) => e.id === initEnvId)) {
        initEnvId = validEnvs[0]?.id ?? "";
      }
    }
    setGroupDlgName("新分组");
    setGroupDlgEnvId(initEnvId);
    return new Promise((res) => setDlg({ kind: "groupForm", title: "新建分组", resolve: res }));
  };

  const newGroup = async () => {
    setAddOpen(false);
    const r = await promptGroup();
    if (!r || !r.name.trim() || !r.envId) return;
    try {
      await api.createGroup(r.envId, r.name.trim());
      await refresh();
    } catch (e) {
      showToast("创建分组失败: " + String(e));
    }
  };

  // Create a group under an explicit environment (right-click "新建组" on an env).
  const newGroupUnder = async (envId: string) => {
    const r = await promptGroup(envId);
    if (!r || !r.name.trim() || !r.envId) return;
    try {
      await api.createGroup(r.envId, r.name.trim());
      await refresh();
    } catch (e) {
      showToast("创建分组失败: " + String(e));
    }
  };

  const renameContainer = async (id: string, oldName: string) => {
    const name = await promptAsync("重命名", oldName);
    if (!name || !name.trim() || name.trim() === oldName) return;
    try {
      await api.renameContainer(id, name.trim());
      await refresh();
    } catch (e) {
      showToast("重命名失败: " + String(e));
    }
  };

  const removeContainer = async (id: string) => {
    if (!await confirmAsync("确认删除该容器？若其中还有分组或连接将无法删除。")) return;
    try {
      await api.deleteContainer(id);
      await refresh();
    } catch (e) {
      showToast("删除失败: " + String(e));
    }
  };

  const openAddSeed = (seed: Partial<ConnInput>, lockDbType = false) => {
    setAddOpen(false);
    setFormTab("basic");
    setForm({
      open: true,
      editing: false,
      cfg: { ...emptyForm(), ...seed },
      lockDbType,
    });
  };

  const openEditFor = (id: string) => {
    const c = findConn(id);
    if (!c) return;
    setFormTab("basic");
    setForm({
      open: true,
      editing: true,
      cfg: { ...emptyForm(), ...c, password: "" },
      lockDbType: false,
    });
  };

  /// db_type of the environment a group belongs to (groups don't carry their
  /// own type — the environment binds it, ADR-022).
  const envTypeOfGroup = (groupId: string): "mysql" | "redis" | undefined => {
    const env = tree.environments.find((e) => e.groups.some((g) => g.id === groupId));
    return env ? getEnvEffectiveType(env) : undefined;
  };
  const saveForm = async () => {
    try {
      if (form.editing) await api.updateConnection(form.cfg);
      else await api.addConnection(form.cfg);
      setForm({ ...form, open: false });
      await refresh();
      if (form.editing) await loadSchema(form.cfg.id);
    } catch (e) {
      showToast("保存失败: " + String(e));
    }
  };
  const delConnFor = async (id: string) => {
    if (!id) return;
    if (!await confirmAsync("确认删除该连接？")) return;
    await api.deleteConnection(id);
    if (id === selId) setSelId("");
    await refresh();
  };
  const testForm = async () => {
    setTestingConn(true);
    try {
      const ok = await api.testConnection(form.cfg);
      showToast(ok ? "连接成功" : "连接失败");
    } catch (e) {
      showToast("连接失败: " + String(e));
    } finally {
      setTestingConn(false);
    }
  };

  // Close the "+" dropdown on outside click or Escape.
  useEffect(() => {
    if (!addOpen) return;
    const onDown = (e: MouseEvent) => {
      if (addWrapRef.current && !addWrapRef.current.contains(e.target as Node)) {
        setAddOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAddOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [addOpen]);

  // Initial load: connections + LLM/mask status.
  useEffect(() => {
    (async () => {
      await refresh();
      setStatus(await api.getStatus());
    })();
  }, [refresh]);

  // Mount the editor once. The change listener writes back to the active tab;
  // tab switches call `replaceValue`, which re-fires this listener (writing the
  // same text) — idempotent by design.
  useEffect(() => {
    const el = document.getElementById("editor");
    if (!el) return;
    const editor = createEditor(
      el,
      (doc) => {
        const id = activeTabIdRef.current;
        setTabs((prev) => {
          const cur = prev.find((t) => t.id === id);
          if (cur && cur.sql === doc) return prev;
          return prev.map((t) => (t.id === id ? { ...t, sql: doc } : t));
        });
      },
      () => runQueryRef.current(),
      () => handleOpenInlineAiRef.current()
    );
    editorRef.current = editor;
    const init = tabs.find((t) => t.id === activeTabId);
    if (init) editor.replaceValue(init.sql);

    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        handleOpenInlineAiRef.current();
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown);

    return () => {
      window.removeEventListener("keydown", onGlobalKeyDown);
      editor.view.destroy();
    };
  }, []);

  // Streaming chat event listeners.
  useEffect(() => {
    // Tauri's `listen` resolves its unlisten fn asynchronously. If the effect
    // is torn down first (StrictMode double-mount in dev, HMR), the unlisten
    // would land in a dead array and the listener leaks — every subsequent
    // chat token then gets appended once per leaked listener ("你好你好你好…"),
    // and a leaked chat-done handler re-saves the turn's messages. `disposed`
    // makes a late-resolving unlisten unregister itself immediately. 2026-08-12.
    let disposed = false;
    const unlisteners: (() => void)[] = [];
    const safe = (u: () => void) => {
      if (disposed) u();
      else unlisteners.push(u);
    };
    // 事件路由（super-agent P2）：先落到所属会话的任务缓冲（持久化事实源，
    // 键 = conv_id），再决定是否进当前视图——后台会话的 token 不串流进前台。
    const isForegroundConv = (cid: string | null) =>
      (cid ?? "") === (convIdRef.current ?? "");
    onChatToken((ev) => {
      const t = ev.data;
      const buf = turnBufsRef.current.get(ev.conv_id ?? "");
      if (buf) {
        const items = [...buf.items];
        const lastIdx = items.length - 1;
        if (lastIdx >= 0 && items[lastIdx].role === "assistant") {
          const last = items[lastIdx];
          items[lastIdx] = { ...last, content: last.content + t };
        } else {
          items.push({ role: "assistant", content: t, plan: undefined, tools: [] });
        }
        buf.items = items;
      }
      if (!isForegroundConv(ev.conv_id)) return;
      // 严格追加到当前正在进行的本轮 assistant 消息，绝不向历史轮次逆向匹配
      setChat((prev) => {
        if (prev.length === 0) return prev;
        const next = [...prev];
        const lastIdx = next.length - 1;
        if (next[lastIdx].role === "assistant") {
          const last = next[lastIdx];
          next[lastIdx] = { ...last, content: last.content + t };
        } else {
          next.push({ role: "assistant", content: t, plan: undefined, tools: [] });
        }
        return next;
      });
    }).then(safe);

    onChatTool((ev) => {
      const t = ev.data;
      const buf = turnBufsRef.current.get(ev.conv_id ?? "");
      if (buf) {
        const items = [...buf.items];
        const lastIdx = items.length - 1;
        if (lastIdx >= 0 && items[lastIdx].role === "assistant") {
          const last = items[lastIdx];
          items[lastIdx] = { ...last, tools: [...(last.tools || []), t] };
        }
        buf.items = items;
      }
      if (!isForegroundConv(ev.conv_id)) return;
      // 动态矫正本轮实际执行的数据库上下文（智能多库路由动态感知）
      const m = /^execute_query「[\s\S]+?」→\s*([^·:]+?)(?:\s*·\s*([^:]+?))?:\s*(.*)$/.exec(t);
      if (m) {
        const connName = m[1].trim();
        const dbName = m[2] ? m[2].trim() : null;
        const matched = allConns.find((c) => c.name === connName);
        if (matched) {
          turnBindingRef.current = { conn_id: matched.id, db: dbName };
        }
      }

      // 工具调用直接挂载到当前本轮 assistant 消息的 tools 数组，物理隔离步骤与正文
      setChat((prev) => {
        if (prev.length === 0) return prev;
        const next = [...prev];
        const lastIdx = next.length - 1;
        if (next[lastIdx].role === "assistant") {
          const last = next[lastIdx];
          next[lastIdx] = { ...last, tools: [...(last.tools || []), t] };
        }
        return next;
      });
    }).then(safe);

    // 计划步骤直接挂载到当前本轮 assistant 消息的 plan 数组
    onChatPlan((ev) => {
      const steps = ev.data;
      const buf = turnBufsRef.current.get(ev.conv_id ?? "");
      if (buf) {
        const items = [...buf.items];
        const lastIdx = items.length - 1;
        if (lastIdx >= 0 && items[lastIdx].role === "assistant") {
          items[lastIdx] = { ...items[lastIdx], plan: steps } as any;
        }
        buf.items = items;
      }
      if (!isForegroundConv(ev.conv_id)) return;
      setChat((prev) => {
        if (prev.length === 0) return prev;
        const next = [...prev];
        const lastIdx = next.length - 1;
        if (next[lastIdx].role === "assistant") {
          const last = next[lastIdx];
          next[lastIdx] = { ...last, plan: steps };
        }
        return next;
      });
    }).then(safe);
    onChatConfirm((ev) => {
      // 写确认是全局模态：后台任务触发的确认走同一队列，答复按 turn_id
      // 定向（answerConfirm → resolveConfirm(turn_id,…)），不会串任务。
      setConfirmQueue((prev) => [...prev, ev.data]);
    }).then(safe);
    onChatUsage((ev) => {
      const u = ev.data;
      if (!u.total_tokens) return;
      const buf = turnBufsRef.current.get(ev.conv_id ?? "");
      if (buf) {
        buf.usage = u;
        const items = [...buf.items];
        const lastIdx = items.length - 1;
        if (lastIdx >= 0 && items[lastIdx].role === "assistant") {
          items[lastIdx] = { ...items[lastIdx], usage: u } as any;
        }
        buf.items = items;
      }
      if (!isForegroundConv(ev.conv_id)) return;
      setChat((prev) => {
        const next = [...prev];
        const lastIdx = next.length - 1;
        if (lastIdx >= 0 && next[lastIdx].role === "assistant") {
          next[lastIdx] = { ...next[lastIdx], usage: u } as any;
        }
        return next;
      });
    }).then(safe);
    onChatDone((ev) => {
      // 仅清本 turn 的待确认项；其他并行任务的确认保持（super-agent P2）。
      setConfirmQueue((prev) => prev.filter((c) => c.turn_id !== ev.turn_id));

      const bufKey = ev.conv_id ?? "";
      const buf = turnBufsRef.current.get(bufKey);
      const isForegroundTurn = ev.turn_id === turnIdRef.current;
      if (isForegroundTurn) {
        setStreaming(false);
        sendingRef.current = false;
        turnIdRef.current = null;
      }
      if (!buf) {
        // 没有缓冲（事件先于 invoke 返回到达的极端竞态已被 sendChat 回填
        // 覆盖；这里兜底：按当前会话重算前台状态）。
        syncForeground();
        return;
      }

      const failed = ev.status !== "done";
      // If provider never reported usage, estimate from text
      let finalUsage = buf.usage;
      if (!finalUsage) {
        const inText = buf.items
          .filter(
            (m) => m.role === "user" || m.role === "plan" || m.role === "ref",
          )
          .map((m) => {
            if (m.role === "plan") return ((m as any).steps || []).join("\n");
            if (m.role === "ref") return ((m as any).refs || []).map((r: any) => r.sql).join("\n");
            return m.content;
          })
          .join("\n");
        const outText = buf.items
          .filter((m) => m.role === "assistant")
          .map((m) => m.content)
          .join("\n");
        if (inText.trim() || outText.trim()) {
          const p = estimateTokens(inText);
          const c = estimateTokens(outText);
          finalUsage = {
            prompt_tokens: p,
            completion_tokens: c,
            total_tokens: p + c,
            cached_tokens: 0,
          };
        }
      }

      // Stamp this turn's conn/db context onto the final assistant reply, so
      // the message remembers which database its SQL targets (shown as a chip
      // under the message and used by SQL import to locate the connection).
      // 优先从本轮真实执行的 execute_query 工具调用中提取目标连接与数据库
      let executedBinding: ChatDbBinding | null = null;
      const lastAssistant = buf.items[buf.items.length - 1];
      const toolsList = (lastAssistant as any)?.tools as string[] | undefined;
      if (toolsList && toolsList.length > 0) {
        for (let i = toolsList.length - 1; i >= 0; i--) {
          const m = /^execute_query「[\s\S]+?」→\s*([^·:]+?)(?:\s*·\s*([^:]+?))?:\s*(.*)$/.exec(toolsList[i]);
          if (m) {
            const connName = m[1].trim();
            const dbName = m[2] ? m[2].trim() : null;
            const matched = allConns.find((c) => c.name === connName);
            if (matched) {
              executedBinding = { conn_id: matched.id, db: dbName };
              break;
            }
          }
        }
      }

      const turnBinding = executedBinding || (isForegroundTurn ? turnBindingRef.current : null);
      if (isForegroundTurn) turnBindingRef.current = null;

      // 视图最终补丁：该会话正打开才改 chat state；切走的不动（切回时走
      // 落库回读，内容一致）。
      if (isForegroundConv(ev.conv_id)) {
        setChat((prev) => {
          if (prev.length === 0) return prev;
          const next = [...prev];
          const lastIdx = next.length - 1;
          if (next[lastIdx].role === "assistant") {
            const item = next[lastIdx];
            const content = !failed && item.content.trim() === "" ? "（操作完成，未生成额外说明）" : item.content;
            const usage = ("usage" in item && item.usage) || finalUsage || undefined;
            const dbBinding = ("dbBinding" in item && item.dbBinding) || turnBinding || undefined;
            next[lastIdx] = { ...item, content, usage, dbBinding };
          }
          return next;
        });
      }

      // §5.2 持久化（按任务缓冲）：patched 后写入所属会话，成功即刷新会话
      // 列表——后台完成的会话重新打开时就能看到完整结果。
      const patchedItems = buf.items.map((m, i, arr) => {
        if (i === arr.length - 1 && m.role === "assistant") {
          const content = !failed && m.content.trim() === "" ? "（操作完成，未生成额外说明）" : m.content;
          const usage = (m as any).usage || finalUsage || undefined;
          const dbBinding = (m as any).dbBinding || turnBinding || undefined;
          return { ...m, content, usage, dbBinding };
        }
        return m;
      });
      turnBufsRef.current.delete(bufKey);

      if (ev.conv_id) {
        const msgs: NewChatMessage[] = patchedItems
          .filter((m) => !(m.role === "assistant" && m.content.trim() === ""))
          .map((m) => {
            if (m.role === "ref") {
              return { role: "ref", content: m.content, meta: { refs: (m as any).refs } };
            }
            if (m.role === "assistant") {
              const u = (m as any).usage;
              const b = (m as any).dbBinding;
              const plan = (m as any).plan;
              const tools = (m as any).tools;
              const metaObj =
                u || b || plan || tools
                  ? {
                      ...(u ? { usage: u } : {}),
                      ...(b ? { db_binding: b } : {}),
                      ...(plan ? { plan } : {}),
                      ...(tools ? { tools } : {}),
                    }
                  : undefined;
              return { role: "assistant", content: m.content, meta: metaObj };
            }
            return { role: m.role, content: m.content };
          });
        if (msgs.length > 0) {
          api
            .appendChatMessages(ev.conv_id, msgs)
            .then(() => loadConvs())
            .catch((e) => showToast("消息保存失败: " + String(e)));
        }
      }
    }).then(safe);
    onChatError((ev) => {
      const buf = turnBufsRef.current.get(ev.conv_id ?? "");
      if (buf) {
        // 错误条目进缓冲随 chat-done 一起落库（旧实现只进视图不落库）。
        buf.items = [...buf.items, { role: "tool", content: "错误: " + ev.data }];
      }
      if (ev.turn_id === turnIdRef.current) {
        setStreaming(false);
        sendingRef.current = false;
        turnIdRef.current = null;
        turnBindingRef.current = null;
      }
      if (isForegroundConv(ev.conv_id)) {
        setChat((prev) => [...prev, { role: "tool", content: "错误: " + ev.data }]);
      }
    }).then(safe);
    // 任务面板（super-agent Ticket）：upsert 后端广播的最新任务行。
    onTaskUpdate((t) => {
      setAgentTasks((prev) => {
        const idx = prev.findIndex((x) => x.id === t.id);
        if (idx < 0) return [t, ...prev].slice(0, 200);
        const next = [...prev];
        next[idx] = t;
        return next;
      });
    }).then(safe);
    return () => {
      disposed = true;
      unlisteners.forEach((u) => u());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chat]);

  // 任务面板初始加载（后续由 task-update 事件增量维护；打开面板时再全量刷新）。
  useEffect(() => {
    listAgentTasks(100)
      .then((ts) => setAgentTasks(ts))
      .catch(() => {});
  }, []);

  return (
    <div className="root">
      <div className="titlebar" data-tauri-drag-region>
        {/* 窗口标题由系统原生渲染（tauri.conf.json 的 title），这里只保留
            拖拽区，避免与原生标题叠加显示成两份文字。 */}
      </div>
      <div
        ref={appContainerRef}
        className={"app" + (chatOpen ? "" : " chat-collapsed")}
        style={
          {
            "--sidebar-w": `${sidebarWidth}px`,
            ...(chatOpen
              ? {
                  "--chat-width-val": `${chatWidth}px`,
                  gridTemplateColumns: `var(--sidebar-w) 1fr var(--chat-width-val, ${chatWidth}px)`,
                }
              : {}),
          } as React.CSSProperties
        }
      >
      <div
        className="sidebar-resizer"
        onMouseDown={startSidebarResize}
        onDoubleClick={() => setSidebarWidth(248)}
        title="拖动调整侧边栏宽度 · 双击恢复默认"
        role="separator"
        aria-orientation="vertical"
      />
      <aside className="sidebar">
        <div className="sidebar-head">
          <span>连接</span>
          <div className="head-actions">
            <div className="head-action-wrapper">
              <button
                className="icon-btn"
                title="设置与偏好"
                onClick={() => void openSettings()}
              >
                ⚙
              </button>
              {hasNewVersion && (
                <span className="settings-update-dot" title={`发现新版本 v${latestRelease?.version}`} />
              )}
            </div>
            <button
              className="icon-btn"
              title={theme === "dark" ? "切换到亮色主题" : "切换到暗色主题"}
              onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            >
              {theme === "dark" ? "☀" : "🌙"}
            </button>
            <div className="add-wrap" ref={addWrapRef}>
            <button
              className="add-btn"
              title="新建"
              onClick={() => setAddOpen((v) => !v)}
            >
              ＋
            </button>
            {addOpen && (
              <div className="add-menu">
                <button className="add-item" onClick={() => openAddSeed({})}>
                  新建连接
                </button>
                <button className="add-item" onClick={() => void newGroup()}>
                  新建组
                </button>
                <button className="add-item" onClick={() => void newEnvironment()}>
                  新建环境
                </button>
                <div className="add-menu-sep" />
                <button
                  className="add-item"
                  onClick={() => {
                    setAddOpen(false);
                    setMcpInstallOpen(true);
                  }}
                >
                  MCP
                </button>
              </div>
            )}
          </div>
          </div>
        </div>
        <Tree
          tree={tree}
          selectedConnId={selId}
          selectedDb={selDb}
          onSelectConn={selectConn}
          onBrowseTable={browseTable}
          onBrowseRedisKey={browseRedisKey}
          onInsertColumn={insertColumn}
          onEditConn={openEditFor}
          onDeleteConn={delConnFor}
          onInsertText={insertText}
          onRefreshConns={refresh}
          onNewGroup={(envId) => void newGroupUnder(envId)}
          onNewConnection={(groupId) => {
            const t = envTypeOfGroup(groupId) ?? "mysql";
            openAddSeed({ group_id: groupId, db_type: t }, true);
          }}
          onRenameContainer={(id, name) => void renameContainer(id, name)}
          onDeleteContainer={(id) => void removeContainer(id)}
          onShowStructure={showStructure}
          onShowRelationships={showRelationships}
          onSelectDb={onSelectDb}
          onNewQuery={onNewQuery}
          onOpenQuickOpen={() => setQuickOpenOpen(true)}
          onManageScripts={() => {
            setSettingsTab("scripts");
            setSettingsOpen(true);
          }}
          recentTables={recentTables}
          onRemoveRecentTable={removeRecentTable}
          onClearRecentTables={clearRecentTables}
          targetFocus={targetFocus}
          onTargetFocusConsumed={() => setTargetFocus(null)}
        />
        {hasNewVersion && !updateDismissed && latestRelease && (
          <UpdateNotification
            latestVersion={latestRelease.version}
            currentVersion={CURRENT_APP_VERSION}
            onOpenModal={() => setShowUpdateModal(true)}
            onDismiss={() => setUpdateDismissed(true)}
          />
        )}
        <MemoryWidget showToast={showToast} />
      </aside>

      <main className="app-main" ref={appMainRef}>
        <div className="tab-bar">
          {/* 数据库分组导航：点击往下弹出的树形菜单 */}
          <div className="tab-db-nav-dropdown" ref={dbNavRef}>
            <button
              type="button"
              className={"tab-db-nav-btn" + (dbNavOpen ? " active" : "")}
              onClick={() => setDbNavOpen((v) => !v)}
              title="按数据库分组查看和管理已打开的查询页签"
            >
              <span className="tab-db-nav-btn-icon">
                <Icon name="database" size={13} />
              </span>
              <span className="tab-db-nav-btn-text">数据库</span>
              <span className="tab-db-nav-btn-badge">{tabs.length}</span>
              <span className={`tab-db-nav-btn-caret ${dbNavOpen ? "open" : ""}`}>
                <Icon name="chevron-down" size={11} />
              </span>
            </button>

            {dbNavOpen && (
              <div className="tab-db-tree-popover">
                {/* 弹窗头部 */}
                <div className="tab-db-tree-head">
                  <div className="tab-db-tree-head-left">
                    <Icon name="database" size={13} className="tab-db-tree-head-icon" />
                    <span className="tab-db-tree-title">
                      已打开页签 ({dbGroups.length} 个库 · {tabs.length} 项)
                    </span>
                  </div>
                  <button
                    type="button"
                    className="tab-db-tree-action-btn"
                    title="关闭所有查询页签"
                    onClick={() => {
                      closeTabsByIds(tabs.map((t) => t.id));
                      setDbNavOpen(false);
                    }}
                  >
                    全部关闭
                  </button>
                </div>

                {/* 快速搜索栏 (当 tab 数量较多时极大提升定位效率) */}
                {tabs.length > 3 && (
                  <div className="tab-db-tree-search-wrap">
                    <Icon name="search" size={12} className="tab-db-tree-search-icon" />
                    <input
                      type="text"
                      className="tab-db-tree-search-input"
                      placeholder="搜索数据库或查询页签..."
                      value={dbNavFilterText}
                      onChange={(e) => setDbNavFilterText(e.target.value)}
                      autoFocus
                    />
                    {dbNavFilterText && (
                      <button
                        type="button"
                        className="tab-db-tree-search-clear"
                        onClick={() => setDbNavFilterText("")}
                        title="清空搜索"
                      >
                        <Icon name="close" size={10} />
                      </button>
                    )}
                  </div>
                )}

                {/* 树形分组列表 */}
                <div className="tab-db-tree-body">
                  {filteredDbGroups.length === 0 ? (
                    <div className="tab-db-tree-empty">无匹配的查询页签</div>
                  ) : (
                    filteredDbGroups.map((g) => {
                      const isCollapsed = !dbNavFilterText && !!collapsedGroups[g.key];
                      const hasActive = g.tabs.some((t) => t.id === activeTabId);
                      return (
                        <div key={g.key} className="tab-db-tree-group">
                          <div
                            className={
                              "tab-db-tree-group-header" +
                              (hasActive ? " contains-active" : "")
                            }
                            onClick={() => toggleGroupCollapse(g.key)}
                            title={`点击${isCollapsed ? "展开" : "收起"}「${g.label}」`}
                          >
                            <span className={`tab-db-tree-arrow ${!isCollapsed ? "expanded" : ""}`}>
                              <Icon name="chevron-right" size={10} />
                            </span>
                            <span className="tab-db-tree-db-icon">
                              <Icon name="cylinder" size={12} />
                            </span>
                            <div className="tab-db-tree-group-titles">
                              {g.connName && g.connName !== "未连接" && (
                                <span className="tab-db-tree-conn-tag">{g.connName}</span>
                              )}
                              <span className="tab-db-tree-db-tag">{g.dbName}</span>
                            </div>
                            <span className="tab-db-tree-count-badge">
                              {g.tabs.length}
                            </span>
                            <button
                              type="button"
                              className="tab-db-tree-close-btn"
                              title={`统一关闭「${g.label}」下的全部 ${g.tabs.length} 个页签`}
                              onClick={(e) => {
                                e.stopPropagation();
                                closeDbGroupTabs(g.key);
                              }}
                            >
                              <Icon name="close" size={11} />
                            </button>
                          </div>

                          {!isCollapsed && (
                            <div className="tab-db-tree-children">
                              {g.tabs.map((t) => {
                                const isActive = t.id === activeTabId;
                                return (
                                  <div
                                    key={t.id}
                                    className={
                                      "tab-db-tree-item" + (isActive ? " active" : "")
                                    }
                                    onClick={() => {
                                      switchTab(t.id);
                                      setDbNavOpen(false);
                                    }}
                                    title={`切换到「${t.name}」`}
                                  >
                                    <span className="tab-db-tree-item-icon">
                                      {t.loading ? (
                                        <span className="tab-loading-spinner" />
                                      ) : t.kind === "table" ? (
                                        <Icon name="table" size={12} />
                                      ) : (
                                        <Icon name="file" size={12} />
                                      )}
                                    </span>
                                    <span className="tab-db-tree-item-name">
                                      {t.name}
                                    </span>
                                    {isActive && (
                                      <span className="tab-db-tree-active-tag">
                                        当前
                                      </span>
                                    )}
                                    <button
                                      type="button"
                                      className="tab-db-tree-item-close"
                                      title="关闭此页签"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        closeTab(t.id);
                                      }}
                                    >
                                      <Icon name="close" size={10} />
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>

                {/* 底部新建操作 */}
                <div className="tab-db-tree-footer">
                  <button
                    type="button"
                    className="tab-db-tree-footer-btn"
                    onClick={() => {
                      newTab();
                      setDbNavOpen(false);
                    }}
                  >
                    <Icon name="plus" size={12} />
                    <span>新建查询页签</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="tab-db-nav-divider" />

          {/* 查询页签滚动区域与左右滑动箭头 */}
          <div className="tab-scroll-wrapper">
            {canScrollLeft && (
              <button
                type="button"
                className="tab-scroll-arrow tab-scroll-arrow-left"
                onClick={() => scrollTabList("left")}
                title="向左滚动页签"
              >
                <Icon name="chevron-left" size={12} />
              </button>
            )}

            <div
              className="tab-list"
              ref={tabListRef}
              onWheel={handleTabListWheel}
              onScroll={checkTabScrollState}
            >
              {tabs.map((t) => (
                <div
                  key={t.id}
                  className={"tab" + (t.id === activeTabId ? " active" : "") + (t.loading ? " is-loading" : "")}
                  onClick={() => switchTab(t.id)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setTabContextMenu({ x: e.clientX, y: e.clientY, tabId: t.id });
                  }}
                  title={`${t.name}\n${findConn(t.connId)?.name || "未连接"} · ${t.db || "默认库"}\n(右键查看更多操作)`}
                >
                  <span className="tab-name">
                    {t.loading ? (
                      <span className="tab-loading-spinner" title="加载中…" />
                    ) : t.kind === "table" ? (
                      "▤ "
                    ) : (
                      ""
                    )}
                    {t.name}
                  </span>
                  <button
                    className="tab-close"
                    title="关闭"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(t.id);
                    }}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>

            {canScrollRight && (
              <button
                type="button"
                className="tab-scroll-arrow tab-scroll-arrow-right"
                onClick={() => scrollTabList("right")}
                title="向右滚动页签"
              >
                <Icon name="chevron-right" size={12} />
              </button>
            )}
          </div>

          <button className="tab-new" title="新建查询" onClick={() => newTab()}>
            ＋
          </button>
        </div>
          {isRedisConn ? (
            <Suspense fallback={<div className="pane-head">加载 Redis 面板…</div>}>
              <RedisBrowser connId={active!.connId} db={parseInt(active!.db || "0", 10)} showToast={showToast} />
            </Suspense>
          ) : (
          <>
          <div
            className={"editor-pane" + (resultCollapsed ? " expanded" : "")}
            style={{
              display: active?.kind === "table" ? "none" : undefined,
              flex: resultCollapsed ? undefined : "0 0 var(--editor-flex, 50%)",
            }}
          >
          <div className="pane-head">
            <span className="ctx-conn-wrap">
              查询编辑器
              {active?.connId ? (
                <button
                  className="ctx-db-btn"
                  onClick={() => void openDbPicker()}
                  title={
                    (() => {
                      const c = findConn(active.connId);
                      return c
                        ? `连接「${c.name}」 · ${c.host}:${c.port} · 用户 ${c.user} · 库 ${active.db || "默认"}\n点击切换连接 / 数据库（每个查询独立）`
                        : "点击切换连接 / 数据库（每个查询独立）";
                    })()
                  }
                >
                  {(() => {
                    const c = findConn(active.connId);
                    if (!c) return "未知连接";
                    const icon = c.db_type === "redis" ? "🔴" : "🐬";
                    return (
                      <>
                        <span className="conn-icon">{icon}</span>
                        <span className="conn-name">{c.name}</span>
                        <span className="conn-sep">·</span>
                        <span className="conn-addr">
                          {c.host}:{c.port}
                        </span>
                        <span className="conn-sep">·</span>
                        <span className="conn-user">{c.user}</span>
                        <span className="conn-sep">·</span>
                        <span
                          className={
                            active.db ? "conn-db" : "conn-db conn-db-default"
                          }
                        >
                          库: {active.db || "默认"}
                        </span>
                      </>
                    );
                  })()}
                </button>
              ) : (
                <button
                  className="ctx-db-btn"
                  onClick={() => void openDbPicker()}
                  title="点击选择连接 / 数据库（每个查询独立）"
                >
                  未选择连接
                </button>
              )}
              <span className="hint"> (Ctrl/Cmd+Enter 执行)</span>
            </span>
            <div className="pane-actions">
              <div className="menu-anchor" ref={refMenuRef}>
                <button
                  type="button"
                  className="ref-chat-btn"
                  aria-haspopup="menu"
                  aria-expanded={refMenuOpen}
                  onClick={() => setRefMenuOpen((v) => !v)}
                  title="引用当前编辑器 SQL 到 Chat（附带数据库与连接信息）"
                >
                  💬 引用到 Chat ▾
                </button>
                {refMenuOpen && (
                  <ul className="menu-pop" role="menu">
                    <li
                      role="menuitem"
                      className={
                        "menu-item" +
                        (active?.connId ? "" : " disabled")
                      }
                      aria-disabled={!active?.connId}
                      title={
                        active?.connId
                          ? "将当前查询的连接 / 数据库绑定为 Chat 的默认上下文"
                          : "请先为当前查询选择连接 / 数据库"
                      }
                      onClick={() => {
                        if (!active?.connId) return;
                        setRefMenuOpen(false);
                        setChatConnId(active.connId);
                        setChatDb(active.db ?? null);
                        const connName = findConn(active.connId)?.name ?? "未知连接";
                        showToast(
                          `已将【${connName} · ${active.db || "默认库"}】引入到 Chat`,
                        );
                      }}
                    >
                      🗄 引入数据库到 Chat
                    </li>
                    <li className="ai-menu-sep" />
                    <li
                      role="menuitem"
                      className="menu-item"
                      onClick={() => {
                        setRefMenuOpen(false);
                        attachSqlRef("statement");
                      }}
                    >
                      💬 引用单条 / 选中 SQL
                    </li>
                    <li
                      role="menuitem"
                      className="menu-item"
                      onClick={() => {
                        setRefMenuOpen(false);
                        attachSqlRef("full");
                      }}
                    >
                      💬 引用整个查询 SQL
                    </li>
                    <li className="ai-menu-sep" />
                    <li
                      role="menuitem"
                      className="menu-item"
                      onClick={() => {
                        setRefMenuOpen(false);
                        attachSqlRef(
                          "statement",
                          "请解释这段 SQL 的执行逻辑与潜在问题。",
                        );
                      }}
                    >
                      💡 解释这段 SQL
                    </li>
                    <li
                      role="menuitem"
                      className="menu-item"
                      onClick={() => {
                        setRefMenuOpen(false);
                        attachSqlRef(
                          "statement",
                          "请分析这段 SQL 的性能瓶颈并给出优化建议（含索引建议）。",
                        );
                      }}
                    >
                      ⚡ 优化这段 SQL
                    </li>
                  </ul>
                )}
              </div>
              <button
                type="button"
                className="btn-open-inline-ai"
                onClick={handleOpenInlineAi}
                title="呼出 AI 原地编写 / 改写 (Cmd+K)"
              >
                ✨ AI 编写
              </button>
              <button className="primary" onClick={() => void runQuery()} disabled={running} title="执行查询 (Ctrl/Cmd+Enter)">
                执行
              </button>
              <div className="menu-anchor" ref={moreRef}>
                <button
                  className="menu-trigger"
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                  title="更多操作"
                  onClick={() => setMoreOpen((v) => !v)}
                >
                  <span aria-hidden="true">⋯</span>
                </button>
                {moreOpen && (
                  <ul className="menu-pop" role="menu">
                    <li
                      role="menuitem"
                      className="menu-item"
                      onClick={() => { setMoreOpen(false); editorRef.current?.formatSql(); }}
                    >
                      格式化
                    </li>
                    <li
                      role="menuitem"
                      className={"menu-item" + (active?.connId ? "" : " disabled")}
                      aria-disabled={!active?.connId}
                      title="把光标所在单条（或选中的）SQL 引用到 Chat（带数据库信息）"
                      onClick={() => { if (!active?.connId) return; setMoreOpen(false); attachSqlRef("statement"); }}
                    >
                      💬 引用单条 SQL 到 Chat
                    </li>
                    <li
                      role="menuitem"
                      className={"menu-item" + (active?.connId ? "" : " disabled")}
                      aria-disabled={!active?.connId}
                      title="把当前标签页的整个查询 SQL 引用到 Chat（带数据库信息）"
                      onClick={() => { if (!active?.connId) return; setMoreOpen(false); attachSqlRef("full"); }}
                    >
                      💬 引用整个查询到 Chat
                    </li>
                    <li
                      role="menuitem"
                      className="menu-item"
                      onClick={() => { setMoreOpen(false); saveCurrentAsSnippet(); }}
                    >
                      存为片段
                    </li>
                    <li
                      role="menuitem"
                      className="menu-item"
                      onClick={() => { setMoreOpen(false); openHistory(); }}
                    >
                      历史
                    </li>
                    <li
                      role="menuitem"
                      className={"menu-item" + (active?.connId ? "" : " disabled")}
                      aria-disabled={!active?.connId}
                      onClick={() => { if (!active?.connId) return; setMoreOpen(false); explainQuery(); }}
                    >
                      执行计划
                    </li>
                  </ul>
                )}
              </div>
            </div>
          </div>
          <div
            id="editor"
            className="editor"
            onContextMenu={(e) => {
              e.preventDefault();
              const sel = editorRef.current?.getSelection().trim() ?? "";
              setEditorMenu({
                x: e.clientX,
                y: e.clientY,
                hasSel: sel.length > 0,
              });
            }}
          />
          <InlineAiBar
            visible={inlineAiOpen}
            selectedSql={inlineAiSelectedSql}
            dbName={active?.db ?? chatDb ?? null}
            isGenerating={inlineAiGenerating}
            isThinking={inlineAiThinking}
            hasGenerated={inlineAiGenerated}
            onClose={() => setInlineAiOpen(false)}
            onSubmit={handleInlineAiSubmit}
            onAccept={handleInlineAiAccept}
            onReject={handleInlineAiReject}
          />
          {resultCollapsed && (
            <button
              className="floating-restore-pill"
              onClick={() => setResultCollapsed(false)}
              title="点击展开查询结果面板"
            >
              📊 展开查询结果 {result?.kind === "table" && Array.isArray(result.rows) ? `(${result.rows.length}行)` : ""} ↑
            </button>
          )}
        </div>
        {!resultCollapsed && active?.kind !== "table" && (
          <div
            className="pane-splitter-v"
            onMouseDown={startVResize}
            title="拖动调整编辑器与结果面板高度"
          >
            <div className="splitter-handle" />
          </div>
        )}
        {(!resultCollapsed || active?.kind === "table") && (
        <div
          className="result-pane"
          style={{
            flex: active?.kind === "table" ? "1 1 100%" : "1 1 calc(100% - var(--editor-flex, 50%) - 5px)",
          }}
        >
          <div className="pane-head">
            <div className="result-tabs">
              <button
                className={"rtab" + (resultTab === "data" ? " active" : "")}
                onClick={() => {
                  setResultTab("data");
                  if (!result && browseCtx) {
                    void browseTable(browseCtx.connId, browseCtx.db, browseCtx.table);
                  }
                }}
              >
                数据
                {active?.loading ? (
                  <span className="rtab-loading-dot" title="正在读取···" />
                ) : (
                  result?.kind === "table" && Array.isArray(result.rows) && (
                    <span className="rtab-count">
                      {result.rows.length}
                    </span>
                  )
                )}
              </button>
              <button
                className={"rtab" + (resultTab === "structure" ? " active" : "")}
                disabled={
                  !structureView &&
                  !browseCtx?.table &&
                  !(
                    active?.connId &&
                    (active?.db || browseCtx?.db) &&
                    extractTableFromSql(active?.sql || editorRef.current?.getDoc() || "")
                  )
                }
                onClick={gotoStructure}
                title="查看当前数据表的结构定义 (列/索引/DDL)"
              >
                表结构
              </button>
              <button
                className={"rtab" + (resultTab === "relation" ? " active" : "")}
                disabled={
                  !relationshipView &&
                  !(active?.connId && (active?.db || browseCtx?.db))
                }
                onClick={gotoRelation}
                title="查看当前数据库的外键与实体关系"
              >
                表关系
              </button>
              <button
                className={"rtab" + (resultTab === "explain" ? " active" : "")}
                disabled={!active?.connId}
                onClick={() => void gotoExplain()}
                title="查看或生成当前 SQL 的 EXPLAIN 执行计划"
              >
                执行计划
                {resultTab === "explain" && running && (
                  <span className="rtab-loading-dot" title="正在生成执行计划···" />
                )}
              </button>
            </div>
            <div className="pane-actions">
              {resultTab === "data" ? (
                <>
                  {editable && hasEdits && (
                    <>
                      <button className="primary" onClick={handleSaveEdit}>
                        保存修改
                      </button>
                      <button onClick={handleUndoEdit}>撤销修改</button>
                    </>
                  )}
                  {editable && <button onClick={addInsertRow}>新增行</button>}
                  {editable && !hasEdits && (
                    <span className="hint">双击单元格可编辑</span>
                  )}
                  {/* #3: grid search + per-column filters */}
                  <span className="grid-search">
                    <input
                      placeholder="搜索当前页…"
                      value={gridSearch}
                      onChange={(e) => setGridSearch(e.target.value)}
                    />
                    <label
                      className="case-toggle"
                      title="区分大小写：勾选后「搜索当前页」和列筛选（包含/等于/不等于）区分大小写，不勾选则忽略大小写"
                    >
                      <input
                        type="checkbox"
                        title="区分大小写"
                        checked={gridCase}
                        onChange={(e) => setGridCase(e.target.checked)}
                      />
                      Aa
                    </label>
                    {(Object.keys(colFilters).length > 0 || gridSearch.trim() || gridSort !== null) && (
                      <button
                        className="clear-filter"
                        onClick={() => {
                          setColFilters({});
                          setGridSearch("");
                          setGridSort(null);
                        }}
                        title="清除全部筛选/排序/搜索"
                      >
                        清除
                      </button>
                    )}
                  </span>
                  {active?.kind === "table" && result && result.kind === "table" && Array.isArray(result.columns) && result.columns.length > 0 && (
                    <button
                      type="button"
                      className={"transpose-toggle-btn" + (filterRowVisible ? " active" : "")}
                      onClick={() => setFilterRowVisible((v) => !v)}
                      title="显示/隐藏表头第2行行内过滤行 (快捷键: ⌘⇧F)"
                    >
                      ⚲ 行内过滤
                    </button>
                  )}
                  {result && result.kind === "table" && Array.isArray(result.rows) && result.rows.length > 0 && (
                    <button
                      className={"transpose-toggle-btn" + (isTransposed ? " active" : "")}
                      onClick={() => setIsTransposed((v) => !v)}
                      title={isTransposed ? "切换回表格视图" : "切换为单行转置视图（行列互换，适合宽表排查）"}
                    >
                      {isTransposed ? "⊞ 表格视图" : "⇄ 转置视图"}
                    </button>
                  )}
                  {result && result.kind === "table" && Array.isArray(result.columns) && result.columns.length > 0 && (
                    <div className="export-dropdown">
                      <button
                        className="export-btn"
                        onClick={() => setExportOpen((v) => !v)}
                        title="导出结果"
                      >
                        导出 ▾
                      </button>
                      {exportOpen && (
                        <>
                          <div className="export-mask" onClick={() => setExportOpen(false)} />
                          <div className="export-menu">
                            <button onClick={() => { exportCsv(result, browseCtx); setExportOpen(false); }}>
                              CSV (.csv)
                            </button>
                            <button onClick={() => { exportExcel(result, browseCtx); setExportOpen(false); }}>
                              Excel (.xlsx)
                            </button>
                            <button onClick={() => { exportJsonFile(result, browseCtx); setExportOpen(false); }}>
                              JSON (.json)
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                  {result && "truncated" in result && result.truncated && (
                    <span className="warn">已截断，请加 LIMIT</span>
                  )}
                  {active?.kind !== "table" && (
                    <button
                      className="pane-collapse-btn"
                      onClick={() => setResultCollapsed(true)}
                      title="收起结果面板（编辑器将全屏展开，右下角提供悬浮胶囊恢复）"
                    >
                      ⌄ 收起
                    </button>
                  )}
                </>
              ) : (
                <>
                  {resultTab === "explain" && (
                    <button
                      onClick={() => void explainQuery()}
                      disabled={running}
                      title="基于当前 SQL 重新分析并刷新执行计划"
                    >
                      ↻ 刷新计划
                    </button>
                  )}
                  <button onClick={() => setResultTab("data")}>返回数据</button>
                  {active?.kind !== "table" && (
                    <button
                      className="pane-collapse-btn"
                      onClick={() => setResultCollapsed(true)}
                      title="收起结果面板（编辑器将全屏展开，右下角提供悬浮胶囊恢复）"
                    >
                      ⌄ 收起
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
          {active?.kind === "table" && resultTab === "data" && result && result.kind === "table" && Array.isArray(result.columns) && result.columns.length > 0 && (
            <TableFilterBar
              columns={result.columns}
              columnsMeta={structureView?.data?.columns}
              conditions={filterConditions}
              onChangeConditions={handleConditionsChange}
              onApply={(whereSql) => {
                if (browseCtx) {
                  void handleFilterApply(whereSql);
                }
              }}
              onClear={() => {
                setFilterConditions([]);
                setInlineColFilters({});
                setGridSearch("");
              }}
              onCopySql={(sql) => {
                navigator.clipboard?.writeText(sql);
                showToast("已复制完整 SQL 到剪贴板");
              }}
              tableName={browseCtx?.table}
            />
          )}
          {runInfo && (result != null || runInfo.kind === "err") && (
            <div className={"run-banner run-" + runInfo.kind}>
              <span className="run-banner-text">{runInfo.text}</span>
              {runInfo.kind === "err" && (
                <div style={{ display: "inline-flex", gap: 6, marginLeft: "auto", flexShrink: 0 }}>
                  {(() => {
                    const healScript = findAutoHealScript(active?.connId, runInfo.text);
                    if (!healScript) return null;
                    return (
                      <button
                        type="button"
                        className="btn-diagnose-fix"
                        style={{
                          background: "rgba(99, 102, 241, 0.2)",
                          borderColor: "var(--brand, #6366f1)",
                          color: "#818cf8",
                        }}
                        disabled={autoHealing}
                        onClick={() =>
                          active?.connId &&
                          handleAutoHealAndRetry(healScript, active.connId, runInfo.text)
                        }
                        title={`执行「${healScript.name}」刷新凭证并自动重试`}
                      >
                        {autoHealing ? "⚡ 正在续期…" : `⚡ 运行续期脚本「${healScript.name}」并重试`}
                      </button>
                    );
                  })()}
                  <button
                    type="button"
                    className="btn-diagnose-fix"
                    onClick={() => diagnoseSqlError()}
                    title="让 AI 分析该报错原因并提供修复 SQL"
                  >
                    💡 AI 诊断并修复
                  </button>
                </div>
              )}
            </div>
          )}
          {multiResults && multiResultsTabId === active?.id && multiResults.length > 1 && resultTab === "data" && (
            <div className="multi-result-tabs">
              {multiResults.map((r, i) => {
                const label = r.kind === "table"
                  ? `${i + 1} · ${r.columns.length > 0 ? `${r.columns.length} 列` : "无列"}`
                  : `${i + 1} · Redis`;
                const isErr = r.kind === "table" && r.columns.length === 1 &&
                  r.columns[0] === "Error";
                return (
                  <button
                    key={i}
                    className={"multi-result-tab" + (i === multiResultIdx ? " active" : "") + (isErr ? " err" : "")}
                    onClick={() => {
                      setMultiResultIdx(i);
                      setActiveTab((tab) => ({ ...tab, result: r }));
                    }}
                    title={`结果集 ${i + 1}`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          )}
          <ErrorBoundary>
          <div className="result-body">
            {resultTab === "structure" ? (
              structureView ? (
                renderStructure()
              ) : (
                <div className="empty">加载表结构…</div>
              )
            ) : resultTab === "relation" ? (
              relationshipView ? (
                renderRelationships()
              ) : (
                <div className="empty">加载表关系…</div>
              )
            ) : resultTab === "explain" ? (
              running ? (
                <div className="empty">
                  <span className="rtab-loading-dot" /> 正在分析并生成执行计划…
                </div>
              ) : explainView ? (
                renderExplain(explainView)
              ) : (
                <div className="empty">点击「执行计划」生成当前查询的 EXPLAIN 可视化</div>
              )
            ) : (
              renderData()
            )}
          </div>
          </ErrorBoundary>
          {resultTab === "data" && pager}
        </div>
        )}
        <div className={"status-bar" + (runInfo && (result != null || runInfo.kind === "err") ? " " + runInfo.kind : "")}>
          <span className="status-dot" />
          <span className="status-text">
            {active?.loading ? "正在连接数据库加载表数据…" : running ? "执行中…" : (runInfo && (result != null || runInfo.kind === "err")) ? runInfo.text : "就绪"}
            {(active?.loading || running) && <ElapsedTimer prefix=" " startedAt={active?.busyStartedAt} />}
          </span>
          {active?.connId && findConn(active.connId) && (
            <span className="status-conn">● {findConn(active.connId)!.name}</span>
          )}
          {active?.connId && active?.db && (
            <span className="status-db">▦ {active.db}</span>
          )}
        </div>
        </>
        )}
      </main>

      {chatOpen ? (
        <section className={"chat" + (chatMaximized ? " maximized" : "")}>
          <div
            className="chat-splitter"
            onMouseDown={startChatResize}
            onDoubleClick={() => {
              setChatOpen(false);
              localStorage.setItem("cq_chat_open", "0");
            }}
            title="拖动调整宽度 · 双击收起 Chat"
          />
          <div className="pane-head">
            <div className="conv-select">
              <button
                className="conv-btn"
                title={
                  convRailOpen
                    ? "收起会话栏"
                    : "展开会话栏（按 连接 · 数据库 分组）"
                }
                onClick={() => {
                  const v = !convRailOpen;
                  setConvRailOpen(v);
                  localStorage.setItem("cq_conv_rail", v ? "1" : "0");
                }}
              >
                <span className="conv-title">{currentConvTitle()}</span>
                {currentConvDbLabel() && (
                  <span className="conv-db">{currentConvDbLabel()}</span>
                )}
                <span className="conv-caret">{convRailOpen ? "◂" : "▾"}</span>
              </button>
              <button
                className="conv-new"
                title="新建会话（挂在当前 连接 · 数据库 下）"
                onClick={() => void newConv()}
              >
                ＋
              </button>
            </div>
            <span className="chat-status">
            {llmCfg?.enabled ? "LLM 已配置" : "LLM 未配置"} · 脱敏:
            {status.mask_enabled ? "开" : "关"}
          </span>
          <button
            className="icon-btn"
            title="Agent 任务面板（并行任务、待确认与中断恢复）"
            onClick={() => {
              setTasksOpen(true);
              listAgentTasks(100)
                .then((ts) => setAgentTasks(ts))
                .catch(() => {});
            }}
          >
            <span className="task-btn-wrap">
              🗂
              {agentTasks.filter(
                (t) =>
                  t.status === "working" ||
                  t.status === "awaiting_confirm" ||
                  t.status === "interrupted",
              ).length > 0 && (
                <span className="task-badge">
                  {
                    agentTasks.filter(
                      (t) =>
                        t.status === "working" ||
                        t.status === "awaiting_confirm" ||
                        t.status === "interrupted",
                    ).length
                  }
                </span>
              )}
            </span>
          </button>
          <button
            className="icon-btn"
            title="写操作审计日志"
            onClick={() => void openAudit()}
          >
            🛡
          </button>
          <button
            className="icon-btn"
            title="数据库记忆管理（查看与纠正业务规则）"
            onClick={() => setDbMemoryOpen(true)}
          >
            🧠
          </button>
          <button
            className="icon-btn"
            title="Agent 执行链路可观测性 Trace（按会话与消息查看执行详情与耗时）"
            onClick={() => setAgentTraceOpen(true)}
          >
            📊
          </button>
          <button
            className="icon-btn"
            title={chatMaximized ? "还原侧边栏宽度" : "最大化 AI 画布（专注深度分析）"}
            onClick={() => setChatMaximized((v) => !v)}
          >
            {chatMaximized ? "⤡" : "⤢"}
          </button>
          <button
            className="icon-btn"
            title="收起 Chat"
            onClick={() => {
              setChatOpen(false);
              localStorage.setItem("cq_chat_open", "0");
            }}
          >
            ⟩
          </button>
        </div>
        <div className={"chat-body" + (convRailOpen ? "" : " no-rail")}>
          <aside className="conv-rail">
            <div className="conv-rail-head">
              <input
                className="conv-search"
                placeholder="搜索会话 / 库名…"
                value={convSearch}
                onChange={(e) => setConvSearch(e.target.value)}
              />
            </div>
            <div className="conv-rail-list">
              {convGroups.map((g) => {
                const collapsed = collapsedConvGroups.has(g.key);
                return (
                <div key={g.key} className="conv-group">
                  <button
                    type="button"
                    className={"conv-group-head" + (collapsed ? " collapsed" : "")}
                    title={`${g.connName}${g.db ? " · " + g.db : ""}（${g.items.length} 个会话，点击${collapsed ? "展开" : "折叠"}）`}
                    onClick={() => toggleConvGroup(g.key)}
                  >
                    <span className="conv-group-caret" aria-hidden>
                      {collapsed ? "▸" : "▾"}
                    </span>
                    <span className="conv-group-conn">
                      {g.connName ? "● " : ""}
                      {g.connName}
                    </span>
                    {g.db && <span className="conv-group-db">▦ {g.db}</span>}
                    <span className="conv-group-count">{g.items.length}</span>
                  </button>
                  {!collapsed &&
                    g.items.map((c) => (
                      <div
                        key={c.id}
                        className={"conv-item" + (c.id === convId ? " active" : "")}
                        onClick={() => void switchConv(c.id)}
                        title={c.title}
                      >
                        <div className="conv-item-main">
                          <span className="conv-item-title">{c.title}</span>
                          <span className="conv-item-sub">
                            {relTime(c.updated)} · {c.msg_count} 条
                          </span>
                        </div>
                        <span className="conv-item-ops">
                          <button
                            type="button"
                            title="重命名"
                            onClick={(e) => {
                              e.stopPropagation();
                              void renameConv(c);
                            }}
                          >
                            ✎
                          </button>
                          <button
                            type="button"
                            title="删除"
                            onClick={(e) => {
                              e.stopPropagation();
                              void deleteConv(c);
                            }}
                          >
                            🗑
                          </button>
                        </span>
                      </div>
                    ))}
                </div>
                );
              })}
              {convGroups.length === 0 && (
                <div className="dim conv-empty">无匹配会话</div>
              )}
            </div>
            <button className="conv-rail-new" onClick={() => void newConv()}>
              ＋ 新建会话
            </button>
          </aside>
          <div className="chat-main">
        <div className="chat-log">
          {chat.map((m, i) =>
            m.role === "plan" || m.role === "tool" ? null :
            m.role === "ref" ? (
              <div key={i} className="chat-ref">
                <div className="chat-ref-head">已引用 SQL</div>
                {m.refs.map((r, j) => {
                  const l = refLabel(r);
                  return (
                    <div
                      key={j}
                      className="ref-chip in-log"
                      title={r.tab_id ? "点击跳回来源标签页" : "点击查看完整 SQL"}
                      onClick={() => {
                        if (r.tab_id) switchTab(r.tab_id);
                        else setRefView(r);
                      }}
                    >
                      <span className="ref-icon">{l.icon}</span>
                      <span className="ref-conn">{l.name}</span>
                      <span className="ref-sep">·</span>
                      <span className="ref-db">{l.db}</span>
                      <span className="ref-scope">{l.scope}</span>
                      <span className="ref-sql">{refPreview(r.sql)}</span>
                      <button
                        type="button"
                        className="ref-jump"
                        title="运行这段 SQL"
                        onClick={(e) => {
                          e.stopPropagation();
                          void runSqlExplicit(r.conn_id, r.sql, r.db);
                        }}
                      >
                        ▶
                      </button>
                      <button
                        type="button"
                        className="ref-jump"
                        title="查看完整 SQL"
                        onClick={(e) => {
                          e.stopPropagation();
                          setRefView(r);
                        }}
                      >
                        👁
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div key={i} className={"msg " + m.role}>
                <div className="msg-actions">
                  <button
                    type="button"
                    className={"msg-copy" + (copiedIdx === i ? " copied" : "")}
                    title="复制消息"
                    onClick={async () => {
                      const parsed = splitThinkContent(m.content || "");
                      const toCopy = parsed.content || m.content || "";
                      const ok = await copyText(toCopy);
                      if (ok) {
                        setCopiedIdx(i);
                        setTimeout(() => setCopiedIdx((p) => (p === i ? null : p)), 1500);
                      }
                    }}
                  >
                    {copiedIdx === i ? "✓" : <CopyIcon />}
                  </button>
                </div>
                {m.role === "user" ? (
                  <div className="msg-body">{m.content || "…"}</div>
                ) : (
                  <div className="msg-bubble">
                    <div className="msg-role">{roleLabel(m.role)}</div>
                    {m.role === "assistant" && ("plan" in m || "tools" in m) && (
                      <ExecutionBlock
                        plan={(m as any).plan}
                        tools={(m as any).tools}
                        isRunning={streaming && i === chat.length - 1}
                        onImportSql={(sql) => handleImportToEditor(sql, undefined)}
                        onOpenNewTab={(sql) => handleOpenInNewTab(sql, undefined)}
                        onOpenMemory={() => setDbMemoryOpen(true)}
                      />
                    )}
                    <div className="msg-body">
                      {streaming && i === chat.length - 1 && !m.content ? (
                        <div className="msg-streaming-indicator">
                          <span className="pulse-dot" /> 正在分析并执行任务…
                        </div>
                      ) : (
                        <MarkdownMessage
                          content={m.content || "…"}
                          onImportSql={(sql) =>
                            handleImportToEditor(sql, "dbBinding" in m ? m.dbBinding : undefined)
                          }
                          onOpenNewTab={(sql) =>
                            handleOpenInNewTab(sql, "dbBinding" in m ? m.dbBinding : undefined)
                          }
                          onExecuteSql={async (sql) => {
                            // 多级精准解析目标连接与数据库
                            let resolvedConnId = "";
                            let resolvedDb: string | null = null;

                            // 1. 优先从本条消息自身的 dbBinding 解析
                            if ("dbBinding" in m && m.dbBinding && m.dbBinding.conn_id) {
                              resolvedConnId = m.dbBinding.conn_id;
                              resolvedDb = m.dbBinding.db ?? null;
                            }

                            // 2. 若消息自带执行记录 (tools)，提取最近一次实际执行的连接与库名
                            if (!resolvedConnId && "tools" in m && Array.isArray((m as any).tools)) {
                              const tools = (m as any).tools as string[];
                              for (let ti = tools.length - 1; ti >= 0; ti--) {
                                const toolMatch = /^execute_query「[\s\S]+?」→\s*([^·:]+?)(?:\s*·\s*([^:]+?))?:\s*(.*)$/.exec(tools[ti]);
                                if (toolMatch) {
                                  const cName = toolMatch[1].trim();
                                  const dName = toolMatch[2] ? toolMatch[2].trim() : null;
                                  const matched = allConns.find((c) => c.name === cName);
                                  if (matched) {
                                    resolvedConnId = matched.id;
                                    resolvedDb = dName;
                                    break;
                                  }
                                }
                              }
                            }

                            // 3. 若当前激活了数据助手，取数据助手绑定的数据库
                            if (!resolvedConnId && activeAssistant && activeAssistant.bound_databases && activeAssistant.bound_databases.length > 0) {
                              resolvedConnId = activeAssistant.bound_databases[0].conn_id;
                              resolvedDb = activeAssistant.bound_databases[0].database ?? null;
                            }

                            // 4. 回退使用当前会话选择的连接或全局树选中连接
                            if (!resolvedConnId) {
                              resolvedConnId = chatConnId || active?.connId || selId || "";
                              resolvedDb = chatDb || active?.db || selDb || null;
                            }

                            if (!resolvedConnId) {
                              showToast("请先选择数据库连接");
                              return;
                            }
                            const connObj = findConn(resolvedConnId);
                            const connName = connObj ? connObj.name : resolvedConnId;
                            const isWrite = /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql);

                            // 二次弹窗确认，避免误触
                            const confirmed = await new Promise<boolean>((resolve) => {
                              setChatSqlConfirm({
                                sql,
                                connId: resolvedConnId,
                                db: resolvedDb,
                                connName,
                                isWrite,
                                resolve,
                              });
                            });
                            if (!confirmed) return;

                            if (isWrite) {
                              await execChatWriteSql(resolvedConnId, resolvedDb, sql);
                            } else {
                              await runSqlExplicit(resolvedConnId, sql, resolvedDb);
                              setResultCollapsed(false);
                            }
                          }}
                        />
                      )}
                    </div>
                    {m.role === "assistant" && "dbBinding" in m && m.dbBinding && (
                      <button
                        type="button"
                        className="msg-db-chip"
                        title={
                          "本条回复使用的数据库上下文 · 点击将 Chat 切换到该库 · 从本条消息导入 SQL 会直接定位到此库"
                        }
                        onClick={() => {
                          setChatConnId(m.dbBinding!.conn_id);
                          setChatDb(m.dbBinding!.db);
                          showToast(
                            `已切换到【${findConn(m.dbBinding!.conn_id)?.name ?? "未知连接"} · ${m.dbBinding!.db || "默认库"}】`,
                          );
                        }}
                      >
                        <span className="ref-chip-kind db">DB</span>
                        <span className="msg-db-conn">
                          {findConn(m.dbBinding.conn_id)?.name ?? "未知连接"}
                        </span>
                        <span className="msg-db-dot">·</span>
                        <span className="msg-db-name">{m.dbBinding.db || "默认库"}</span>
                      </button>
                    )}
                    {m.role === "assistant" && "usage" in m && m.usage && m.usage.total_tokens > 0 && (
                      <div className="msg-usage-strip" title="Token 消耗明细">
                        <span className="msg-usage-icon">⚡</span>
                        <span className="msg-usage-item">
                          输入 <span className="msg-usage-val">{fmtNum(m.usage.prompt_tokens)}</span>
                        </span>
                        <span className="msg-usage-dot">·</span>
                        <span className="msg-usage-item">
                          输出 <span className="msg-usage-val">{fmtNum(m.usage.completion_tokens)}</span>
                        </span>
                        <span className="msg-usage-dot">·</span>
                        <span className="msg-usage-item">
                          缓存 <span className="msg-usage-val">{fmtNum(m.usage.cached_tokens ?? 0)}</span>
                        </span>
                        <span className="msg-usage-dot">·</span>
                        <span className="msg-usage-total">
                          总计 <span className="msg-usage-val">{fmtNum(m.usage.total_tokens)}</span>
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            ),
          )}
          <div ref={chatEndRef} />
        </div>
        {/* Unified "本轮引用" tray — renders a single rounded container
         * only when at least one of the four reference types is present.
         * The 4 categories (database / file attachment / SQL statement /
         * cross-conversation mention) share the same chip visual so the
         * user sees them as one "what I'm sending" group, not four
         * independent blocks. Type colour cue lives in a small left-edge
         * tag so each chip is still scannable. */}
        {(activeAssistant !== null ||
          chatConnId ||
          chatDb ||
          chatAttachments.length > 0 ||
          pendingRefs.length > 0 ||
          pendingConvRefs.length > 0) && (
          <div className="refs-tray" aria-label="本轮引用">
            {/* 数据助手 Chip */}
            {activeAssistant && (
              <span
                className="ref-chip ast-chip"
                style={{ borderColor: "rgba(121, 82, 214, 0.4)", background: "rgba(121, 82, 214, 0.08)" }}
                title={`数据助手: ${activeAssistant.name}\n${activeAssistant.description || ""}\n点击前往助手设置`}
                onClick={() => {
                  editAssistant(activeAssistant);
                  setSettingsTab("assistant");
                  setSettingsOpen(true);
                }}
              >
                <span className="ref-chip-kind ast" style={{ background: "#7952d6", color: "#fff", fontWeight: "bold" }}>
                  {activeAssistant.avatar || "🤖"}
                </span>
                <span className="ref-conn" style={{ fontWeight: 600, maxWidth: "120px" }}>{activeAssistant.name}</span>
                {activeAssistant.bound_databases && activeAssistant.bound_databases.length > 0 && (
                  <>
                    <span className="ref-sep">·</span>
                    <span className="ref-db" style={{ maxWidth: "110px", color: "#93c5fd" }}>
                      {activeAssistant.bound_databases.length === 1
                        ? `${activeAssistant.bound_databases[0].database || allConns.find((x) => x.id === activeAssistant.bound_databases[0].conn_id)?.name || "默认库"}`
                        : `${activeAssistant.bound_databases.length}库`}
                    </span>
                  </>
                )}
                {activeAssistant.bound_knowledge_base_ids.length > 0 && (
                  <>
                    <span className="ref-sep">·</span>
                    <span className="ref-scope">📚 {activeAssistant.bound_knowledge_base_ids.length}</span>
                  </>
                )}
                <button
                  type="button"
                  className="ref-chip-x"
                  title="移除数据助手"
                  onClick={(e) => {
                    e.stopPropagation();
                    setActiveAssistant(null);
                  }}
                >
                  ×
                </button>
              </span>
            )}
            {/* Database chip — 当未激活助手或助手未绑定具体库时，才展示全局会话的连接/库 */}
            {(!activeAssistant || !activeAssistant.bound_databases || activeAssistant.bound_databases.length === 0) && (chatConnId || chatDb) && (
              <span className="ref-chip" title="当前 Chat 会话绑定的连接 / 库（持续生效）">
                <span className="ref-chip-kind db">DB</span>
                <Icon name="cylinder" size={11} />
                <span className="ref-conn">
                  {chatConnId ? findConn(chatConnId)?.name ?? "未知连接" : "无连接"}
                </span>
                <span className="ref-sep">·</span>
                <span className="ref-db">{chatDb ?? "默认库"}</span>
                <button
                  type="button"
                  className="ref-chip-x"
                  title="解绑此数据库连接"
                  onClick={() => {
                    setChatConnId(null);
                    setChatDb(null);
                  }}
                >
                  ×
                </button>
              </span>
            )}
            {/* Attachment chips — plain text files attached via the +
             * menu. Prepended to the user message on send, cleared
             * after (same lifecycle as the other reference types). */}
            {chatAttachments.map((a) => (
              <span
                key={a.id}
                className="ref-chip"
                title={`${a.name} · ${(a.size / 1024).toFixed(1)} KB`}
              >
                <span className="ref-chip-kind file">FILE</span>
                <Icon name="file" size={11} />
                <span className="ref-name">{a.name}</span>
                <span className="ref-size">{(a.size / 1024).toFixed(1)}K</span>
                <button
                  type="button"
                  className="ref-chip-x"
                  title="移除附件"
                  onClick={() =>
                    setChatAttachments((prev) => prev.filter((x) => x.id !== a.id))
                  }
                >
                  ×
                </button>
              </span>
            ))}
            {/* SQL refs (existing) — re-skinned to share the unified chip
             * visual; mismatch warning still kept on the chip itself. */}
            {pendingRefs.map((r, i) => {
              const l = refLabel(r);
              const mismatch = r.conn_id !== selId;
              return (
                <span
                  key={`sql-${i}`}
                  className={"ref-chip" + (mismatch ? " mismatch" : "")}
                  title={
                    (mismatch
                      ? "该 SQL 来自另一个连接，AI 会按引用标注的连接处理\n"
                      : "") + "点击查看完整 SQL"
                  }
                >
                  <span className="ref-chip-kind sql">SQL</span>
                  <button
                    type="button"
                    className="ref-chip-main"
                    onClick={() => setRefView(r)}
                  >
                    <span className="ref-icon">{l.icon}</span>
                    <span className="ref-conn">{l.name}</span>
                    <span className="ref-sep">·</span>
                    <span className="ref-db">{l.db}</span>
                    <span className="ref-scope">{l.scope}</span>
                    <span className="ref-sql">{refPreview(r.sql)}</span>
                  </button>
                  <button
                    type="button"
                    className="ref-chip-x"
                    title="移除引用"
                    onClick={() =>
                      setPendingRefs((prev) => prev.filter((_, j) => j !== i))
                    }
                  >
                    ×
                  </button>
                </span>
              );
            })}
            {/* Conversation refs (existing) — same unified chip visual. */}
            {pendingConvRefs.map((r, i) => (
              <span
                key={`conv-${i}`}
                className="ref-chip"
                title={r.preview}
                onClick={() =>
                  pickConvRef(
                    convs.find((c) => c.id === r.conv_id) ?? {
                      id: r.conv_id,
                      title: r.title,
                      conn_id: null,
                      conn_name: null,
                      created: 0,
                      updated: 0,
                      pinned: false,
                      last_preview: "",
                      msg_count: 0,
                    },
                    r.scope === "message",
                  )
                }
              >
                <span className="ref-chip-kind conv">@</span>
                <span className="convref-title" style={{ maxWidth: 120 }}>{r.title}</span>
                <span
                  className={
                    "convref-scope " + (r.scope === "session" ? "whole" : "single")
                  }
                >
                  {r.scope === "session" ? "整段" : "单条"}
                </span>
                <button
                  type="button"
                  className="ref-chip-x"
                  title="移除引用"
                  onClick={(e) => {
                    e.stopPropagation();
                    dropConvRef(i);
                  }}
                >
                  ×
                </button>
              </span>
            ))}
            {/* 清空所有引用按钮 */}
            <button
              type="button"
              className="refs-tray-clear"
              title="清空所有引用"
              aria-label="清空所有引用"
              onClick={() => {
                setActiveAssistant(null);
                setChatConnId(null);
                setChatDb(null);
                setChatAttachments([]);
                setPendingRefs([]);
                setPendingConvRefs([]);
              }}
            >
              <Icon name="trash" size={10} />
              <span>清空</span>
            </button>
          </div>
        )}
        <div className="chat-composer">
          {/* @-mention picker: floats above the composer, filtered by what was
              typed after "@". Enter picks the highlighted conversation (whole
              tail); clicking an item opens the message drill-down instead. */}
          {atOpen && (
            <div className="at-pop">
              {atCombined.length > 0 ? (
                atCombined.map((cand, i) => {
                  const isAst = cand.kind === "assistant";
                  const a = isAst ? cand.item : null;
                  const c = !isAst ? cand.item : null;
                  return (
                    <div
                      key={cand.kind + "-" + (a ? a.id : c?.id)}
                      className={"at-item" + (i === atIdx ? " active" : "")}
                      onMouseEnter={() => setAtIdx(i)}
                      onClick={() => {
                        if (a) {
                          setActiveAssistant(a);
                        } else if (c) {
                          pickConvRef(c, true);
                        }
                        const ta = document.getElementById("chat-input") as HTMLTextAreaElement | null;
                        if (ta) {
                          const m = /(?:^|\s)@[^\s@]*$/.exec(ta.value);
                          if (m) ta.value = ta.value.slice(0, m.index);
                        }
                        setAtOpen(false);
                        setAtFilter("");
                      }}
                    >
                      <span className="at-title">
                        {isAst ? `${a?.avatar || "🤖"} ${a?.name}` : `💬 ${c?.title}`}
                      </span>
                      <span className="at-sub">
                        {isAst
                          ? (a?.description
                              ? a.description
                              : a?.bound_databases && a.bound_databases.length > 0
                                ? `绑定 ${a.bound_databases.length} 个库`
                                : "继承会话库")
                          : `${c?.conn_name ?? "全部"} · ${relTime(c?.updated ?? 0)}`}
                      </span>
                    </div>
                  );
                })
              ) : (
                <div className="at-empty">暂无匹配的数据助手或历史会话</div>
              )}
            </div>
          )}
          {convMsgPick && (
            <div className="conv-msg-pop">
              <div className="conv-msg-head">
                <span className="conv-msg-name">{convMsgPick.title}</span>
                <span className="conv-msg-hint">选择引用哪条消息</span>
                <button
                  type="button"
                  className="conv-msg-whole"
                  title="引用整段对话（最近 8 条）"
                  onClick={() => pickConvRef(convMsgPick, true)}
                >
                  整段对话
                </button>
                <button
                  type="button"
                  className="ref-chip-x"
                  title="取消"
                  onClick={() => setConvMsgPick(null)}
                >
                  ×
                </button>
              </div>
              <div className="conv-msg-list">
                {convMsgList.map((m, i) => (
                  <div
                    key={m.id ?? i}
                    className="conv-msg-item"
                    onClick={() => pickMsgRef(convMsgPick, m)}
                  >
                    <span className={"conv-msg-role " + m.role}>{m.role}</span>
                    <span className="conv-msg-text">
                      {(splitThinkContent(m.content || "").content || m.content || "").slice(0, 80) || "…"}
                    </span>
                  </div>
                ))}
                {convMsgList.length === 0 && (
                  <div className="dim conv-msg-empty">加载中…</div>
                )}
              </div>
            </div>
          )}
          {/* 仅在未激活助手且无挂载引用时展示通用快捷提问胶囊，避免过多元素层叠挤压输入区 */}
          {!activeAssistant && pendingRefs.length === 0 && pendingConvRefs.length === 0 && (
            <div className="prompt-pills-bar">
              {[
                { icon: "⚡", label: "慢查询诊断", prompt: "请帮我分析这段 SQL 的执行计划与潜在性能瓶颈，并给出具体的索引与改写优化建议。" },
                { icon: "📊", label: "数据统计总览", prompt: "请帮我统计当前数据库中核心业务表的记录行数、数据体量与重要字段分布。" },
                { icon: "🔍", label: "缺失索引排查", prompt: "请检查当前业务表的索引覆盖情况，指出是否存在全表扫描隐患或需要补充的复合索引。" },
                { icon: "📝", label: "生成字典文档", prompt: "请根据当前表结构、字段类型与注释，生成一份结构清晰规范的 Markdown 数据字典文档。" },
              ].map((item, idx) => (
                <button
                  key={idx}
                  type="button"
                  className="prompt-pill"
                  title={`点击填入提示词：${item.prompt}`}
                  onClick={() => {
                    const input = document.getElementById("chat-input") as HTMLTextAreaElement | null;
                    if (!input) return;
                    const current = input.value.trim();
                    const next = current ? `${current}\n${item.prompt}` : item.prompt;
                    input.value = next;
                    input.focus();
                    input.setSelectionRange(next.length, next.length);
                    input.style.height = "auto";
                    input.style.height = Math.min(input.scrollHeight, 180) + "px";
                  }}
                >
                  <span>{item.icon}</span>
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          )}
          <div className="chat-composer-input">
            <textarea
              id="chat-input"
              placeholder={
                pendingRefs.length > 0 || pendingConvRefs.length > 0
                  ? "就引用的内容提问，输入 @ 可引用其他会话"
                  : "问点什么，输入 @ 可引用其他会话，例如：统计 users 表行数"
              }
              disabled={streaming}
              onInput={onChatInput}
              onChange={onChatInput}
              onKeyDown={onChatKeyDown}
            />
          </div>
          <div className="chat-toolbar">
            <button
              className="composer-plus"
              aria-haspopup="menu"
              aria-expanded={plusOpen}
              title="添加引用 / 选库 / 附加文件"
              onClick={() => setPlusOpen((v) => !v)}
            >
              <Icon name="plus" size={14} />
            </button>
            {plusOpen && (
              <div className="composer-plus-menu" ref={plusMenuRef} role="menu">
                <button
                  className="composer-plus-item"
                  onClick={() => {
                    setPlusOpen(false);
                    attachSqlRef("statement");
                  }}
                >
                  <span className="composer-plus-item-title">💬 引用单条 / 选中 SQL</span>
                  <span className="composer-plus-item-sub">将编辑器单条或选中的 SQL 及数据库带入 Chat</span>
                </button>
                <button
                  className="composer-plus-item"
                  onClick={() => {
                    setPlusOpen(false);
                    attachSqlRef("full");
                  }}
                >
                  <span className="composer-plus-item-title">💬 引用整个查询 SQL</span>
                  <span className="composer-plus-item-sub">将编辑器全部 SQL 及数据库带入 Chat</span>
                </button>
                <button
                  className="composer-plus-item"
                  onClick={() => {
                    setPlusOpen(false);
                    triggerAtPicker();
                  }}
                >
                  <span className="composer-plus-item-title">🤖 @ 数据助手 / 引用会话</span>
                  <span className="composer-plus-item-sub">输入 @ 唤出专属业务助手或引用历史会话</span>
                </button>
                <button
                  className="composer-plus-item"
                  onClick={() => {
                    setPlusOpen(false);
                    setSettingsTab("assistant");
                    setSettingsOpen(true);
                  }}
                >
                  <span className="composer-plus-item-title">⚙️ 数据助手管理</span>
                  <span className="composer-plus-item-sub">创建、编辑专属数据助手并绑定多库/知识库</span>
                </button>
                <button
                  className="composer-plus-item"
                  onClick={() => {
                    setPlusOpen(false);
                    // Open the same db picker but route the selection
                    // to the chat's own conn/db state — NOT the SQL
                    // tab. The original behaviour made the SQL tab's
                    // title / status bar jump every time the user
                    // picked something from here, which is misleading
                    // since the chat's LLM context actually came from
                    // `selId`, not the SQL tab.
                    openDbPicker(onChatConnChange);
                  }}
                  disabled={!selId}
                >
                  <span className="composer-plus-item-title">选择数据库</span>
                  <span className="composer-plus-item-sub">切到当前连接的另一个库</span>
                </button>
                <button
                  className="composer-plus-item"
                  onClick={() => {
                    setPlusOpen(false);
                    setDbMemoryOpen(true);
                  }}
                >
                  <span className="composer-plus-item-title">🧠 数据库记忆管理</span>
                  <span className="composer-plus-item-sub">查看与纠正当前库的业务规则与记忆</span>
                </button>
                <button
                  className="composer-plus-item"
                  onClick={async () => {
                    setPlusOpen(false);
                    try {
                      const selected = await open({
                        multiple: true,
                        directory: false,
                        filters: [
                          {
                            name: "文本文件",
                            extensions: ["md", "txt", "json", "csv", "log", "tsv", "yaml", "yml", "xml"],
                          },
                        ],
                      });
                      if (!selected) return;
                      const paths = Array.isArray(selected) ? selected : [selected];
                      // Cap per-file size to keep the message payload sane.
                      // 200KB is a reasonable ceiling — a Markdown doc or
                      // JSON dump of that size is ~50k tokens which is still
                      // well within most model context windows. Larger files
                      // would be better served by the KB loader.
                      const MAX_BYTES = 200 * 1024;
                      for (const p of paths) {
                        try {
                          const content = await readTextFile(p);
                          if (content.length > MAX_BYTES) {
                            showToast?.(
                              `${p} 太大 (${(content.length / 1024).toFixed(0)}KB)，已跳过；建议 ≤ 200KB`
                            );
                            continue;
                          }
                          const name = p.split(/[\\/]/).pop() ?? p;
                          setChatAttachments((prev) => [
                            ...prev,
                            {
                              id:
                                (typeof crypto !== "undefined" &&
                                  "randomUUID" in crypto
                                  ? crypto.randomUUID()
                                  : `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
                              name,
                              content,
                              size: content.length,
                            },
                          ]);
                        } catch (e) {
                          showToast?.(`读 ${p} 失败: ${String(e)}`);
                        }
                      }
                    } catch (e) {
                      showToast?.("选文件失败: " + String(e));
                    }
                  }}
                >
                  <span className="composer-plus-item-title">附加文件</span>
                  <span className="composer-plus-item-sub">.md / .txt / .json / .csv 等</span>
                </button>
              </div>
            )}
            <div className="chat-toolbar-spacer" />
            <div className="model-anchor" ref={modelMenuRef}>
              <button
                className="composer-model"
                aria-haspopup="menu"
                aria-expanded={modelOpen}
                title={currentModelLabel()}
                onClick={() => setModelOpen((v) => !v)}
              >
                <span className="composer-model-name">{currentModelLabel()}</span>
                <span className="composer-caret" aria-hidden="true">▾</span>
              </button>
              {modelOpen && (
                <ul className="composer-model-menu" role="menu" ref={modelMenuListRef}>
                  {vendorProfiles.length === 0 && (
                    <li className="composer-model-empty">
                      还没配置模型 — 去「设置 → 模型」添加
                    </li>
                  )}
                  {vendorProfiles.length > 0 && (
                    <li className="composer-model-section">我的供应商</li>
                  )}
                  {vendorProfiles.flatMap((p) =>
                    p.models.length === 0
                      ? [
                          <li
                            key={"p:" + p.id + ":bare"}
                            className="composer-model-item composer-model-bare"
                            role="menuitem"
                            onClick={() => setModelOpen(false)}
                          >
                            <span className="composer-model-item-name" title={p.name}>{p.name}</span>
                            <span className="composer-model-item-vendor">该供应商还没有 model，去设置添加</span>
                          </li>,
                        ]
                      : p.models.map((m) => {
                          const active = p.id === llmCfg?.vendor && m.name === llmCfg?.model;
                          return (
                            <li
                              key={"p:" + p.id + ":" + m.name}
                              className={"composer-model-item" + (active ? " active" : "")}
                              role="menuitem"
                              onClick={async () => {
                                setModelOpen(false);
                                try {
                                  await api.applyModelAlias(p.id, m.name);
                                  setLlmCfg(await api.getLlmConfig());
                                  // `status` is a separate cache that
                                  // drives other UI bits (header bar,
                                  // tooltip copy); keep it in sync with
                                  // the new LlmConfig so future reads
                                  // don't see the stale value.
                                  try {
                                    setStatus(await api.getStatus());
                                  } catch {
                                    /* best-effort */
                                  }
                                  showToast?.("已切到 " + p.name + " · " + m.name);
                                } catch (e) {
                                  showToast?.("切换失败: " + String(e));
                                }
                              }}
                            >
                              <span className="composer-model-item-name" title={m.name}>{m.name}</span>
                              <span className="composer-model-item-vendor">{p.name} · {p.api_format}</span>
                            </li>
                          );
                        })
                  )}
                  {/* Presets are intentionally NOT shown here. They live
                   * in `src/config.rs` as quick-select templates for the
                   * "添加供应商" form's [预设] button (they auto-fill
                   * name + base_url when the user picks one) — they are
                   * NOT pre-wired LLM endpoints and cannot be used
                   * directly. Showing them in the composer dropdown made
                   * it look like they were selectable models, which they
                   * aren't. */}
                  <li
                    className="composer-model-item composer-model-manage"
                    role="menuitem"
                    onClick={() => {
                      setModelOpen(false);
                      // Jump straight to the 模型 tab (the parent
                      // `openSettings` re-loads the latest vendor /
                      // preset data and lands on that tab by default).
                      void openSettings();
                    }}
                  >
                    <span>管理供应商…</span>
                    <span className="composer-model-item-sub">在「设置 → 模型」配置</span>
                  </li>
                </ul>
              )}
            </div>
            {streaming ? (
              <button className="danger composer-send" onClick={stopChat} title="停止本轮">
                停止
              </button>
            ) : (
              <button
                className="primary composer-send"
                onClick={sendChat}
                // Simple: enable whenever the user has picked a
                // model. Don't gate on LlmConfig.enabled() / api_key
                // presence — if the key is missing the backend will
                // 401 and the error surfaces in the chat; better
                // than a mysteriously-grayed button that forces a
                // re-pick dance after every settings edit.
                disabled={streaming || !llmCfg?.model}
                title={
                  streaming
                    ? "正在发送..."
                    : llmCfg?.model
                      ? "发送 (Enter / Cmd+Enter)"
                      : "请先在右上角选一个 model"
                }
              >
                发送
              </button>
            )}
          </div>
          </div>
        </div>
        </div>
        </section>
      ) : (
        <div className="chat-rail">
          <button
            className="rail-btn"
            title="展开 Chat"
            onClick={() => {
              setChatOpen(true);
              localStorage.setItem("cq_chat_open", "1");
            }}
          >
            💬
          </button>
        </div>
      )}

      {form.open && (
        <div className="modal-mask">
          <div className="modal conn-modal">
            <h3>{form.editing ? "编辑连接" : "新增连接"}</h3>

            {/* Tab navigation: 基础 / SSL / SSH (#4, #5) */}
            <div className="conn-tabs">
              <button
                type="button"
                className={"conn-tab" + (formTab === "basic" ? " active" : "")}
                onClick={() => setFormTab("basic")}
              >
                🔌 基础
              </button>
              <button
                type="button"
                className={"conn-tab" + (formTab === "ssl" ? " active" : "")}
                onClick={() => setFormTab("ssl")}
              >
                🔒 SSL / TLS
              </button>
              <button
                type="button"
                className={"conn-tab" + (formTab === "ssh" ? " active" : "")}
                onClick={() => setFormTab("ssh")}
              >
                🖥 SSH 隧道
              </button>
            </div>

            <div className="conn-tab-body">
              {formTab === "basic" && (
                <>
                  <label>
                    名称
                    <input
                      value={form.cfg.name}
                      onChange={(e) =>
                        setForm({ ...form, cfg: { ...form.cfg, name: e.target.value } })
                      }
                    />
                  </label>
                  <DropdownSelect
                    label="类型"
                    value={form.cfg.db_type}
                    options={[
                      { value: "mysql", label: "mysql" },
                      { value: "redis", label: "redis" },
                    ]}
                    disabled={form.lockDbType}
                    onChange={(v) => {
                      const port = v === "redis" ? 6379 : 3306;
                      // 跨引擎类型切换时自动重置分组，防止 MySQL/Redis 串组
                      const currentGid = form.cfg.group_id;
                      const gType = currentGid ? envTypeOfGroup(currentGid) : undefined;
                      const newGroupId = gType && gType !== v ? null : currentGid;
                      setForm({
                        ...form,
                        cfg: { ...form.cfg, db_type: v, port, group_id: newGroupId },
                      });
                    }}
                  />
                  {form.lockDbType && (
                    <span className="conn-type-lock">
                      🔒 跟随所属环境（{form.cfg.db_type === "redis" ? "redis" : "mysql"}）
                    </span>
                  )}
                  <div className="form-row">
                    <label>
                      主机
                      <input
                        value={form.cfg.host}
                        onChange={(e) =>
                          setForm({ ...form, cfg: { ...form.cfg, host: e.target.value } })
                        }
                      />
                    </label>
                    <label>
                      端口
                      <input
                        type="number"
                        value={form.cfg.port}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            cfg: { ...form.cfg, port: Number(e.target.value) },
                          })
                        }
                      />
                    </label>
                  </div>
                  <div className="form-row">
                    <label>
                      用户
                      <input
                        value={form.cfg.user}
                        onChange={(e) =>
                          setForm({ ...form, cfg: { ...form.cfg, user: e.target.value } })
                        }
                      />
                    </label>
                    <label>
                      密码
                      <input
                        type="password"
                        value={form.cfg.password}
                        placeholder={form.editing ? "(留空保持不变)" : ""}
                        onChange={(e) =>
                          setForm({ ...form, cfg: { ...form.cfg, password: e.target.value } })
                        }
                      />
                    </label>
                  </div>
                  <div className="form-row">
                    <label>
                      数据库
                      <input
                        value={form.cfg.database}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            cfg: { ...form.cfg, database: e.target.value },
                          })
                        }
                      />
                    </label>
                    <DropdownSelect
                      label="分组"
                      value={form.cfg.group_id ?? ""}
                      options={[
                        { value: "", label: "（不分组）" },
                        ...tree.environments
                          .filter((e) => {
                            if (e.id === "__ungrouped") return false;
                            // 严格按当前连接的 db_type 过滤环境分组，防止 MySQL 和 Redis 串组
                            const currentType = form.cfg.db_type || "mysql";
                            const envType = e.db_type || "mysql";
                            return envType === currentType;
                          })
                          .flatMap((e) =>
                            e.groups.map((g) => ({
                              value: g.id,
                              label: `[${(e.db_type || "mysql").toUpperCase()}] ${e.name} / ${g.name || "(未命名)"}`,
                            }))
                          ),
                      ]}
                      onChange={(v) => {
                        const gid = v || null;
                        setForm({
                          ...form,
                          cfg: { ...form.cfg, group_id: gid },
                        });
                      }}
                    />
                  </div>
                </>
              )}

              {formTab === "ssl" && (
                <div className="form-section in-tab">
                  <div className="form-section-title">SSL / TLS 加密</div>
                  <DropdownSelect
                    label="模式"
                    value={form.cfg.ssl_mode}
                    options={[
                      { value: "", label: "（不使用）" },
                      { value: "preferred", label: "preferred" },
                      { value: "required", label: "required" },
                      { value: "verify_ca", label: "verify_ca" },
                      { value: "verify_identity", label: "verify_identity" },
                    ]}
                    onChange={(v) =>
                      setForm({ ...form, cfg: { ...form.cfg, ssl_mode: v } })
                    }
                  />
                  <div className="form-row">
                    <label>
                      CA 证书
                      <div className="input-with-btn">
                        <input
                          value={form.cfg.ssl_ca}
                          placeholder="PEM 文本或路径，可选"
                          onChange={(e) =>
                            setForm({ ...form, cfg: { ...form.cfg, ssl_ca: e.target.value } })
                          }
                        />
                        <CertPickButton
                          accept=".pem,.crt,.cer,.ca,.key,.txt"
                          onPick={(t) =>
                            setForm({ ...form, cfg: { ...form.cfg, ssl_ca: t } })
                          }
                        />
                      </div>
                    </label>
                    <label>
                      客户端证书
                      <div className="input-with-btn">
                        <input
                          value={form.cfg.client_cert}
                          placeholder="PEM 文本或路径，可选"
                          onChange={(e) =>
                            setForm({ ...form, cfg: { ...form.cfg, client_cert: e.target.value } })
                          }
                        />
                        <CertPickButton
                          accept=".pem,.crt,.cer,.ca,.key,.txt"
                          onPick={(t) =>
                            setForm({ ...form, cfg: { ...form.cfg, client_cert: t } })
                          }
                        />
                      </div>
                    </label>
                  </div>
                  <label>
                    客户端私钥
                    <div className="input-with-btn">
                      <input
                        value={form.cfg.client_key}
                        placeholder="PEM 文本或路径，可选"
                        onChange={(e) =>
                          setForm({ ...form, cfg: { ...form.cfg, client_key: e.target.value } })
                        }
                      />
                      <CertPickButton
                        accept=".pem,.key,.txt"
                        onPick={(t) =>
                          setForm({ ...form, cfg: { ...form.cfg, client_key: t } })
                        }
                      />
                    </div>
                  </label>
                </div>
              )}

              {formTab === "ssh" && (
                <div className="form-section in-tab">
                  <div className="form-section-title">SSH 隧道（跳板机，可选）</div>
                  <div className="form-row">
                    <label>
                      跳板机主机
                      <input
                        value={form.cfg.ssh_host}
                        placeholder="留空表示直连"
                        onChange={(e) =>
                          setForm({ ...form, cfg: { ...form.cfg, ssh_host: e.target.value } })
                        }
                      />
                    </label>
                    <label>
                      跳板机端口
                      <input
                        type="number"
                        value={form.cfg.ssh_port}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            cfg: { ...form.cfg, ssh_port: Number(e.target.value) },
                          })
                        }
                      />
                    </label>
                  </div>
                  <label>
                    跳板机用户
                    <input
                      value={form.cfg.ssh_user}
                      onChange={(e) =>
                        setForm({ ...form, cfg: { ...form.cfg, ssh_user: e.target.value } })
                      }
                    />
                  </label>
                  <DropdownSelect
                    label="认证方式"
                    value={form.cfg.ssh_auth_kind}
                    options={[
                      { value: "password", label: "密码" },
                      { value: "private_key", label: "私钥" },
                    ]}
                    onChange={(v) =>
                      setForm({ ...form, cfg: { ...form.cfg, ssh_auth_kind: v } })
                    }
                  />
                  {form.cfg.ssh_auth_kind === "password" ? (
                    <label>
                      跳板机密码
                      <input
                        type="password"
                        value={form.cfg.ssh_password}
                        placeholder="可选"
                        onChange={(e) =>
                          setForm({ ...form, cfg: { ...form.cfg, ssh_password: e.target.value } })
                        }
                      />
                    </label>
                  ) : (
                    <label>
                      私钥（PEM 文本或文件路径）
                      <div className="input-with-btn">
                        <input
                          value={form.cfg.ssh_private_key}
                          placeholder="可选"
                          onChange={(e) =>
                            setForm({
                              ...form,
                              cfg: { ...form.cfg, ssh_private_key: e.target.value },
                            })
                          }
                        />
                        <CertPickButton
                          accept=".pem,.key,.txt,id_rsa,id_ed25519"
                          onPick={(t) =>
                            setForm({
                              ...form,
                              cfg: { ...form.cfg, ssh_private_key: t },
                            })
                          }
                        />
                      </div>
                    </label>
                  )}
                </div>
              )}
            </div>

            <div className="modal-actions">
              <button type="button" onClick={testForm} disabled={testingConn}>
                {testingConn ? "正在测试…" : "测试连接"}
              </button>
              <span className="spacer" />
              <button type="button" onClick={() => setForm({ ...form, open: false })}>取消</button>
              <button type="button" className="primary" onClick={saveForm}>
                保存
              </button>
            </div>
          </div>
        </div>
      )}

      {historyOpen && (() => {
        const kw = historySearch.trim().toLowerCase();
        const visible = history.filter((h) => {
          const isSnippet = !!h.name;
          if (historyTab === "snippet" ? !isSnippet : isSnippet) return false;
          if (historyConn && h.conn_id !== historyConn) return false;
          if (
            kw &&
            !h.sql.toLowerCase().includes(kw) &&
            !(h.db ?? "").toLowerCase().includes(kw) &&
            !(h.name ?? "").toLowerCase().includes(kw)
          )
            return false;
          return true;
        });
        return (
        <div className="modal-mask" onClick={() => setHistoryOpen(false)}>
          <div className="modal wide" onClick={(e) => e.stopPropagation()}>
            <h3>
              查询历史 / 片段
              {historyTab === "history" && (
                <span
                  className="dim"
                  style={{
                    fontSize: "var(--fs-xs)",
                    fontWeight: "normal",
                    marginLeft: 8,
                  }}
                >
                  （保留上限: {queryHistoryLimit} 条）
                </span>
              )}
            </h3>
            <div className="seg">
              <button
                className={historyTab === "history" ? "seg-on" : ""}
                onClick={() => setHistoryTab("history")}
              >
                历史
              </button>
              <button
                className={historyTab === "snippet" ? "seg-on" : ""}
                onClick={() => setHistoryTab("snippet")}
              >
                片段
              </button>
            </div>
            <div className="history-toolbar">
              <input
                className="history-search"
                placeholder="搜索 SQL 或库名…"
                value={historySearch}
                onChange={(e) => setHistorySearch(e.target.value)}
              />
              <div className="history-conn">
                <DropdownSelect
                  value={historyConn}
                  options={[
                    { value: "", label: "全部连接" },
                    ...allConns.map((c) => ({ value: c.id, label: c.name })),
                  ]}
                  onChange={(v) => setHistoryConn(v)}
                />
              </div>
            </div>
            <div className="history-list">
              {visible.length === 0 && <div className="empty">暂无记录</div>}
              {visible.map((h) => {
                const multi = !h.name && splitStatements(h.sql).length > 1;
                const versions = h.versions ?? [];
                const expanded = expandedGroups.has(h.id);
                return (
                <div key={h.id} className="history-item">
                  {h.name && <div className="history-title">{h.name}</div>}
                  <div className="history-meta">
                    {h.name ? <span className="snippet-badge">片段</span> : null}
                    {multi && (
                      <span
                        className="snippet-badge multi"
                        title="本次执行的完整多语句脚本存档"
                      >
                        多语句
                      </span>
                    )}
                    {versions.length > 0 && (
                      <button
                        className="snippet-badge multi"
                        style={{ cursor: "pointer" }}
                        onClick={() => toggleGroup(h.id)}
                        title="展开 / 收起该查询的历史版本"
                      >
                        {expanded ? "▾" : "▸"} {versions.length} 个版本
                      </button>
                    )}
                    <span>{findConn(h.conn_id ?? "")?.name ?? "—"}</span>
                    {h.db ? <span className="history-db">▦ {h.db}</span> : null}
                    <span className="history-time">{fmtTime(h.created)}</span>
                  </div>
                  <pre className="history-sql">{h.sql}</pre>
                  <div className="history-actions">
                    <button onClick={() => loadQuery(h)}>载入</button>
                    <button onClick={() => void saveSnippetFromItem(h)}>
                      {h.name ? "重命名" : "存为片段"}
                    </button>
                    <button onClick={() => void deleteQueryItem(h)}>删除</button>
                  </div>
                  {expanded &&
                    versions.map((v) => (
                      <div
                        key={v.id}
                        className="history-item"
                        style={{ marginTop: 6, opacity: 0.75 }}
                      >
                        <div className="history-meta">
                          <span className="snippet-badge">版本</span>
                          <span>{findConn(v.conn_id ?? "")?.name ?? "—"}</span>
                          {v.db ? <span className="history-db">▦ {v.db}</span> : null}
                          <span className="history-time">{fmtTime(v.created)}</span>
                        </div>
                        <pre
                          className="history-sql"
                          style={{ cursor: "pointer" }}
                          title="点击载入此版本到编辑器"
                          onClick={() => loadQuery(v)}
                        >
                          {v.sql}
                        </pre>
                      </div>
                    ))}
                </div>
                );
              })}
            </div>
            <div className="modal-actions">
              <span className="spacer" />
              <button onClick={() => setHistoryOpen(false)}>关闭</button>
            </div>
          </div>
        </div>
        );
      })()}

      {auditOpen && (
        <div className="modal-mask" onClick={() => setAuditOpen(false)}>
          <div className="modal wide" onClick={(e) => e.stopPropagation()}>
            <h3>写操作审计日志</h3>
            <p className="hint">
              所有写语句都会留痕（AI 与手动）：手动执行、AI 批准、拒绝、超时、直接阻断（DDL /
              破坏性语句）。只读查询不记录。最近 200 条，新的在前。
            </p>
            <div className="audit-list">
              {auditRows.length === 0 && <div className="empty">暂无记录</div>}
              {auditRows.map(([conn, db, sql, decision, result, ts], i) => (
                <div key={i} className="audit-item">
                  <div className="audit-meta">
                    <span className={"audit-tag audit-" + decision}>
                      {auditLabel(decision)}
                    </span>
                    <span>{conn}</span>
                    {db ? <span className="history-db">▦ {db}</span> : null}
                    <span className="history-time">{fmtTime(ts)}</span>
                  </div>
                  <pre className="history-sql">{sql}</pre>
                  {/* 执行结果状态条 */}
                  <div className="audit-result-bar">
                    <span className="audit-result-label">执行结果：</span>
                    {result ? (
                      <span className={"audit-result-val " + (result.includes("失败") || result.includes("错误") ? "err" : result.includes("拒绝") || result.includes("拦截") || result.includes("超时") ? "warn" : "ok")}>
                        {result.includes("影响") || result.includes("成功") ? "✓ " : ""}{result}
                      </span>
                    ) : (
                      <span className="audit-result-val dim">
                        {decision === "manual" || decision === "write-approved" ? "✓ 执行完成" : "未执行"}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
            <div className="modal-actions">
              <span className="spacer" />
              <button onClick={() => setAuditOpen(false)}>关闭</button>
            </div>
          </div>
        </div>
      )}

      {settingsOpen && (
        <div
          className="modal-mask"
          onClick={() => {
            // Force-save any in-progress edits before the modal
            // unmounts, so things like the api_key (which auto-saves
            // on onBlur) don't get lost when the user closes the
            // modal by clicking outside. The function no-ops for
            // create-mode (`editingVendor === null`) and for drafts
            // that haven't actually changed.
            void autoSaveVendor();
            setSettingsOpen(false);
          }}
        >
          <div
            className={
              "modal settings-modal" +
              (settingsTab === "kb" ||
              settingsTab === "assistant" ||
              settingsTab === "memory" ||
              settingsTab === "scripts"
                ? " kb-wide settings-modal-wide"
                : "")
            }
            onClick={(e) => e.stopPropagation()}
          >
            <div className="settings-nav">
              <div className="settings-nav-title">设置</div>
              <button
                className={"nav-item" + (settingsTab === "model" ? " active" : "")}
                onClick={() => setSettingsTab("model")}
              >
                <span className="nav-item-icon">✨</span>
                <span>模型设置</span>
              </button>
              <button
                className={"nav-item" + (settingsTab === "key" ? " active" : "")}
                onClick={() => setSettingsTab("key")}
              >
                <span className="nav-item-icon">🔐</span>
                <span>连接加密</span>
              </button>
              <button
                className={"nav-item" + (settingsTab === "sync" ? " active" : "")}
                onClick={() => setSettingsTab("sync")}
              >
                <span className="nav-item-icon">🔄</span>
                <span>同步设置</span>
              </button>
              <button
                className={"nav-item" + (settingsTab === "general" ? " active" : "")}
                onClick={() => setSettingsTab("general")}
              >
                <span className="nav-item-icon">⚙️</span>
                <span>通用设置</span>
              </button>
              <button
                className={"nav-item" + (settingsTab === "kb" ? " active" : "")}
                onClick={() => setSettingsTab("kb")}
              >
                <span className="nav-item-icon">📚</span>
                <span>知识库</span>
              </button>
              <button
                className={"nav-item" + (settingsTab === "assistant" ? " active" : "")}
                onClick={() => setSettingsTab("assistant")}
              >
                <span className="nav-item-icon">🤖</span>
                <span>数据助手</span>
              </button>
              <button
                type="button"
                className={"nav-item" + (settingsTab === "memory" ? " active" : "")}
                onClick={() => setSettingsTab("memory")}
              >
                <span className="nav-item-icon">🧠</span>
                <span>记忆管理</span>
              </button>
              <button
                type="button"
                className={"nav-item" + (settingsTab === "scripts" ? " active" : "")}
                onClick={() => setSettingsTab("scripts")}
              >
                <span className="nav-item-icon">⚡</span>
                <span>自动化脚本</span>
              </button>
            </div>

            <div className={"settings-content" + (settingsTab === "kb" || settingsTab === "assistant" || settingsTab === "memory" || settingsTab === "scripts" ? " kb-content-flush" : "")}>
              {/* --- 模块一：模型设置（LLM） --- */}
              {settingsTab === "model" && (
                <div className="settings-page">
                  <h3>供应商列表</h3>
                  <div className="dim" style={{ fontSize: "var(--fs-xs)", marginBottom: 12 }}>
                    左侧选供应商，右侧编辑。点 + 添加新供应商；composer 里的「我的供应商」段会同步出现。
                  </div>

                  {/* Vendor profiles — the single source of truth for
                   * model configuration. The list on the left is the
                   * "vendor manager"; the form on the right edits the
                   * selected one (or a new one when "+ 添加供应商" is active). */}
                  <div className="settings-group">

                    <div className="vendor-profiles">
                      <ul className="vendor-list">
                        {vendorProfiles.map((p) => {
                          const isEditing = editingVendor === p.id;
                          return (
                            <li
                              key={p.id}
                              className={"vendor-list-item" + (isEditing ? " editing" : "")}
                              onClick={() => {
                                userWantsCreate.current = false;
                                setPresetMenuOpen(false);
                                setEditingVendor(p.id);
                                setVendorDraft({
                                  name: p.name,
                                  base_url: p.base_url,
                                  api_key: "",
                                  api_format: (p.api_format as "openai" | "anthropic") || "openai",
                                  models: p.models.map((m) => ({ name: m.name })),
                                  newModel: "",
                                });
                              }}
                            >
                              <span className={"vendor-dot " + (p.enabled ? "ok" : "off")} />
                              <span className="vendor-list-name">{p.name}</span>
                              <span className="vendor-list-meta">
                                {p.models.length} 个 model
                              </span>
                              <button
                                type="button"
                                className="vendor-list-del"
                                title="删除该供应商"
                                aria-label={"删除供应商 " + p.name}
                                onClick={async (e) => {
                                  // Don't let the click bubble up to the
                                  // <li> (which would also re-select this
                                  // vendor just before we delete it).
                                  e.stopPropagation();
                                  if (!confirm("删除供应商「" + p.name + "」？")) return;
                                  try {
                                    await api.deleteModelAlias(p.id);
                                    setVendorProfiles(await api.listModelAliases());
                                    userWantsCreate.current = false;
                                    // If the deleted vendor was the one being edited,
                                    // clear the selection so the auto-pick effect lands
                                    // on the first remaining vendor. If it wasn't, stay
                                    // on whatever the user was looking at.
                                    if (editingVendor === p.id) setEditingVendor(null);
                                  } catch (err) {
                                    showToast("删除失败: " + String(err));
                                  }
                                }}
                              >
                                <Icon name="close" size={11} />
                              </button>
                            </li>
                          );
                        })}
                        <li
                          className={"vendor-list-item vendor-list-add" + (editingVendor === null ? " editing" : "")}
                          onClick={() => {
                            userWantsCreate.current = true;
                            setEditingVendor(null);
                            setVendorDraft({
                              name: "",
                              base_url: "https://api.openai.com/v1",
                              api_key: "",
                              api_format: "openai",
                              models: [],
                              newModel: "",
                            });
                          }}
                        >
                          <span className="vendor-list-name">+ 添加供应商</span>
                        </li>
                      </ul>
                      <div className="vendor-edit">
                        {/* The top-right X was removed — the delete affordance
                         * now lives in the LEFT list (one delete button per
                         * vendor row), which is where the user expects to
                         * find it. */}
                        <div className="vendor-edit-fields">
                          {/* The 供应商 Field + the preset popover are wrapped
                           * in a `position: relative` container so the
                           * popover anchors to the field rather than the
                           * entire settings content area (the previous
                           * sibling layout pushed the popover to the very
                           * bottom of the modal). */}
                          <div className="field-wrap">
                            {editingVendor === null ? (
                              // CREATE mode: editable name + preset shortcut
                              <Field
                                label="供应商"
                                value={vendorDraft.name}
                                placeholder="自定义名称 或 点右边选预设"
                                onChange={(v) => setVendorDraft({ ...vendorDraft, name: v })}
                                adornment={
                                  <button
                                    type="button"
                                    className="field-preset-trigger"
                                    onClick={() => setPresetMenuOpen(!presetMenuOpen)}
                                    aria-expanded={presetMenuOpen}
                                    title="从预设 vendor 模板填充"
                                  >
                                    预设
                                    <Icon name="chevron-down" size={10} style={{ marginLeft: 2 }} />
                                  </button>
                                }
                              />
                            ) : (
                              // EDIT mode: the vendor's name is its identity
                              // (used as the `id` for the API). It cannot be
                              // changed without breaking the saved config, so
                              // we render it as a read-only display.
                              <div className="field">
                                <span className="field-label">供应商</span>
                                <div className="field-display">
                                  <span className="field-display-name">{vendorDraft.name || "(无名称)"}</span>
                                  <span className="field-display-hint">名称不可修改</span>
                                </div>
                              </div>
                            )}
                            {/* Preset popover — only meaningful in CREATE mode */}
                            {editingVendor === null && presetMenuOpen && (
                              <div className="field-preset-menu">
                                {presets.length === 0 ? (
                                  <div className="dim" style={{ padding: 8, fontSize: "var(--fs-xs)" }}>
                                    暂无可用预设
                                  </div>
                                ) : (() => {
                                  const codingList = presets.filter((p) => p.category === "coding_plan");
                                  const apiList = presets.filter((p) => p.category !== "coding_plan");
                                  const pick = (p: VendorPreset) => {
                                    setVendorDraft({
                                      ...vendorDraft,
                                      name: p.label,
                                      base_url: p.base_url,
                                      api_format: (p.provider === "anthropic" ? "anthropic" : "openai"),
                                      models: [],
                                      newModel: "",
                                    });
                                    setRemoteCatalog(null);
                                    setPresetMenuOpen(false);
                                  };
                                  return (
                                    <>
                                      {codingList.length > 0 && (
                                        <>
                                          <div className="field-preset-group-title">
                                            📦 Coding Plan 专区（订阅计划）
                                          </div>
                                          {codingList.map((p) => (
                                            <button
                                              key={p.id}
                                              type="button"
                                              className="field-preset-item"
                                              onClick={() => pick(p)}
                                            >
                                              <div className="field-preset-item-header">
                                                <span className="field-preset-item-name">{p.label}</span>
                                              </div>
                                              <span className="field-preset-item-meta">
                                                {p.note || `${p.provider} · ${p.base_url}`}
                                              </span>
                                            </button>
                                          ))}
                                        </>
                                      )}
                                      {apiList.length > 0 && (
                                        <>
                                          <div
                                            className="field-preset-group-title"
                                            style={{ marginTop: codingList.length > 0 ? 8 : 0 }}
                                          >
                                            ⚡ 标准 API 模式（按量计费 / 聚合）
                                          </div>
                                          {apiList.map((p) => (
                                            <button
                                              key={p.id}
                                              type="button"
                                              className="field-preset-item"
                                              onClick={() => pick(p)}
                                            >
                                              <div className="field-preset-item-header">
                                                <span className="field-preset-item-name">{p.label}</span>
                                              </div>
                                              <span className="field-preset-item-meta">
                                                {p.note || `${p.provider} · ${p.base_url}`}
                                              </span>
                                            </button>
                                          ))}
                                        </>
                                      )}
                                    </>
                                  );
                                })()}
                              </div>
                            )}
                          </div>
                          <Field
                            label="接口地址"
                            value={vendorDraft.base_url}
                            placeholder="https://api.openai.com/v1"
                            mono
                            onChange={(v) => setVendorDraft({ ...vendorDraft, base_url: v })}
                            onBlur={editingVendor ? () => void autoSaveVendor() : undefined}
                          />
                          <Field
                            label="API 密钥"
                            type="password"
                            value={vendorDraft.api_key}
                            placeholder={
                              editingVendor && vendorProfiles.find((p) => p.id === editingVendor)?.enabled
                                ? "已保存（" + (vendorProfiles.find((p) => p.id === editingVendor)!.api_key_hint || "••••") + "），留空保持不变"
                                : "输入密钥"
                            }
                            onChange={(v) => setVendorDraft({ ...vendorDraft, api_key: v })}
                            onBlur={editingVendor ? () => void autoSaveVendor() : undefined}
                            adornment={(() => {
                              const v = editingVendor ? vendorProfiles.find((p) => p.id === editingVendor) : null;
                              if (!v) return undefined;
                              // Consider the draft too — if the user is typing a
                              // fresh key the saved `enabled` flag is still false
                              // (the persist-on-blur hasn't fired yet), so we
                              // treat "draft has any chars" as a positive
                              // signal. Empty draft + saved enabled = still
                              // configured; empty draft + saved disabled = not.
                              const hasKey = v.enabled || vendorDraft.api_key !== "";
                              return (
                                <span
                                  className={"vendor-key-state " + (hasKey ? "ok" : "off")}
                                  title={
                                    v.enabled
                                      ? vendorDraft.api_key
                                        ? "密钥待保存(失焦后落盘)"
                                        : "已配置 API Key"
                                      : "未配置 API Key（保存后可填）"
                                  }
                                >
                                  <Icon
                                    name={hasKey ? "check" : "circle"}
                                    size={12}
                                    variant={hasKey ? "stroke" : "fill"}
                                    style={{ marginRight: 4, verticalAlign: "-1px" }}
                                  />
                                  {hasKey ? "已配" : "未配"}
                                </span>
                              );
                            })()}
                          />
                          {/* 接口协议 — vertical layout (label above select)
                           * via the Field component's `children` slot. The
                           * native select arrow is hidden via `appearance: none`
                           * and replaced by a CSS background-image chevron
                           * (a small `v` shape, see style.css). The Icon-
                           * based chevron from the previous iteration had
                           * positioning issues (the absolute wrapper was
                           * taller than the row, biasing the icon upward and
                           * making it look like an up-arrow at small sizes). */}
                          <Field label="接口协议">
                            <select
                              className="field-input field-input-select"
                              value={vendorDraft.api_format}
                              onChange={(e) => {
                                setVendorDraft({
                                  ...vendorDraft,
                                  api_format: e.target.value as "openai" | "anthropic",
                                });
                                if (editingVendor)
                                  void autoSaveVendor({
                                    api_format: e.target.value as "openai" | "anthropic",
                                  });
                              }}
                            >
                              <option value="openai">OpenAI 兼容 · /v1/chat/completions</option>
                              <option value="anthropic">Anthropic Messages · /v1/messages</option>
                            </select>
                          </Field>
                        </div>
                        {/* Model list — always visible. */}
                        <div className="vendor-models">
                          <div className="vendor-models-head">
                            <span className="vendor-models-title">模型列表</span>
                            <button
                              type="button"
                              className="btn-fetch-models"
                              title="通过 GET /models 接口拉取该服务商支持的最新完整模型目录"
                              disabled={modelsFetching || !vendorDraft.base_url.trim()}
                              onClick={() => void ensureCatalog(true)}
                            >
                              {modelsFetching ? "正在拉取…" : "🔄 从接口拉取模型"}
                            </button>
                          </div>
                          {vendorDraft.models.length === 0 && (
                            <div className="dim" style={{ fontSize: "var(--fs-xs)", marginBottom: 6 }}>
                              还没有 model（填好密钥后点右上角「从接口拉取模型」或下方直接输入添加）
                            </div>
                          )}
                          {vendorDraft.models.map((m) => (
                            <div key={m.name} className="alias-row">
                              <span className="alias-name">{m.name}</span>
                              <span className="alias-meta" />
                              <button
                                className="alias-del"
                                title="删除"
                                onClick={async () => {
                                  const next = vendorDraft.models.filter((x) => x.name !== m.name);
                                  setVendorDraft({ ...vendorDraft, models: next });
                                  // Edit mode: persist the change. Create mode:
                                  // the list is just local until "添加供应商".
                                  if (editingVendor) {
                                    const v = vendorProfiles.find((p) => p.id === editingVendor);
                                    if (!v) return;
                                    try {
                                      await api.saveModelAlias({
                                        id: v.id,
                                        name: v.name,
                                        vendor: v.id,
                                        base_url: v.base_url,
                                        model: "",
                                        api_key: "",
                                        api_format: v.api_format,
                                        models: next,
                                      });
                                      setVendorProfiles(await api.listModelAliases());
                                    } catch (e) {
                                      showToast("删除 model 失败: " + String(e));
                                    }
                                  }
                                }}
                              >
                                ×
                              </button>
                            </div>
                          ))}
                          <div className="alias-add" style={{ gridTemplateColumns: "1fr auto" }}>
                            <input
                              placeholder={
                                modelsFetching
                                  ? "正在从远程接口拉取最新模型目录…"
                                  : remoteCatalog && remoteCatalog.length > 0
                                  ? `在拉取的 ${remoteCatalog.length} 个模型中搜索 / 输入…`
                                  : "输入 model 名称（按 Enter 或点右侧「+ 添加」）"
                              }
                              value={vendorDraft.newModel}
                              autoComplete="off"
                              autoCorrect="off"
                              autoCapitalize="off"
                              spellCheck={false}
                              onFocus={() => {
                                if (remoteCatalog && remoteCatalog.length > 0) {
                                  setModelMenuOpen(true);
                                }
                              }}
                              onChange={(e) => {
                                setVendorDraft({ ...vendorDraft, newModel: e.target.value });
                                if (remoteCatalog && remoteCatalog.length > 0) {
                                  setModelMenuOpen(true);
                                }
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Escape") {
                                  setModelMenuOpen(false);
                                  return;
                                }
                                // Pressing Enter in the input submits the new model —
                                // matches the "click + 添加" flow without leaving the
                                // keyboard. An exact (case-insensitive) catalog match
                                // normalizes to the vendor's canonical casing.
                                if (e.key !== "Enter") return;
                                e.preventDefault();
                                const typed = vendorDraft.newModel.trim();
                                if (!typed) return;
                                const canon = remoteCatalog?.find(
                                  (m) => m.toLowerCase() === typed.toLowerCase()
                                );
                                const newName = canon ?? typed;
                                if (vendorDraft.models.some((m) => m.name === newName)) return;
                                addModel(newName);
                              }}
                            />
                            <button
                              className="primary"
                              disabled={
                                !vendorDraft.newModel.trim() ||
                                vendorDraft.models.some((m) => m.name === vendorDraft.newModel.trim())
                              }
                              onClick={() => {
                                const newName = vendorDraft.newModel.trim();
                                if (!newName) return;
                                addModel(newName);
                              }}
                            >
                              + 添加
                            </button>
                            {/* Remote-catalog suggestions, filtered live by the
                             * input text. Already-added ids are hidden — they
                             * are in the list right above. */}
                            {modelMenuOpen && remoteCatalog && remoteCatalog.length > 0 && (
                              <div className="remote-picker">
                                <div className="remote-picker-header">
                                  <span>🌐 远程获取的模型列表（共 {remoteCatalog.length} 个）</span>
                                  {modelsFetching && (
                                    <span className="remote-picker-loading">· 正在刷新…</span>
                                  )}
                                </div>
                                <div className="remote-picker-list">
                                  {(() => {
                                    const q = vendorDraft.newModel.trim().toLowerCase();
                                    const owned = new Set(vendorDraft.models.map((m) => m.name));
                                    const pool = remoteCatalog.filter((m) => !owned.has(m));
                                    const filtered = q
                                      ? pool.filter((m) => m.toLowerCase().includes(q))
                                      : pool;
                                    const visible = filtered.slice(0, 50);
                                    if (visible.length === 0) {
                                      return (
                                        <div className="remote-picker-empty">
                                          {q
                                            ? "无匹配模型 — 按 Enter 或点击右侧「+ 添加」"
                                            : "已全部添加到模型列表中"}
                                        </div>
                                      );
                                    }
                                    return visible.map((m) => (
                                      <button
                                        key={m}
                                        type="button"
                                        className="remote-picker-item"
                                        // onMouseDown (not onClick): fires before
                                        // the input's blur would close the menu.
                                        onMouseDown={(e) => {
                                          e.preventDefault();
                                          addModel(m);
                                        }}
                                        title="点击添加到模型列表"
                                      >
                                        <span className="remote-picker-name">{m}</span>
                                      </button>
                                    ));
                                  })()}
                                  {(() => {
                                    const q = vendorDraft.newModel.trim().toLowerCase();
                                    const owned = new Set(vendorDraft.models.map((m) => m.name));
                                    const pool = remoteCatalog.filter((m) => !owned.has(m));
                                    const filtered = q
                                      ? pool.filter((m) => m.toLowerCase().includes(q))
                                      : pool;
                                    return filtered.length > 50 ? (
                                      <div className="remote-picker-more">
                                        仅显示前 50 个，继续输入以缩小范围（共 {filtered.length} 个）
                                      </div>
                                    ) : null;
                                  })()}
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                        {/* EDIT-mode action row. User feedback: the previous
                         * onBlur-only auto-save felt invisible ("为啥地址改
                         * 不了啊 / 保存了连个反馈都没有") — a manual button
                         * with explicit toast feedback makes the save
                         * observable. The onBlur auto-save still runs in
                         * parallel so the convenience isn't lost. */}
                        {editingVendor !== null && (
                          <div className="vendor-edit-save">
                            <span className="vendor-edit-hint">
                              字段失焦会自动保存，点这里手动触发并拿到反馈
                            </span>
                            <button
                              className="btn primary vendor-edit-cta"
                              onClick={async () => {
                                const r = await autoSaveVendor();
                                if (r === "saved") showToast("已保存");
                                else if (r === "unchanged") showToast("无变更");
                                else showToast("保存失败");
                              }}
                            >
                              <Icon name="check" size={14} style={{ marginRight: 6 }} />
                              保存修改
                            </button>
                          </div>
                        )}
                        {/* The bottom action row only shows when creating a new
                         * vendor. For existing vendors, every field auto-saves
                         * on blur and the api_format select saves on change, so
                         * a manual "保存" button is redundant (user feedback).
                         *
                         * The create-mode save now includes the in-progress
                         * model list (vendorDraft.models), so the user can add
                         * models BEFORE clicking 添加供应商 — one save instead
                         * of three. */}
                        {editingVendor === null && (
                          <div className="vendor-edit-create">
                            <span className="vendor-edit-hint">
                              名称和接口地址必填；密钥可以稍后再填
                            </span>
                            <button
                              className="btn primary vendor-edit-cta"
                              disabled={!vendorDraft.name.trim() || !vendorDraft.base_url.trim() || creating}
                              onClick={async () => {
                                if (creating) return;
                                setCreating(true);
                                try {
                                  const next = await api.saveModelAlias({
                                    id: undefined,
                                    name: vendorDraft.name.trim(),
                                    vendor: "custom",
                                    base_url: vendorDraft.base_url.trim(),
                                    model: "",
                                    api_key: vendorDraft.api_key,
                                    api_format: vendorDraft.api_format,
                                    models: vendorDraft.models,
                                  });
                                  setVendorProfiles(await api.listModelAliases());
                                  // Successful add — clear the create latch so a future
                                  // click on the first vendor doesn't get ignored.
                                  userWantsCreate.current = false;
                                  setPresetMenuOpen(false);
                                  setEditingVendor(next.id);
                                  setVendorDraft({
                                    ...vendorDraft,
                                    api_key: "",
                                    // After create, the saved vendor is the source of
                                    // truth for the model list — sync the draft so the
                                    // next "+ 添加" works against the right baseline.
                                    models: next.models.map((m) => ({ name: m.name })),
                                  });
                                  // After add, the new vendor has no active
                                  // model yet — the user has to pick one in
                                  // the composer. Make this explicit so they
                                  // don't think the new vendor is "in use"
                                  // just because the profile is saved.
                                  showToast("已添加供应商，去 composer 选 model 即可用");
                                } catch (e) {
                                  showToast("添加失败: " + String(e));
                                } finally {
                                  setCreating(false);
                                }
                              }}
                            >
                              {creating ? (
                                <>
                                  <span className="vendor-edit-cta-spinner" aria-hidden />
                                  添加中…
                                </>
                              ) : (
                                <>
                                  <Icon name="plus" size={14} style={{ marginRight: 6 }} />
                                  添加供应商
                                </>
                              )}
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* --- 模块二：连接加密密钥 (#0) --- */}
              {settingsTab === "key" && (
                <div className="settings-page">
                  <h3>连接加密密钥</h3>
                  <div className="settings-group">
                  <div className={"key-status " + (keyStatus.configured ? "on" : "off")}>
                    当前状态：{keyStatus.configured ? "已配置自定义密钥" : "使用默认密钥（换机器/换人无法解密导出文件）"}
                  </div>
                  {!keyStatus.configured && (
                    <div className="key-warn">
                      ⚠️ 尚未配置自定义密钥。导入/导出用的 system-key 加密将退化为默认密钥，
                      换机器后无法解密。建议在此设置一个自定义密钥（导出与导入两端使用相同密钥即可互通）。
                    </div>
                  )}
                  <label>
                    密钥口令（用于派生 AES 密钥；留空则重置回默认）
                    <input
                      type="password"
                      value={keyField}
                      placeholder="设置一个易记的口令"
                      onChange={(e) => setKeyField(e.target.value)}
                    />
                  </label>
                  </div>
                  <div className="modal-actions">
                    <button className="primary" onClick={() => void saveKey()}>
                      保存密钥并重加密
                    </button>
                  </div>
                  {keyMsg && (
                    <div className={"cfg-msg " + (keyMsg.ok ? "ok" : "err")}>
                      {keyMsg.text}
                    </div>
                  )}
                </div>
              )}

              {/* --- 模块：Git 加密备份与同步设置 (#GitSync) --- */}
              {settingsTab === "sync" && (
                <div className="settings-page">
                  <h3>Git 加密备份与同步</h3>
                  <div className="dim" style={{ fontSize: "var(--fs-xs)", marginBottom: 14 }}>
                    通过私有 Git 仓库备份和跨设备同步配置。所有数据均采用 <b>AES-256-GCM</b> 高强度端到端加密，Git 远端仅存储密文，换新设备只要输入相同密钥即可安全恢复。
                  </div>

                  <div className="settings-group">
                    <div className={"key-status " + (gitSyncConfig?.last_status ? "on" : "off")}>
                      当前状态：{gitSyncConfig?.last_status ?? "未同步"}
                      {gitSyncConfig?.last_backup_time ? ` · 上次备份：${new Date(gitSyncConfig.last_backup_time * 1000).toLocaleString()}` : ""}
                      {gitSyncConfig?.last_restore_time ? ` · 上次恢复：${new Date(gitSyncConfig.last_restore_time * 1000).toLocaleString()}` : ""}
                    </div>

                    {/* Git 地址 */}
                    <label className="cfg-input">
                      <span>
                        Git 仓库地址（只支持 Git 协议）
                        <small>
                          支持 SSH（如 <code>git@github.com:user/repo.git</code>）或 HTTPS（如 <code>https://github.com/user/repo.git</code>）。
                        </small>
                      </span>
                      <div className="sync-input-row" style={{ marginTop: 6 }}>
                        <input
                          type="text"
                          value={gitUrl}
                          placeholder="例如: git@github.com:yourname/chatquery-backup.git"
                          onChange={(e) => {
                            setGitUrl(e.target.value);
                            setGitTestStatus("idle");
                            setGitTestMsg(null);
                          }}
                          className="sync-git-url-input"
                        />
                        <button
                          type="button"
                          className={
                            "sync-test-btn" +
                            (gitTestStatus === "success"
                              ? " success"
                              : gitTestStatus === "error"
                              ? " error"
                              : "")
                          }
                          disabled={gitSyncTesting}
                          onClick={() => void handleTestGitConnection()}
                        >
                          {gitSyncTesting ? (
                            <>
                              <span className="vendor-edit-cta-spinner" />
                              测试中…
                            </>
                          ) : gitTestStatus === "success" ? (
                            <>
                              <span style={{ color: "#22c55e", fontWeight: 700 }}>✓</span>
                              已连通
                            </>
                          ) : gitTestStatus === "error" ? (
                            <>
                              <span style={{ color: "#ef4444", fontWeight: 700 }}>✗</span>
                              重试
                            </>
                          ) : (
                            <>
                              <span>⚡</span>
                              测试连通性
                            </>
                          )}
                        </button>
                      </div>

                      {/* 就地直接显示连通性测试结果提示条 */}
                      {gitTestMsg && (
                        <div
                          className={
                            "sync-test-feedback " +
                            (gitTestStatus === "success" ? "ok" : "err")
                          }
                        >
                          <span className="sync-feedback-icon">
                            {gitTestStatus === "success" ? "✓" : "⚠️"}
                          </span>
                          <span className="sync-feedback-text">{gitTestMsg}</span>
                        </div>
                      )}
                    </label>

                    {/* 加密密钥 */}
                    <label className="cfg-input" style={{ marginTop: 14 }}>
                      <span>
                        端到端加密密钥（Passphrase）
                        <small>
                          用于派生 256 位 AES-GCM 数据备份密钥。{gitSyncConfig?.has_key ? "当前已配置密钥（留空则沿用现有密钥；若需更改请输入新口令）。" : "尚未设置密钥，首次备份前必须输入口令。换机器时输入相同口令即可解密恢复。"}
                        </small>
                      </span>
                      <input
                        type="password"
                        value={gitEncryptionKey}
                        placeholder={gitSyncConfig?.has_key ? "已配置密钥（••••••••，输入新口令可覆盖修改）" : "设置一个安全的加密口令"}
                        onChange={(e) => setGitEncryptionKey(e.target.value)}
                        style={{ marginTop: 6 }}
                      />
                    </label>

                    {/* 同步内容选中 */}
                    <div className="cfg-input" style={{ marginTop: 16 }}>
                      <span>
                        同步内容选中
                        <small>勾选需要纳入 Git 加密备份与恢复同步的数据范围：</small>
                      </span>
                      <div className="sync-checkbox-grid">
                        <label className="sync-checkbox-item">
                          <input
                            type="checkbox"
                            checked={syncConnections}
                            onChange={(e) => setSyncConnections(e.target.checked)}
                          />
                          <div className="sync-checkbox-text">
                            <strong>连接 (Connections)</strong>
                            <small>数据库连接配置（MySQL / Redis）、密码凭据与环境分组树</small>
                          </div>
                        </label>

                        <label className="sync-checkbox-item">
                          <input
                            type="checkbox"
                            checked={syncModels}
                            onChange={(e) => setSyncModels(e.target.checked)}
                          />
                          <div className="sync-checkbox-text">
                            <strong>模型配置 (Model Configs)</strong>
                            <small>当前 LLM 运行参数及所有自定义供应商 Profiles 与 API Key</small>
                          </div>
                        </label>

                        <label className="sync-checkbox-item">
                          <input
                            type="checkbox"
                            checked={syncSnippets}
                            onChange={(e) => setSyncSnippets(e.target.checked)}
                          />
                          <div className="sync-checkbox-text">
                            <strong>片段 (Snippets)</strong>
                            <small>所有已保存的命名 SQL 代码片段与自定义查询库</small>
                          </div>
                        </label>

                        <label className="sync-checkbox-item">
                          <input
                            type="checkbox"
                            checked={syncHistory}
                            onChange={(e) => setSyncHistory(e.target.checked)}
                          />
                          <div className="sync-checkbox-text">
                            <strong>历史 (History)</strong>
                            <small>SQL 执行历史记录与 AI 助手多轮会话及消息内容</small>
                          </div>
                        </label>
                      </div>
                    </div>
                  </div>

                  <div className="modal-actions" style={{ marginTop: 22 }}>
                    <button
                      type="button"
                      className="sec-btn"
                      onClick={() => void handleSaveGitSync()}
                    >
                      💾 保存设置
                    </button>
                    <div className="spacer" />
                    <button
                      type="button"
                      className="sec-btn"
                      disabled={gitSyncRestoring || gitSyncBackingUp}
                      onClick={() => void openVersionHistory()}
                    >
                      🕒 历史版本
                    </button>
                    <button
                      type="button"
                      className="sec-btn"
                      disabled={gitSyncRestoring || gitSyncBackingUp}
                      onClick={() => setShowRestoreConfirm(true)}
                    >
                      {gitSyncRestoring ? (
                        <>
                          <span className="vendor-edit-cta-spinner" style={{ marginRight: 6 }} />
                          恢复中…
                        </>
                      ) : (
                        "📥 从 Git 恢复数据"
                      )}
                    </button>
                    <button
                      type="button"
                      className="primary"
                      disabled={gitSyncBackingUp || gitSyncRestoring}
                      onClick={() => void handleBackupToGit()}
                    >
                      {gitSyncBackingUp ? (
                        <>
                          <span className="vendor-edit-cta-spinner" style={{ marginRight: 6 }} />
                          加密备份中…
                        </>
                      ) : (
                        "📤 立即备份到 Git"
                      )}
                    </button>
                  </div>

                  {gitSyncMsg && (
                    <div className={"cfg-msg " + (gitSyncMsg.ok ? "ok" : "err")} style={{ marginTop: 12 }}>
                      {gitSyncMsg.text}
                    </div>
                  )}
                </div>
              )}

              {/* --- 模块三：通用偏好 --- */}
              {settingsTab === "general" && (
                <div className="settings-page">
                  <h3>通用设置</h3>
                  <div className="settings-group">
                    <label className="cfg-input">
                      <span>
                        单条查询超时（秒）
                        <small>
                          执行 SQL/Redis 命令的服务端兜底时长，超时后会以错误返回。范围 1 ~ 1800，默认 300（5 分钟）。改完即生效，不需要重启。
                        </small>
                      </span>
                      <input
                        type="number"
                        min={1}
                        max={1800}
                        step={30}
                        value={queryTimeoutSecs}
                        onChange={(e) => {
                          const v = Math.max(1, Math.min(1800, Math.floor(Number(e.target.value) || 1)));
                          setQueryTimeoutSecs(v);
                          localStorage.setItem("cq_query_timeout_secs", String(v));
                        }}
                      />
                    </label>

                    <label className="cfg-input">
                      <span>
                        SQL 执行历史保留条数
                        <small>
                          记录执行过的 SQL 历史条数上限，超过该数量的最早未收藏历史记录会自动清理。范围 10 ~ 5000，默认 200。改完即生效。
                        </small>
                      </span>
                      <input
                        type="number"
                        min={10}
                        max={5000}
                        step={50}
                        value={queryHistoryLimit}
                        onChange={(e) => {
                          const v = Math.max(10, Math.min(5000, Math.floor(Number(e.target.value) || 10)));
                          setQueryHistoryLimit(v);
                          localStorage.setItem("cq_query_history_limit", String(v));
                          void api.pruneHistory(v);
                        }}
                      />
                    </label>

                    <div className="cfg-input" style={{ borderTop: "1px solid var(--border)", paddingTop: 16, marginTop: 16 }}>
                      <span>
                        软件版本与检查更新
                        <small>
                          当前安装版本 v{CURRENT_APP_VERSION}。点击可直接向官方更新源检查新版本。
                        </small>
                      </span>
                      <div style={{ display: "flex", gap: 10, alignItems: "center", marginTop: 8 }}>
                        <button
                          type="button"
                          className="sec-btn"
                          style={{ padding: "5px 12px", fontSize: 12 }}
                          onClick={() => void checkForUpdates(true)}
                        >
                          检查新版本
                        </button>
                        {hasNewVersion && latestRelease && (
                          <button
                            type="button"
                            className="primary-btn"
                            style={{ padding: "5px 12px", fontSize: 12 }}
                            onClick={() => {
                              setSettingsOpen(false);
                              setShowUpdateModal(true);
                            }}
                          >
                            🚀 立即更新 (v{latestRelease.version})
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* --- 模块四：知识库 (ADR-AI-6) --- */}
              {settingsTab === "kb" && (
                <div className="settings-page kb-page">
                  <div className="kb-layout">
                    {/* 左：文档列表 */}
                    <div className="kb-list">
                      <div className="kb-list-header">
                        <div className="kb-header-title">
                          <span>知识库文档</span>
                          <span className="kb-count-pill">{kbDocs.length}</span>
                        </div>
                        <button
                          type="button"
                          className="btn-kb-new"
                          title="新建知识库文档"
                          onClick={startNewKb}
                        >
                          ＋ 新建
                        </button>
                      </div>
                      <div className="kb-list-scroll">
                        {kbDocs.length === 0 && (
                          <div className="kb-empty-box">
                            <span className="kb-empty-icon">📂</span>
                            <span>暂无文档</span>
                            <small>点击上方「＋ 新建」添加业务说明</small>
                          </div>
                        )}
                        {kbDocs.map((d) => {
                          const isCur = kbEditing?.id === d.id;
                          return (
                            <div
                              key={d.id}
                              className={"kb-list-item" + (isCur ? " active" : "")}
                              onClick={() => editKb(d)}
                            >
                              <div className="kb-item-head">
                                <span className="kb-item-icon">📄</span>
                                <span className="kb-list-name" title={d.name}>
                                  {d.name || "未命名文档"}
                                </span>
                              </div>
                              <div className="kb-list-meta">
                                <span className="kb-badge-bind">
                                  {d.bindings.length > 0 ? `🔗 ${d.bindings.length} 处绑定` : "未绑定"}
                                </span>
                                <span className="kb-badge-chars">{d.content.length} 字</span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* 右：安全顶栏 + 编辑器 */}
                    <div className="kb-right-container">
                      <div className="kb-top-safe-bar">
                        <div className="kb-top-safe-title">
                          <span>📚</span>
                          <span>{kbEditing ? `编辑文档 · ${kbName || kbEditing.name}` : "新建知识库文档"}</span>
                        </div>
                        {kbEditing && (
                          <span className="kb-top-safe-badge">ID: {kbEditing.id}</span>
                        )}
                      </div>
                      <div className="kb-editor">
                      {!kbIsNew && !kbEditing ? (
                        <div className="kb-empty-large">
                          <div className="kb-empty-hero">
                            <div className="kb-empty-hero-icon">📚</div>
                            <h4>知识库与上下文增强</h4>
                            <p>
                              在此维护数据库表结构说明、字段业务含义与口径规范。<br />
                              在已绑定的数据库提问时，AI 会智能检索相关文档作为上下文参考。
                            </p>
                            <button
                              type="button"
                              className="btn btn-primary kb-hero-btn"
                              onClick={startNewKb}
                            >
                              ＋ 新建知识库文档
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="ast-form-container">
                          <div className="ast-form-scroll">
                            {/* 卡片 1：文档名称 */}
                            <div className="ast-section-card">
                              <div className="ast-section-header">
                                <span className="ast-section-title">
                                  <span>📄</span> 文档名称 <span className="req" style={{ color: "var(--danger-500, #ef4444)", marginLeft: 4 }}>*</span>
                                </span>
                              </div>
                              <input
                                className="kb-input"
                                value={kbName}
                                placeholder="例如：电商订单业务与核心表说明、会员状态口径"
                                onChange={(e) => setKbName(e.target.value)}
                                spellCheck={false}
                                autoCorrect="off"
                              />
                            </div>

                            {/* 卡片 2：文档内容 */}
                            <div className="ast-section-card">
                              <div className="ast-section-header">
                                <span className="ast-section-title">
                                  <span>📝</span> 文档内容（Markdown / 纯文本）
                                  <span className="ast-section-badge">{kbContent.length} 字</span>
                                </span>
                                <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                                  <CertPickButton
                                    accept=".txt,.md,.markdown,.text,text/plain,text/markdown"
                                    title="从文件导入（.txt / .md）"
                                    onPick={(t) => setKbContent(t)}
                                    label="导入文件"
                                  />
                                </div>
                              </div>
                              <textarea
                                className="kb-textarea"
                                style={{ minHeight: "180px", fontFamily: "var(--font-mono, monospace)", fontSize: "13px", resize: "vertical" }}
                                value={kbContent}
                                placeholder="编写表含义、核心字段业务口径、常用关联 SQL 等知识内容…&#10;&#10;示例：&#10;## 订单库（order_db）业务说明&#10;- t_order 表：核心订单主表，注意 status=3 表示退款订单&#10;- user_id 对应 user_db.t_user_base.id"
                                onChange={(e) => setKbContent(e.target.value)}
                                spellCheck={false}
                                autoCorrect="off"
                              />
                              <div className="ast-section-desc" style={{ marginTop: 2 }}>
                                提示：支持标准 Markdown。AI 会在提问时结合语义检索最相关的片段辅助 SQL 生成与业务口径理解。
                              </div>
                            </div>

                            {/* 卡片 3：绑定连接 / 数据库 */}
                            <div className="ast-section-card">
                              <div className="ast-section-header">
                                <span className="ast-section-title">
                                  <span>🔗</span> 绑定到连接 / 具体数据库
                                  <span className={"ast-section-badge" + (kbBindings.length > 0 ? " highlight" : "")}>
                                    已绑定 {kbBindings.length} 项
                                  </span>
                                </span>
                              </div>
                              <div className="ast-section-desc">
                                绑定后，AI 仅在选中的连接或具体数据库中对话时才自动引用本文档；未绑定时文档处于闲置状态。
                              </div>

                              <div className={"ast-bindings-list" + (kbBindingsExpanded ? " expanded" : " collapsed")}>
                                {kbBindings.length === 0 ? (
                                  <div style={{ fontSize: "12px", color: "var(--text-tertiary, #888)", padding: "6px 0" }}>
                                    ⚠️ 尚未绑定任何数据库连接（文档当前未生效，请在下方选择连接进行绑定）
                                  </div>
                                ) : (
                                  <>
                                    {(kbBindingsExpanded ? kbBindings : kbBindings.slice(0, 3)).map((b, i) => {
                                      const c = allConns.find((x) => x.id === b.conn_id);
                                      const isRedis = c?.db_type === "redis";
                                      const dbName = b.database || "整条连接（默认库）";
                                      return (
                                        <div className="ast-binding-chip" key={i} title={`${c?.name ?? b.conn_id} / ${dbName}`}>
                                          <span className="ast-binding-chip-icon">{isRedis ? "🔴" : "🐬"}</span>
                                          <span className="ast-binding-chip-conn">{c ? c.name : b.conn_id}</span>
                                          <span className="ast-binding-chip-sep">/</span>
                                          <span className="ast-binding-chip-db">{dbName}</span>
                                          <button
                                            type="button"
                                            className="ast-binding-chip-del"
                                            title="移除此绑定"
                                            onClick={() => removeKbBinding(i)}
                                          >
                                            ×
                                          </button>
                                        </div>
                                      );
                                    })}
                                    {kbBindings.length > 3 && (
                                      <button
                                        type="button"
                                        className="ast-bindings-toggle-btn"
                                        onClick={() => setKbBindingsExpanded(!kbBindingsExpanded)}
                                      >
                                        {kbBindingsExpanded ? "收起 ▴" : `展开剩余 ${kbBindings.length - 3} 项 ▾`}
                                      </button>
                                    )}
                                  </>
                                )}
                              </div>

                              <div className="ast-bind-bar">
                                <SimpleGroupedSelect
                                  tree={tree}
                                  allConns={allConns}
                                  value={kbNewConn}
                                  onChange={(val) => {
                                    setKbNewConn(val);
                                    setKbNewDb("");
                                    if (val) void loadKbDbs(val);
                                  }}
                                />

                                <span style={{ color: "var(--text-tertiary, #64748b)", fontSize: "12px", flexShrink: 0 }}>/</span>

                                <select
                                  className="ast-select-native"
                                  value={kbNewDb}
                                  disabled={!kbNewConn}
                                  onChange={(e) => setKbNewDb(e.target.value)}
                                >
                                  <option value="">整条连接（默认库）</option>
                                  {(kbDbCache[kbNewConn] ?? []).map((db) => (
                                    <option key={db} value={db}>
                                      🗄 {db}
                                    </option>
                                  ))}
                                  {kbLoadingDbs === kbNewConn && (
                                    <option value="" disabled>
                                      加载库列表中…
                                    </option>
                                  )}
                                </select>

                                <button
                                  type="button"
                                  className="ast-btn-add-bind"
                                  disabled={!kbNewConn}
                                  onClick={() => {
                                    addKbBinding(kbNewConn, kbNewDb === "" ? null : kbNewDb);
                                    setKbNewDb("");
                                  }}
                                >
                                  ＋ 添加绑定
                                </button>
                              </div>
                            </div>
                          </div>

                          {/* 底部固定操作栏（无论文档多长始终固定吸底可见） */}
                          <div className="ast-footer-fixed">
                            <div>
                              {kbMsg && (
                                <div className={"cfg-msg " + (kbMsg.ok ? "ok" : "err")} style={{ margin: 0 }}>
                                  {kbMsg.text}
                                </div>
                              )}
                            </div>
                            <div className="ast-footer-btns">
                              {kbEditing && (
                                <button
                                  type="button"
                                  className="btn btn-danger"
                                  style={{ height: "34px", padding: "0 14px", fontSize: "13px" }}
                                  onClick={() => void deleteKb(kbEditing)}
                                >
                                  删除文档
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-primary"
                                style={{ height: "34px", padding: "0 22px", fontSize: "13px", fontWeight: 600 }}
                                onClick={() => void saveKbDoc()}
                              >
                                {kbEditing ? "保存文档" : "创建文档"}
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                    </div>
                  </div>
                </div>
              )}

              {/* --- 模块五：数据助手 (Data Assistant) --- */}
              {settingsTab === "assistant" && (
                <div className="settings-page kb-page">
                  <div className="kb-layout">
                    {/* 左侧：助手列表 */}
                    <div className="kb-list">
                      <div className="kb-list-header">
                        <div className="kb-header-title">
                          <span>数据助手</span>
                          <span className="kb-count-pill">{assistants.length}</span>
                        </div>
                        <button
                          type="button"
                          className="btn-kb-new"
                          title="新建数据助手"
                          onClick={startNewAssistant}
                        >
                          ＋ 新建
                        </button>
                      </div>
                      <div className="kb-list-scroll">
                        {assistants.length === 0 && (
                          <div className="kb-empty-box">
                            <span className="kb-empty-icon">🤖</span>
                            <span>暂无助手</span>
                            <small>点击上方「＋ 新建」创建专属数据助手</small>
                          </div>
                        )}
                        {assistants.map((a) => {
                          const isCur = astEditing?.id === a.id;
                          return (
                            <div
                              key={a.id}
                              className={"kb-list-item" + (isCur ? " active" : "")}
                              onClick={() => editAssistant(a)}
                            >
                              <div className="kb-item-head">
                                <span className="kb-item-icon">{a.avatar || "🤖"}</span>
                                <span className="kb-list-name" title={a.name}>
                                  {a.name}
                                </span>
                              </div>
                              <div className="kb-list-meta">
                                <span className="kb-badge-bind">
                                  {a.bound_databases && a.bound_databases.length > 0
                                    ? `🗄 绑定 ${a.bound_databases.length} 库`
                                    : "继承会话库"}
                                </span>
                                {a.bound_knowledge_base_ids.length > 0 && (
                                  <span className="kb-badge-chars">
                                    📚 {a.bound_knowledge_base_ids.length} 知识库
                                  </span>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* 右侧：安全顶栏 + 助手配置表单 */}
                    <div className="kb-right-container">
                      <div className="kb-top-safe-bar">
                        <div className="kb-top-safe-title">
                          <span>🤖</span>
                          <span>{astIsNew ? "新建数据助手" : (astEditing ? `编辑助手 · ${astEditing.name}` : "数据助手配置")}</span>
                        </div>
                        {astEditing && (
                          <span className="kb-top-safe-badge">
                            {astEditing.bound_databases?.length ? `已绑定 ${astEditing.bound_databases.length} 库` : "继承会话库"}
                          </span>
                        )}
                      </div>
                      <div className="kb-editor" style={{ overflow: "hidden" }}>
                        {!astIsNew && !astEditing ? (
                          <div className="kb-empty-large">
                            <div className="kb-empty-hero">
                              <div className="kb-empty-hero-icon">🤖</div>
                              <h4>数据助手 (Data Assistant)</h4>
                              <p>
                                预设专属业务提示词，多选关联数据库与知识库。<br />
                                在 Chat 对话框中输入 <code>@助手名</code> 即可随时调用专属专家。
                              </p>
                              <button
                                type="button"
                                className="btn btn-primary kb-hero-btn"
                                onClick={startNewAssistant}
                              >
                                ＋ 创建第一个数据助手
                              </button>
                            </div>
                          </div>
                        ) : (
                          <DataAssistantEditor
                            key={astIsNew ? "new" : astEditing?.id}
                            initialAssistant={astEditing}
                            isNew={astIsNew}
                            tree={tree}
                            allConns={allConns}
                            kbDocs={kbDocs}
                            kbDbCache={kbDbCache}
                            kbLoadingDbs={kbLoadingDbs}
                            loadKbDbs={loadKbDbs}
                            onSave={saveAssistant}
                            onDelete={deleteAssistant}
                          />
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* --- 模块七：数据库记忆管理 --- */}
              {settingsTab === "memory" && (
                <div className="settings-page kb-page" style={{ height: "100%", padding: 0, overflow: "hidden" }}>
                  <DbMemoryModal
                    embedded
                    tree={tree}
                    conns={allConns}
                    activeConnId={chatConnId || active?.connId || selId || null}
                    activeDb={chatDb !== undefined ? chatDb : (active?.db || null)}
                    onClose={() => setSettingsOpen(false)}
                  />
                </div>
              )}

              {/* --- 模块八：自动化脚本与生命周期钩子 --- */}
              {settingsTab === "scripts" && (
                <div className="settings-page kb-page" style={{ height: "100%", padding: 0, overflow: "hidden" }}>
                  <DbScriptsManager
                    tree={tree}
                    allConns={allConns}
                    onToast={showToast}
                  />
                </div>
              )}
            </div>

            <button
              className="settings-close"
              onClick={() => setSettingsOpen(false)}
              title="关闭"
            >
              ×
            </button>
          </div>
        </div>
      )}

      {ctxMenu && (
        <>
          <div
            className="ctx-backdrop"
            onMouseDown={() => setCtxMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setCtxMenu(null);
            }}
          />
          <TableContextMenuContainer x={ctxMenu.x} y={ctxMenu.y}>
            {ctxMenu.cell && result?.kind === "table" && (
              <>
                <div className="ctx-title">
                  单元格：
                  {result.columns[ctxMenu.cell.ci] ?? `#${ctxMenu.cell.ci + 1}`}
                </div>
                <button
                  onClick={() =>
                    void copyCell(ctxMenu.cell!.ri, ctxMenu.cell!.ci)
                  }
                >
                  复制单元格
                </button>
                <button
                  onClick={() =>
                    openCellView(ctxMenu.cell!.ri, ctxMenu.cell!.ci)
                  }
                >
                  查看完整内容
                </button>
                <div className="ctx-sep" />
                <button
                  onClick={() => {
                    const colName = result.columns[ctxMenu.cell!.ci];
                    const cellVal = result.rows[ctxMenu.cell!.ri]?.[ctxMenu.cell!.ci] ?? "";
                    handleQuickFilterFromCell(colName, "=", cellVal);
                    showToast(`已按此值快速过滤: ${colName} = '${cellVal}'`);
                    setCtxMenu(null);
                  }}
                >
                  ⚲ 按此值筛选 (= '{result.rows[ctxMenu.cell!.ri]?.[ctxMenu.cell!.ci] ?? ""}')
                </button>
                <button
                  onClick={() => {
                    const colName = result.columns[ctxMenu.cell!.ci];
                    const cellVal = result.rows[ctxMenu.cell!.ri]?.[ctxMenu.cell!.ci] ?? "";
                    handleQuickFilterFromCell(colName, "<>", cellVal);
                    showToast(`已排除此值: ${colName} <> '${cellVal}'`);
                    setCtxMenu(null);
                  }}
                >
                  ⚲ 排除此值 (&lt;&gt; '{result.rows[ctxMenu.cell!.ri]?.[ctxMenu.cell!.ci] ?? ""}')
                </button>
                <div className="ctx-sep" />
              </>
            )}
            {selCols.size > 0 && result?.kind === "table" && (
              <>
                <div className="ctx-title">
                  {selCols.size === 1
                    ? `列：${result.columns[Array.from(selCols)[0]] ?? ""}`
                    : `已选 ${selCols.size} 列：${
                        Array.from(selCols)
                          .sort((a, b) => a - b)
                          .slice(0, 3)
                          .map((ci) => result.columns[ci] ?? `#${ci + 1}`)
                          .join("、") + (selCols.size > 3 ? " …" : "")
                      }`}
                </div>
                <button onClick={() => void copyColsAs("json")}>
                  {selCols.size === 1
                    ? "复制选中列为 JSON"
                    : `复制选中 ${selCols.size} 列为 JSON`}
                </button>
                {selCols.size > 1 && (
                  <>
                    <button onClick={() => void copyColsAs("csv")}>
                      复制为 CSV（含表头）
                    </button>
                    <button onClick={() => void copyColsAs("tsv")}>
                      复制列值（Tab 分隔）
                    </button>
                  </>
                )}
                <button onClick={() => void copyColsAs("names")}>
                  复制列名
                </button>
                <div className="ctx-sep" />
              </>
            )}
            {ctxMenu.col != null && (
              <>
                <div className="ctx-title">
                  排序：
                  {result?.kind === "table" ? result.columns[ctxMenu.col] : ""}
                </div>
                <button
                  onClick={() => {
                    setGridSort({ col: ctxMenu.col!, dir: "asc" });
                    setCtxMenu(null);
                  }}
                >
                  按此列升序 ▲
                </button>
                <button
                  onClick={() => {
                    setGridSort({ col: ctxMenu.col!, dir: "desc" });
                    setCtxMenu(null);
                  }}
                >
                  按此列降序 ▼
                </button>
                {gridSort?.col === ctxMenu.col && (
                  <button
                    onClick={() => {
                      setGridSort(null);
                      setCtxMenu(null);
                    }}
                  >
                    取消排序
                  </button>
                )}
                <div className="ctx-sep" />
                <div className="ctx-title">
                  列筛选：
                  {result?.kind === "table" ? result.columns[ctxMenu.col] : ""}
                </div>
                <button onClick={() => void filterColByPrompt(ctxMenu.col!, "contains")}>
                  包含…
                </button>
                <button onClick={() => void filterColByPrompt(ctxMenu.col!, "equals")}>
                  等于…
                </button>
                <button onClick={() => void filterColByPrompt(ctxMenu.col!, "nequals")}>
                  不等于…
                </button>
                <button onClick={() => void filterColByPrompt(ctxMenu.col!, "range")}>
                  数值范围…
                </button>
                <button onClick={() => void filterColByPrompt(ctxMenu.col!, "empty")}>
                  为空
                </button>
                <button onClick={() => void filterColByPrompt(ctxMenu.col!, "notempty")}>
                  非空
                </button>
                {colFilters[ctxMenu.col] && (
                  <button onClick={() => clearColFilter(ctxMenu.col!)}>
                    清除该列筛选
                  </button>
                )}
                <div className="ctx-sep" />
              </>
            )}
            {ctxMenu.rows.length > 0 ? (
              <>
            <div className="ctx-title">复制选中 {ctxMenu.rows.length} 行</div>
            <button onClick={() => void copyRowsAs("json")}>复制为 JSON</button>
            <button
              onClick={() => void copyRowsAs("insert")}
            >
              复制为 INSERT 语句
            </button>
            <button
              onClick={() => void copyRowsAs("update")}
            >
              复制为 UPDATE 语句
              {result?.kind === "table" &&
              (result.primaryKeys?.length ?? 0) === 0
                ? result.columns.some((c) => c.toLowerCase() === "id")
                  ? "（按 ID 定位）"
                  : "（全列定位）"
                : ""}
            </button>
            <button onClick={() => void copyRowsAs("wherein")}>
              复制为 WHERE IN
            </button>
            <button onClick={() => void copyRowsAs("csv")}>
              复制为 CSV
            </button>
            <div className="ctx-sep" />
            <button
              className="danger"
              onClick={() => void handleDeleteSelectedRows()}
            >
              删除选中 {ctxMenu.rows.length} 行
            </button>
              </>
            ) : null}
          </TableContextMenuContainer>
        </>
      )}

      {editorMenu && (
        <ContextMenu
          x={editorMenu.x}
          y={editorMenu.y}
          onClose={() => setEditorMenu(null)}
          items={buildEditorMenu(editorMenu.hasSel)}
        />
      )}

      {tabContextMenu && (
        <ContextMenu
          x={tabContextMenu.x}
          y={tabContextMenu.y}
          onClose={() => setTabContextMenu(null)}
          items={tabContextMenuItems}
        />
      )}

      {dbPickerOpen && (
        <DbPicker
          tree={tree}
          // Highlight the row that matches whichever context the
          // picker was opened from: chat's own state when the chat
          // + menu opened it, otherwise the active SQL tab.
          activeConnId={dbPickerCallback ? (chatConnId ?? "") : (active?.connId ?? "")}
          activeDb={dbPickerCallback ? chatDb : (active?.db ?? null)}
          onSelect={dbPickerCallback ?? changeTabContext}
          onClose={() => {
            setDbPickerOpen(false);
            setDbPickerCallback(null);
          }}
        />
      )}

      {dbMemoryOpen && (
        <DbMemoryModal
          tree={tree}
          conns={allConns}
          activeConnId={chatConnId || active?.connId || selId || null}
          activeDb={chatDb !== undefined ? chatDb : (active?.db || null)}
          onClose={() => setDbMemoryOpen(false)}
        />
      )}

      {agentTraceOpen && (
        <AgentTraceModal
          onClose={() => setAgentTraceOpen(false)}
          activeConvId={convId || null}
          conversations={convs}
        />
      )}

      {tasksOpen && (
        <AgentTasksModal
          tasks={agentTasks}
          conversations={convs}
          onClose={() => setTasksOpen(false)}
          onCancel={(id) => void cancelTurn(id)}
          onOpen={(t, prefill) => void openTaskConv(t, prefill)}
        />
      )}

      <QuickOpenModal
        open={quickOpenOpen}
        onClose={() => setQuickOpenOpen(false)}
        tree={tree}
        onBrowseTable={(connId, db, table) => {
          setTargetFocus({ connId, db, table });
          void browseTable(connId, db, table);
        }}
        onSelectDb={(connId, db) => {
          setTargetFocus({ connId, db });
          if (onSelectDb) onSelectDb(connId, db);
        }}
        onNewQuery={(connId, db) => {
          setTargetFocus({ connId, db });
          if (onNewQuery) onNewQuery(connId, db);
        }}
      />

      <McpInstallModal
        open={mcpInstallOpen}
        onClose={() => setMcpInstallOpen(false)}
      />

      {dlg && (
        <div
          className="modal-mask"
          onMouseDown={() => closeDlg(dlg.kind === "confirm" ? false : null)}
        >
          <div className="modal dialog-modal" onMouseDown={(e) => e.stopPropagation()}>
            <h3>{dlg.title}</h3>
            {dlg.kind === "prompt" ? (
              <input
                id="dlg-input"
                defaultValue={dlg.def}
                autoFocus
                onKeyDown={(e) => {
                  const v = (e.target as HTMLInputElement).value;
                  if (e.key === "Enter") closeDlg(v);
                  if (e.key === "Escape") closeDlg(null);
                }}
              />
            ) : dlg.kind === "envType" ? (
              <>
                <input
                  id="env-name-input"
                  value={envDlgName}
                  autoFocus
                  placeholder="环境名称"
                  onChange={(e) => setEnvDlgName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter")
                      closeDlg({ name: envDlgName.trim(), dbType: envDlgType });
                    if (e.key === "Escape") closeDlg(null);
                  }}
                />
                <div className="seg">
                  <button
                    className={envDlgType === "mysql" ? "seg-on" : ""}
                    onClick={() => setEnvDlgType("mysql")}
                  >
                    MySQL
                  </button>
                  <button
                    className={envDlgType === "redis" ? "seg-on" : ""}
                    onClick={() => setEnvDlgType("redis")}
                  >
                    Redis
                  </button>
                </div>
              </>
            ) : dlg.kind === "groupForm" ? (
              (() => {
                const validEnvs = tree.environments.filter((e) => e.id !== "__ungrouped");
                const mysqlEnvs = validEnvs.filter((e) => getEnvEffectiveType(e) === "mysql");
                const redisEnvs = validEnvs.filter((e) => getEnvEffectiveType(e) === "redis");
                return (
                  <>
                    <label>
                      所属环境
                      <select
                        className="dlg-select"
                        value={groupDlgEnvId}
                        onChange={(e) => setGroupDlgEnvId(e.target.value)}
                      >
                        {mysqlEnvs.length > 0 && (
                          <optgroup label="🐬 MySQL 环境">
                            {mysqlEnvs.map((env) => (
                              <option key={env.id} value={env.id}>
                                🐬 {env.name}
                              </option>
                            ))}
                          </optgroup>
                        )}
                        {redisEnvs.length > 0 && (
                          <optgroup label="🔴 Redis 环境">
                            {redisEnvs.map((env) => (
                              <option key={env.id} value={env.id}>
                                🔴 {env.name}
                              </option>
                            ))}
                          </optgroup>
                        )}
                      </select>
                    </label>
                    <label>
                      分组名称
                      <input
                        id="group-name-input"
                        value={groupDlgName}
                        autoFocus
                        placeholder="请输入分组名称"
                        onFocus={(e) => e.target.select()}
                        onChange={(e) => setGroupDlgName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && groupDlgName.trim() && groupDlgEnvId) {
                            closeDlg({ name: groupDlgName.trim(), envId: groupDlgEnvId });
                          }
                          if (e.key === "Escape") closeDlg(null);
                        }}
                      />
                    </label>
                  </>
                );
              })()
            ) : (
              <p className="modal-msg" style={{ whiteSpace: "pre-wrap" }}>{dlg.message}</p>
            )}
            <div className="modal-actions">
              <button
                onClick={() => closeDlg(dlg.kind === "confirm" ? false : null)}
              >
                取消
              </button>
              <button
                className={`primary${dlg.kind === "confirm" && dlg.danger ? " danger" : ""}`}
                disabled={dlg.kind === "groupForm" && (!groupDlgName.trim() || !groupDlgEnvId)}
                onClick={() => {
                  if (dlg.kind === "prompt") {
                    const el = document.getElementById("dlg-input") as HTMLInputElement | null;
                    closeDlg(el ? el.value : dlg.def);
                  } else if (dlg.kind === "envType") {
                    closeDlg({ name: envDlgName.trim(), dbType: envDlgType });
                  } else if (dlg.kind === "groupForm") {
                    if (groupDlgName.trim() && groupDlgEnvId) {
                      closeDlg({ name: groupDlgName.trim(), envId: groupDlgEnvId });
                    }
                  } else {
                    closeDlg(true);
                  }
                }}
              >
                {dlg.kind === "confirm" && dlg.okText ? dlg.okText : "确定"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* AI write confirmation (ADR-AI-1 / ADR-AI-4). The turn is blocked on
          this answer, so there is no mask-click / Escape dismissal — an
          accidental click must not silently reject a pending write. */}
      {confirmQueue.length > 0 && (
        <div className="modal-mask">
          <div className="modal ai-confirm" onMouseDown={(e) => e.stopPropagation()}>
            <h3>AI 请求执行写操作</h3>
            <p className="modal-msg">{confirmQueue[0].reason}</p>
            <div className="ai-confirm-meta">
              连接：<b>{confirmQueue[0].connection}</b>
              {" · "}
              库：<b>{confirmQueue[0].db || "默认库"}</b>
              {confirmQueue.length > 1 && (
                <span className="ai-confirm-more">
                  还有 {confirmQueue.length - 1} 条待确认
                </span>
              )}
            </div>
            <pre className="ai-confirm-sql">{confirmQueue[0].sql}</pre>
            <p className="ai-confirm-warn">
              执行后无法自动撤销，请确认语句的 WHERE 条件与影响范围。
            </p>
            <div className="modal-actions">
              <button onClick={() => answerConfirm(false)}>拒绝</button>
              <button className="primary danger" onClick={() => answerConfirm(true)}>
                执行
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Chat 消息一键执行 SQL 二次确认弹窗（防误触） */}
      {chatSqlConfirm && (
        <div
          className="modal-mask"
          onClick={() => {
            const res = chatSqlConfirm.resolve;
            setChatSqlConfirm(null);
            res(false);
          }}
        >
          <div className="modal chat-sql-confirm-modal" onClick={(e) => e.stopPropagation()}>
            <div className="chat-sql-confirm-head">
              <div className="chat-sql-confirm-title-group">
                <span className="chat-sql-confirm-icon">{chatSqlConfirm.isWrite ? "⚠️" : "⚡"}</span>
                <span className="chat-sql-confirm-title">执行 SQL 确认</span>
                <span className={"chat-sql-confirm-badge " + (chatSqlConfirm.isWrite ? "write" : "read")}>
                  {chatSqlConfirm.isWrite ? "写操作 (写入/变更)" : "只读查询"}
                </span>
              </div>
              <button
                type="button"
                className="icon-btn"
                onClick={() => {
                  const res = chatSqlConfirm.resolve;
                  setChatSqlConfirm(null);
                  res(false);
                }}
                title="取消 (Esc)"
              >
                ×
              </button>
            </div>
            <div className="chat-sql-confirm-body">
              {/* 目标环境与数据库信息栏（对称单行） */}
              <div className="chat-sql-confirm-meta">
                <div className="chat-sql-confirm-meta-item">
                  <span className="chat-sql-confirm-meta-label">目标环境：</span>
                  <span className="chat-sql-confirm-meta-val">
                    {(() => {
                      const c = allConns.find((x) => x.id === chatSqlConfirm.connId);
                      return `${c?.db_type === "redis" ? "🔴 " : "🐬 "}${chatSqlConfirm.connName}`;
                    })()}
                  </span>
                </div>
                <span className="chat-sql-confirm-meta-divider">/</span>
                <div className="chat-sql-confirm-meta-item">
                  <span className="chat-sql-confirm-meta-label">目标数据库：</span>
                  <span className="chat-sql-confirm-meta-val db">
                    🗄 {chatSqlConfirm.db || "默认库"}
                  </span>
                </div>
              </div>

              {/* 待执行 SQL 预览 */}
              <div className="chat-sql-confirm-preview-wrap">
                <div className="chat-sql-confirm-preview-head">
                  <span>SQL STATEMENT</span>
                  <span>{chatSqlConfirm.sql.length} 字符</span>
                </div>
                <pre className="chat-sql-confirm-preview">{chatSqlConfirm.sql}</pre>
              </div>

              {/* 提示与警告 Banner */}
              <div className={"chat-sql-confirm-alert " + (chatSqlConfirm.isWrite ? "warn" : "info")}>
                <span>{chatSqlConfirm.isWrite ? "⚠️" : "💡"}</span>
                <span>
                  {chatSqlConfirm.isWrite
                    ? "警告：该语句包含写入/修改操作（INSERT / UPDATE / DELETE / REPLACE），确认后将在目标数据库直接生效，并自动留存审计日志。"
                    : "提示：即将向目标数据库发送此查询，执行结果将展示在下方数据结果区。"}
                </span>
              </div>
            </div>
            <div className="modal-actions" style={{ margin: 0, padding: "12px 18px 16px" }}>
              <button
                type="button"
                onClick={() => {
                  const res = chatSqlConfirm.resolve;
                  setChatSqlConfirm(null);
                  res(false);
                }}
              >
                取消
              </button>
              <button
                type="button"
                className={"primary" + (chatSqlConfirm.isWrite ? " danger" : "")}
                onClick={() => {
                  const res = chatSqlConfirm.resolve;
                  setChatSqlConfirm(null);
                  res(true);
                }}
                autoFocus
              >
                {chatSqlConfirm.isWrite ? "确认执行写操作" : "确认执行查询"}
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}

      {cellTip && (
        <div
          ref={cellTipRef}
          className="cell-tip"
          style={{ left: cellTip.x, top: cellTip.y, maxWidth: cellTip.maxW }}
        >
          {cellTip.text}
          <div className="cell-tip-hint">双击单元格查看完整内容</div>
        </div>
      )}

      {cellView && (
        <div className="modal-mask" onClick={() => setCellView(null)}>
          <div className="modal cell-view-modal" onClick={(e) => e.stopPropagation()}>
            <div className="cell-view-head">
              <span>
                {result?.kind === "table"
                  ? result.columns[cellView.ci] ?? `#${cellView.ci + 1}`
                  : `列 #${cellView.ci + 1}`}
                {" · "}第 {cellView.ri + 1} 行
              </span>
              <button className="icon-btn" onClick={() => setCellView(null)} title="关闭 (Esc)">
                ×
              </button>
            </div>
            <pre className="cell-view-body">{cellView.text}</pre>
            <div className="modal-actions">
              <span className="cell-view-meta">{cellView.text.length.toLocaleString()} 字符</span>
              <div className="spacer" />
              <button onClick={() => void copyText(cellView.text)}>复制</button>
              <button className="primary" onClick={() => setCellView(null)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {refView && (
        <div className="modal-mask" onClick={() => setRefView(null)}>
          <div
            className="modal cell-view-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="cell-view-head">
              <span>
                {(() => {
                  const l = refLabel(refView);
                  return `${l.icon} ${l.name} · ${l.db} · ${l.scope}`;
                })()}
              </span>
              <button
                className="icon-btn"
                onClick={() => setRefView(null)}
                title="关闭 (Esc)"
              >
                ×
              </button>
            </div>
            <pre className="cell-view-body">{refView.sql}</pre>
            <div className="modal-actions">
              <span className="cell-view-meta">
                {refView.sql.length.toLocaleString()} 字符
              </span>
              <div className="spacer" />
              <button onClick={() => void copyText(refView.sql)}>复制</button>
              <button className="primary" onClick={() => setRefView(null)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {showRestoreConfirm && (
        <div className="modal-mask" onClick={() => setShowRestoreConfirm(false)}>
          <div className="modal dialog-modal" onClick={(e) => e.stopPropagation()} style={{ width: 440 }}>
            <h3>从 Git 恢复数据确认</h3>
            <p className="modal-msg" style={{ marginTop: 12, lineHeight: 1.6 }}>
              即将从 Git 远端拉取最新加密备份并解密还原到本地。本地已选中的连接、模型配置、代码片段和历史记录将会按备份内容同步更新。是否确认继续？
            </p>
            <div className="modal-actions" style={{ marginTop: 18 }}>
              <button type="button" onClick={() => setShowRestoreConfirm(false)}>
                取消
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => void handleRestoreFromGit()}
              >
                确认恢复
              </button>
            </div>
          </div>
        </div>
      )}

      {versionModalOpen && (
        <div className="modal-mask" onClick={() => setVersionModalOpen(false)}>
          <div
            className="modal wide version-modal"
            onClick={(e) => e.stopPropagation()}
            style={{ width: 680, maxHeight: "80vh" }}
          >
            <div className="version-modal-head">
              <div className="version-head-title">
                <span>🕒</span>
                <span>Git 备份历史版本与回滚</span>
              </div>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setVersionModalOpen(false)}
                title="关闭 (Esc)"
              >
                ×
              </button>
            </div>

            <div className="version-modal-body" style={{ flex: 1, overflowY: "auto", padding: "12px 0" }}>
              {loadingVersions ? (
                <div style={{ textAlign: "center", padding: "40px 0", color: "var(--text-tertiary)" }}>
                  <span className="vendor-edit-cta-spinner" style={{ marginRight: 8 }} />
                  正在从 Git 仓库拉取历史备份提交记录…
                </div>
              ) : backupVersions.length === 0 ? (
                <div style={{ textAlign: "center", padding: "40px 20px", color: "var(--text-tertiary)" }}>
                  <div style={{ fontSize: 32, marginBottom: 8 }}>📦</div>
                  <div style={{ fontWeight: 600, color: "var(--text-primary)" }}>暂无历史备份版本</div>
                  <div style={{ fontSize: 12, marginTop: 4 }}>
                    请先在同步设置中执行「立即备份到 Git」以创建第一个历史版本节点。
                  </div>
                </div>
              ) : (
                <div className="version-list">
                  {backupVersions.map((v) => {
                    const isRolling = rollingBackHash === v.hash;
                    return (
                      <div key={v.hash} className="version-card">
                        <div className="version-card-main">
                          <div className="version-meta-row">
                            <span className="version-time">
                              {new Date(v.timestamp * 1000).toLocaleString()}
                            </span>
                            <span className="version-hash" title={v.hash}>
                              {v.short_hash}
                            </span>
                            {v.app_version && (
                              <span className="version-tag app-ver">v{v.app_version}</span>
                            )}
                          </div>
                          <div className="version-msg-row">
                            <span className="version-commit-msg">{formatCommitMsg(v.message)}</span>
                          </div>
                          {v.included_items.length > 0 && (
                            <div className="version-tags-row">
                              {v.included_items.map((it) => (
                                <span key={it} className="version-tag item-tag">
                                  {it === "connections"
                                    ? "连接"
                                    : it === "models"
                                    ? "模型配置"
                                    : it === "snippets"
                                    ? "片段"
                                    : it === "history"
                                    ? "历史"
                                    : it}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                        <div className="version-card-action">
                          <button
                            type="button"
                            className="sec-btn"
                            disabled={isRolling || !!rollingBackHash}
                            style={{ padding: "5px 14px", fontSize: 12 }}
                            onClick={() => void handleRollbackVersion(v)}
                          >
                            {isRolling ? (
                              <>
                                <span className="vendor-edit-cta-spinner" style={{ marginRight: 6 }} />
                                回滚中…
                              </>
                            ) : (
                              "回滚到此版本"
                            )}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="modal-actions" style={{ borderTop: "1px solid var(--border-soft)", paddingTop: 12 }}>
              <div style={{ fontSize: 11, color: "var(--text-tertiary)", flex: 1 }}>
                * 回滚将使用该 Commit 对应的加密备份还原当前设备配置
              </div>
              <button type="button" onClick={() => setVersionModalOpen(false)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {showUpdateModal && latestRelease && (
        <UpdateModal
          currentVersion={CURRENT_APP_VERSION}
          releaseInfo={latestRelease}
          onClose={() => setShowUpdateModal(false)}
        />
      )}
    </div>
    </div>
  );
}

function formatCommitMsg(msg: string): string {
  const m = msg.match(/^(chore\(backup\):\s*(?:encrypted backup at|加密备份于)?\s*)(\d{9,12})(.*)$/i);
  if (m) {
    const ts = parseInt(m[2], 10);
    if (!isNaN(ts)) {
      const d = new Date(ts * 1000);
      const pad = (n: number) => String(n).padStart(2, "0");
      const dateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      return `chore(backup): 加密备份于 ${dateStr}${m[3] || ""}`;
    }
  }
  return msg;
}

/// Serialize a table result to CSV with proper RFC-4180 quoting.
function fmtCell(c: unknown): string {
  return c == null ? "" : typeof c === "object" ? JSON.stringify(c) : String(c);
}

/** Type-based semantic color class helper (inspired by DBX dataGridTypeColorScheme). */
function getCellStyleClass(text: string, rawVal: unknown): string | undefined {
  if (text === "NULL" || rawVal === null || rawVal === undefined) return "cell--null";
  if (text === "true" || text === "false" || text === "TRUE" || text === "FALSE") return "cell--bool";
  if (/^-?\d+(\.\d+)?$/.test(text)) return "cell--num";
  if (
    /^\d{4}[-/]\d{2}[-/]\d{2}(\s+\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?$/.test(text) ||
    /^\d{2}:\d{2}:\d{2}$/.test(text)
  ) {
    return "cell--datetime";
  }
  if ((text.startsWith("{") && text.endsWith("}")) || (text.startsWith("[") && text.endsWith("]"))) {
    try {
      JSON.parse(text);
      return "cell--json";
    } catch {
      // not valid json, normal text
    }
  }
  return undefined;
}

function toCsv(columns: string[], rows: string[][]): string {
  const esc = (s: string) => {
    if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  };
  const lines = [columns.map(esc).join(",")];
  for (const row of rows) lines.push(row.map((c) => esc(c ?? "")).join(","));
  return lines.join("\r\n");
}

/// Export result as CSV. Tauri 2: open system Save dialog and write the file
/// via the fs plugin. Web's `<a download>` is silently intercepted in the
/// Tauri webview, so we must use the official dialog/fs plugins instead.
async function exportCsv(r: Extract<QueryOutput, { kind: "table" }>, ctx: BrowseCtx | null) {
  const csv = toCsv(r.columns, r.rows);
  const base = ctx ? `${ctx.db}.${ctx.table}` : "result";
  const path = await save({
    defaultPath: `${base}-${Date.now()}.csv`,
    filters: [{ name: "CSV", extensions: ["csv"] }],
  });
  if (!path) return; // user cancelled
  await writeTextFile(path, "\uFEFF" + csv);
}

/// Export result as Excel (.xlsx) using the SheetJS library.
async function exportExcel(r: Extract<QueryOutput, { kind: "table" }>, ctx: BrowseCtx | null) {
  // xlsx is dynamically imported so it doesn't bloat the main bundle.
  const XLSX = await import("xlsx");
  const ws = XLSX.utils.aoa_to_sheet([r.columns, ...r.rows]);
  const wb = XLSX.utils.book_new();
  const base = ctx ? `${ctx.db}.${ctx.table}` : "result";
  XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
  // Get binary as ArrayBuffer; cast to Uint8Array for fs plugin's writeFile.
  const ab = XLSX.write(wb, { bookType: "xlsx", type: "array" }) as ArrayBuffer;
  const path = await save({
    defaultPath: `${base}-${Date.now()}.xlsx`,
    filters: [{ name: "Excel", extensions: ["xlsx"] }],
  });
  if (!path) return;
  await writeFile(path, new Uint8Array(ab));
}

/// Export result as JSON. Tauri 2: same dialog+fs pattern as CSV.
async function exportJsonFile(r: Extract<QueryOutput, { kind: "table" }>, ctx: BrowseCtx | null) {
  const json = rowsToJson(r.columns, r.rows);
  const base = ctx ? `${ctx.db}.${ctx.table}` : "result";
  const path = await save({
    defaultPath: `${base}-${Date.now()}.json`,
    filters: [{ name: "JSON", extensions: ["json"] }],
  });
  if (!path) return;
  await writeTextFile(path, json);
}

/// Build a WHERE IN clause from the selected rows' values for a specific
/// column.  Duplicate values are de-duplicated to keep the clause concise.
function rowsToWhereIn(colName: string, colIndex: number, rows: string[][]): string {
  const escId = "`" + colName.replace(/`/g, "``") + "`";
  const seen = new Set<string>();
  const vals: string[] = [];
  for (const r of rows) {
    const v = r[colIndex] ?? "";
    if (!seen.has(v)) {
      seen.add(v);
      vals.push(sqlLit(v));
    }
  }
  // Wrap for readability when there are many values.
  if (vals.length <= 5) {
    return `${escId} IN (${vals.join(", ")})`;
  }
  return `${escId} IN (\n  ${vals.join(",\n  ")}\n)`;
}

/// Serialize a value exactly as MySQL would inline it: NULL keyword, TRUE/FALSE,
/// raw numbers, otherwise a single-quoted + escaped string. The backend emits
/// SQL NULL as the literal string "NULL", so it round-trips correctly.
function sqlLit(v: string): string {
  if (v === "NULL") return "NULL";
  const low = v.toLowerCase();
  if (low === "true") return "TRUE";
  if (low === "false") return "FALSE";
  if (/^-?\d+(\.\d+)?$/.test(v)) return v;
  return "'" + v.replace(/'/g, "''") + "'";
}

/// Selected rows -> pretty JSON array. Numbers/booleans/NULL are typed;
/// everything else stays a string (the grid has no column-type info).
function rowsToJson(columns: string[], rows: string[][]): string {
  const objs = rows.map((r) => {
    const o: Record<string, unknown> = {};
    columns.forEach((c, i) => {
      const v = r[i] ?? "";
      const low = v.toLowerCase();
      if (v === "NULL") o[c] = null;
      else if (low === "true") o[c] = true;
      else if (low === "false") o[c] = false;
      else if (/^-?\d+(\.\d+)?$/.test(v)) o[c] = Number(v);
      else o[c] = v;
    });
    return o;
  });
  return JSON.stringify(objs, null, 2);
}

/// Best-effort extraction of a single table name from a SQL statement's
/// FROM clause. Handles `FROM `table``, `FROM table`, `FROM db.table`, aliases, etc.
function extractTableFromSql(sql: string): string | null {
  if (!sql) return null;
  const clean = sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--.*$/gm, " ")
    .replace(/#.*$/gm, " ")
    .replace(/\s+/g, " ")
    .trim();

  const m = clean.match(
    /\bFROM\s+(?:`([^`]+)`|([a-zA-Z0-9_$]+))(?:\s*\.\s*(?:`([^`]+)`|([a-zA-Z0-9_$]+)))?/i
  );
  if (!m) return null;

  const secondPart = m[3] || m[4];
  const firstPart = m[1] || m[2];
  const table = secondPart || firstPart;
  return table || null;
}

function rowsToInsert(table: string, columns: string[], rows: string[][]): string {
  const escId = (c: string) => "`" + c.replace(/`/g, "``") + "`";
  const cols = columns.map(escId).join(", ");
  const tuples = rows
    .map((r) => "(" + r.map((v) => sqlLit(v ?? "")).join(", ") + ")")
    .join(",\n  ");
  return `INSERT INTO \`${table.replace(/`/g, "``")}\` (${cols}) VALUES\n  ${tuples};`;
}

function rowsToUpdate(
  table: string,
  columns: string[],
  pks: string[],
  rows: string[][]
): string {
  const escId = (c: string) => "`" + c.replace(/`/g, "``") + "`";
  const tname = table.replace(/`/g, "``");

  // Find column indices of primary keys (case-insensitive)
  const pkSet = new Set((pks || []).map((p) => p.toLowerCase()));
  const pkIdx: number[] = [];
  columns.forEach((c, i) => {
    if (pkSet.has(c.toLowerCase())) {
      pkIdx.push(i);
    }
  });

  // If no primary key was specified or found, check if there is an id column
  if (pkIdx.length === 0) {
    const idIndex = columns.findIndex((c) => {
      const low = c.toLowerCase();
      return low === "id" || low.endsWith("_id");
    });
    if (idIndex >= 0) {
      pkIdx.push(idIndex);
    }
  }

  return rows
    .map((r) => {
      let setCols: number[];
      let whereCols: number[];

      if (pkIdx.length > 0) {
        whereCols = pkIdx;
        setCols = columns
          .map((_, i) => i)
          .filter((i) => !pkIdx.includes(i));
        // Edge case: all columns in result are PKs (e.g. SELECT id FROM t)
        if (setCols.length === 0) {
          setCols = pkIdx;
        }
      } else {
        // Fallback when no PK at all: SET all columns, WHERE all columns
        setCols = columns.map((_, i) => i);
        whereCols = columns.map((_, i) => i);
      }

      const setClause = setCols
        .map((i) => `${escId(columns[i])} = ${sqlLit(r[i] ?? "")}`)
        .join(", ");
      const whereClause = whereCols
        .map((i) => `${escId(columns[i])} = ${sqlLit(r[i] ?? "")}`)
        .join(" AND ");

      return `UPDATE \`${tname}\` SET ${setClause} WHERE ${whereClause};`;
    })
    .join("\n");
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to legacy path */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function fmtTime(ts: number): string {
  try {
    return new Date(ts * 1000).toLocaleString();
  } catch {
    return "";
  }
}

function roleLabel(r: string) {
  return r === "user" ? "你" : r === "assistant" ? "AI" : "工具";
}

/// 进行中任务（turn）的本地缓冲（super-agent P2 并行任务）。键 = 会话 id
///（无会话时为 ""，与后端 conv_key 一致）。字段语义见 turnBufsRef 声明处。
interface TurnBuf {
  /// turn_id：chatTurn invoke 返回前事件可能先到，此时为 null。
  turnId: string | null;
  convId: string | null;
  items: ChatItem[];
  usage: TokenUsage | null;
}

/// Thousands separator for token counts — five-digit numbers are common and
/// unreadable unsegmented.
function fmtNum(n: number): string {
  return n.toLocaleString("en-US");
}

/// Rough char→token estimate for providers that don't report usage: CJK text
/// ≈ 1 token/char, other text ≈ 1 token per 4 chars. Fallback only — the real
/// numbers come from the provider's `usage` chunk (2026-08-12).
function estimateTokens(s: string): number {
  if (!s) return 0;
  const cjk = (s.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
  const rest = s.length - cjk;
  return Math.max(1, Math.ceil(cjk * 1.2 + rest / 4));
}

/// Collapse a SQL reference to a single chip-sized line. Whitespace is
/// flattened so a multi-line statement still reads as one glance-able preview.
function refPreview(sql: string, max = 56): string {
  const one = sql.replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max) + "…" : one;
}

/// Human label for a guardrail verdict stored in the audit trail.
function auditLabel(d: string): string {
  switch (d) {
    case "write-approved":
      return "已批准";
    case "write-rejected":
      return "已拒绝";
    case "write-expired":
      return "已超时";
    case "deny":
      return "已阻断";
    case "manual":
      return "手动执行";
    default:
      return d;
  }
}
