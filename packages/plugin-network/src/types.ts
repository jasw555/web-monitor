export type JsonValue = string | number | boolean | null | JsonObject | readonly JsonValue[];
export interface JsonObject {
  [key: string]: JsonValue;
}
export interface PluginContext {
  report(input: { readonly event_type: string; readonly payload?: JsonObject }): unknown;
}
export interface NetworkPluginOptions {
  readonly slowThresholdMs?: number;
  readonly unresponsiveThresholdMs?: number;
  readonly ignoreUrls?: readonly (string | RegExp)[];
}
export type RequestOutcome =
  'pending' | 'success' | 'http_error' | 'network_error' | 'timeout' | 'aborted' | 'opaque';
export interface RequestResult {
  readonly outcome: RequestOutcome;
  readonly status: number;
  readonly reason?: string;
}
export interface RequestInfoSnapshot {
  readonly url: string;
  readonly method: string;
  readonly transport: 'fetch' | 'xhr';
}
export type Completion = (result: RequestResult) => void;
export type Subscriber = (request: RequestInfoSnapshot) => Completion | undefined;
