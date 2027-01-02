// Activity definition - metadata for each activity type
export interface ActivityDefinition {
  type: string;
  label: string;
  category: ActivityCategory;
  icon: string;
  color: string;
  description: string;
  properties: PropertySchema[];
  outputs: OutputSchema[];
}

export type ActivityCategory = 'browser' | 'desktop' | 'uia' | 'ai' | 'data' | 'flow' | 'file' | 'http' | 'image' | 'table' | 'system' | 'crypto' | 'mail' | 'db' | 'office' | 'python';

export interface PropertySchema {
  name: string;
  label: string;
  /**
   * element = 元素对象字段：面板上从元素库选一个**元素对象引用**（elementId），
   * 也可切换成手写选择器（selector + selectorType）。所有取元素的浏览器组件都用它，
   * 这样一个「固定的元素对象」被多处引用，重拾一次即全局生效。
   * selector 为历史类型，行为与 element 相同（老流程 JSON 兼容）。
   * page = 网页对象字段：面板上从「当前网页对象」或网页对象变量里选一个
   * （写入 {{变量}}），执行前由 element-ref.resolvePageRef 统一解析成 pageId。
   */
  type: 'string' | 'number' | 'boolean' | 'select' | 'expression' | 'variable' | 'code' | 'selector' | 'element' | 'desktopElement' | 'page' | 'textarea';
  defaultValue?: any;
  /** readonly 是为了让组件定义能用 as const（选项列表是常量，不该被就地改） */
  options?: readonly { label: string; value: string }[];
  required?: boolean;
  placeholder?: string;
  description?: string;
  group?: string;
}

export interface OutputSchema {
  name: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'object' | 'array';
}

// Workflow data model
export interface WorkflowData {
  id: string;
  name: string;
  description: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  variables: Variable[];
  elements?: RpaElement[];
  createdAt: string;
  updatedAt: string;
}

// Element library (影刀式：拾取的元素可命名复用)
export interface ElementCandidate {
  selector: string;
  type: 'css' | 'xpath';
  matchCount?: number;
}

export interface RpaElement {
  id: string;
  name: string;
  description?: string;
  selector: string;
  selectorType: 'css' | 'xpath' | 'text' | 'desktop';
  candidates: ElementCandidate[];
  tag?: string;
  text?: string;
  pageUrl?: string;
  /** 相似元素组（影刀式列表项）：selector 匹配整组，组件用「第几个」取其中一个 */
  similar?: boolean;
  /** 组大小（similar 时有效；普通元素为 1 或未校验） */
  similarCount?: number;
  /** 元素来源：web（浏览器拾取，默认） / desktop（UIA 桌面元素） */
  kind?: 'web' | 'desktop';
  /** kind=desktop 时的 UIA 定位描述符（窗口锚点 + 逐层路径） */
  desktop?: DesktopElementDescriptor;
  /** 桌面元素的可读摘要（控制类型、名称、窗口标题等），用于列表展示 */
  desktopInfo?: {
    controlType?: string;
    name?: string;
    automationId?: string;
    windowTitle?: string;
    processName?: string;
    patterns?: string[];
  };
  createdAt: string;
  updatedAt?: string;
}

/** 桌面元素（UIA）路径的一层：索引 + 锚点；窗口移动/改名时可回退重定位 */
export interface DesktopPathLevel {
  controlType: string;
  name: string;
  automationId: string;
  className: string;
  index: number;
}

/** 桌面元素所属窗口锚点 */
export interface DesktopWindowRef {
  hwnd: number;
  title: string;
  className?: string;
  processName?: string;
  pid?: number;
  bounds?: { x: number; y: number; width: number; height: number };
}

/** UIA 元素定位描述符（后端 uia.* 命令接受的格式） */
export interface DesktopElementDescriptor {
  window: DesktopWindowRef;
  path: DesktopPathLevel[];
}

/**
 * 网页对象（「获取网页对象」组件产出的值）：存进变量后可被后续组件当 pageId 用。
 */
export interface PageObject {
  pageId: string;
  title?: string;
  url?: string;
  kind?: string;
}

