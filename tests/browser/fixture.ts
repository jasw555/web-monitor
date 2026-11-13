import { Tracker } from '../../packages/core/src';
import type { EventInput, PluginContext, TrackerPlugin } from '../../packages/core/src/types';
import { ActionPlugin } from '../../packages/plugin-action/src';
import { ErrorPlugin } from '../../packages/plugin-error/src';
import { NetworkPlugin } from '../../packages/plugin-network/src';
import { PerformancePlugin } from '../../packages/plugin-performance/src';

interface NativeTiming {
  readonly duration: number;
  readonly interactionId: number;
}

export interface BrowserHarness {
  readonly Tracker: typeof Tracker;
  readonly ActionPlugin: typeof ActionPlugin;
  readonly ErrorPlugin: typeof ErrorPlugin;
  readonly NetworkPlugin: typeof NetworkPlugin;
  readonly PerformancePlugin: typeof PerformancePlugin;
  readonly events: EventInput[];
  readonly nativeTimings: NativeTiming[];
  businessErrors: number;
  trustedInput: boolean;
  install(plugin: TrackerPlugin): void;
  cleanup(): void;
}

declare global {
  interface Window {
    sdk: BrowserHarness;
  }
}

const events: EventInput[] = [];
const cleanups: Array<() => void> = [];
const context: PluginContext = {
  report(input: EventInput): { readonly ok: true; readonly value: undefined } {
    events.push(input);
    return { ok: true, value: undefined };
  },
  addListener(
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: AddEventListenerOptions | boolean,
  ): () => void {
    target.addEventListener(type, listener, options);
    const cleanup = (): void => target.removeEventListener(type, listener, options);
    cleanups.push(cleanup);
    return cleanup;
  },
};

window.sdk = {
  Tracker,
  ActionPlugin,
  ErrorPlugin,
  NetworkPlugin,
  PerformancePlugin,
  events,
  nativeTimings: [],
  businessErrors: 0,
  trustedInput: false,
  install(plugin: TrackerPlugin): void {
    const cleanup = plugin.apply(context);
    if (cleanup) cleanups.push(cleanup);
  },
  cleanup(): void {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  },
};
