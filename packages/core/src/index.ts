/** Core 公共入口；采集插件通过子路径单独引入，避免把所有能力强行装进主入口。 */
export { Tracker, createTracker } from './tracker';
export { ContextManager } from './context';
export { detectEnv, getPageTitle, getPageUrl } from './environment';
export { TrackerError } from './errors';
export { QueueManager } from './queue';
export type {
  CloseOptions,
  EnvironmentInfo,
  EventInput,
  FlushResult,
  JsonObject,
  JsonPrimitive,
  JsonValue,
  PluginContext,
  ReportEvent,
  Result,
  TrackerConfig,
  TrackerErrorCode,
  TrackerErrorShape,
  TrackerPlugin,
} from './types';

export { Tracker as default } from './tracker';
