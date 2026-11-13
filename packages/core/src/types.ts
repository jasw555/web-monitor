/** JSON 协议允许的原子值。 */
export type JsonPrimitive = string | number | boolean | null;

/** 递归 JSON 值；与 SDK 运行时的序列化校验保持一致。 */
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];

/** 不限制业务键名、但限制值为递归 JSON 数据的对象。 */
export interface JsonObject {
  [key: string]: JsonValue;
}

/** @deprecated 请使用 `JsonPrimitive`。 */
export type Primitive = JsonPrimitive;

/**
 * 同步 API 的统一返回类型。
 *
 * SDK 将配置、插件和入队失败作为数据返回，调用方可以通过 `ok` 分支显式处理，
 * 不需要依赖 try/catch 才能判断监控功能是否执行成功。
 */
export type Result<T, E> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

/** 同步 API 与异步刷新可能返回的稳定错误码。 */
export type TrackerErrorCode =
  | 'INVALID_CONFIG'
  | 'INVALID_EVENT'
  | 'NOT_INITIALIZED'
  | 'ALREADY_INITIALIZED'
  | 'SDK_CLOSED'
  | 'DUPLICATE_PLUGIN'
  | 'PLUGIN_ERROR'
  | 'QUEUE_FULL'
  | 'NETWORK_ERROR'
  | 'ABORTED'
  | 'TIMEOUT'
  | 'PERSISTENCE_ERROR'
  | 'UNSUPPORTED_TRANSPORT';

/** 可跨包传递的类型化错误形状；`code` 适合程序判断，`message` 便于日志定位。 */
export interface TrackerErrorShape {
  readonly code: TrackerErrorCode;
  readonly message: string;
  readonly cause?: unknown;
}

/**
 * Tracker 初始化配置。
 *
 * `sampleRate` 在 `init` 时只随机一次，之后整个实例复用同一个采样结果；
 * `beforeReport` 返回 `null` 可以丢弃事件，抛出的异常会被 SDK 封装为 `PLUGIN_ERROR`。
 */
export interface TrackerConfig {
  readonly appId: string;
  readonly reportUrl: string;
  readonly sampleRate: number;
  readonly beforeReport?: (event: ReportEvent) => ReportEvent | null | void;
  readonly persistQueue?: boolean;
}

/** 关闭选项；flush=false 停止采集并丢弃当前实例的待发送和离线队列。 */
export interface CloseOptions {
  readonly timeout?: number;
  readonly flush?: boolean;
}

/**
 * 插件或业务调用 `report` 时使用的事件输入。
 *
 * `payload` 保存事件专属数据，`tags` 和 `extra` 会分别参与全局到单事件的合并。
 */
export interface EventInput {
  readonly event_type: string;
  readonly payload?: JsonObject;
  readonly tags?: JsonObject;
  readonly extra?: JsonObject;
}

/**
 * 使用协议字段命名的上报事件信封。
 *
 * 信封字段由 Tracker 生成并保护，插件和业务数据放在 `payload`；最终请求体会以
 * `{ app_id, events }` 的形式批量发送。
 */
export interface ReportEvent {
  readonly event_id: string;
  readonly app_id: string;
  readonly event_type: string;
  readonly timestamp: number;
  readonly device_id: string;
  readonly session_id: string;
  readonly page_url: string;
  readonly page_title?: string;
  readonly os?: string;
  readonly browser?: string;
  readonly screen_resolution?: string;
  readonly viewport?: string;
  readonly sdk_version: string;
  readonly tags: JsonObject;
  readonly extra: JsonObject;
  readonly payload: JsonObject;
}

/**
 * `flush` 的非 reject 结果。
 *
 * `sent` 只统计已经确认成功并从内存队列移除的事件；超时、取消和网络错误也会
 * 通过此结构返回，而不会让调用方收到未处理的 Promise rejection。
 */
export interface FlushResult {
  readonly success: boolean;
  readonly sent: number;
  readonly error?: TrackerErrorShape;
}

/**
 * 插件运行时上下文。
 *
 * 插件通过 `report` 写入统一事件，通过 `addListener` 注册可自动清理的监听器，
 * 不需要直接持有 Tracker 或改写 SDK 内部队列。
 */
export interface PluginContext {
  report(input: EventInput): Result<void, TrackerErrorShape>;
  addListener(
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: AddEventListenerOptions | boolean,
  ): () => void;
}

/**
 * 可注册到 Tracker 的插件契约。
 *
 * `apply` 在插件生效时调用，可以返回 cleanup；Tracker 关闭时会统一执行 cleanup。
 */
export interface TrackerPlugin {
  readonly name: string;
  apply(context: PluginContext): void | (() => void);
}

/** init 阶段采集的低基数环境维度；字段缺失时保持 `undefined`，不阻断初始化。 */
export interface EnvironmentInfo {
  readonly os?: string;
  readonly browser?: string;
  readonly screen_resolution?: string;
  readonly viewport?: string;
}

/** 浏览器 Storage 的最小结构，便于 SSR、隐私模式和测试注入内存实现。 */
export interface StorageLike {
  readonly length?: number;
  getItem(key: string): string | null;
  key?(index: number): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