/**
 * 元素对象（「获取元素对象」组件 / 直接引用元素库元素产出的值）：
 * 存进变量后可传给任何取元素的组件（选择器字段写 {{变量名}}）。
 */
export interface ElementObject {
  /** 来自元素库时是元素 id，手写选择器时为 undefined */
  elementId?: string;
  name?: string;
  selector: string;
  selectorType: 'css' | 'xpath' | 'text';
  pageId?: string;
  /** 页面中匹配到的数量（0 = 未校验；获取元素对象会填） */
  matchCount?: number;
  /** 相似元素组（一个选择器匹配多个同类元素，配合「第几个」使用） */
  similar?: boolean;
  /** 取组里第几个（1 起；不填 = 第 1 个） */
  index?: number;
}

export interface WorkflowNode {
  id: string;
  type: string;
  position: { x: number; y: number };
  data: {
    label: string;
    activityType: string;
    config: Record<string, any>;
    outputs: Record<string, any>;
  };
}

export interface WorkflowEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
  label?: string;
}

export interface Variable {
  name: string;
  /** page/element = 网页对象/元素对象变量（由「获取网页对象」「获取元素对象」产出，可跨组件传递） */
  type: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'page' | 'element';
  defaultValue?: any;
  /** 最近一次运行的终值，只用于变量表展示；不会作为下一次运行的初值（初值始终是 defaultValue） */
  lastValue?: any;
  description?: string;
}

// Runtime types
export type RunStatus = 'idle' | 'running' | 'paused' | 'stopped' | 'error' | 'completed' | 'partial';

/** 一次运行里未处理失败的步骤摘要（步骤在循环里多次失败时合并为一条并计数）。 */
export interface FailedStep {
  nodeId: string;
  label: string;
  activityType: string;
  error: string;
  count: number;
}

/** 引擎一次运行的结果摘要：完成但有失败步骤时 outcome 为 partial。 */
export interface RunSummary {
  outcome: 'success' | 'partial' | 'stopped';
  failedSteps: FailedStep[];
}

export interface LogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'success';
  message: string;
  nodeId?: string;
}

// Scheduled task (定时触发器)
export interface ScheduleTask {
  id: string;
  name: string;
  workflowPath: string;
  type: 'daily' | 'weekly' | 'interval' | 'once' | 'cron';
  time?: string;
  weekday?: number;
  minutes?: number;
  cron?: string;
  fireAt?: string;
  enabled: boolean;
  /** 失败后额外重试次数（0/未填 = 不重试） */
  retryTimes?: number;
  /** 重试间隔秒（默认 30） */
  retryIntervalSeconds?: number;
  /** 连续失败达到这个次数就自动停用（0/未填 = 不停用） */
  disableAfterFailures?: number;
  /** 连续失败次数（成功清零），调度器维护 */
  consecutiveFailures?: number;
  lastRun?: {
    at: string;
    success: boolean;
    message: string;
    /** success 无法表达“完成但有失败步骤”时用 outcome 区分；旧数据没有该字段。 */
    outcome?: SchedulerRunOutcome;
    failedSteps?: FailedStep[];
    attempt?: number;
    totalAttempts?: number;
    durationMs?: number;
    /** 这次运行的日志文件名（在任务的运行日志目录里） */
    logFile?: string;
  };
  createdAt: string;
}

/** 定时任务终态：partial 表示流程跑完但存在未处理失败步骤（仍按失败参与重试/连续失败统计）。 */
export type SchedulerRunOutcome = 'success' | 'partial' | 'failed' | 'cancelled';

/** 定时任务的一次运行记录（含重试的每一次尝试）；正文在日志文件里 */
export interface ScheduleRunRecord {
  file: string;
  startedAt: string;
  endedAt?: string;
  success?: boolean;
  message?: string;
  outcome?: SchedulerRunOutcome;
  failedSteps?: FailedStep[];
  attempt: number;
  totalAttempts: number;
}

// Activity category display info
export interface CategoryInfo {
  key: ActivityCategory;
  label: string;
  icon: string;
  color: string;
}
