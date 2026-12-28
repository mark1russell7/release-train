// The false providers of OpenTelemetry for the tests of the procedures. The package starts no SDK, so its tests have none.
import { AsyncLocalStorage } from "node:async_hooks";
import { context, logs, metrics, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import type { Context, ContextManager, LoggerProvider, LogRecord, MeterProvider, TracerProvider } from "@opentelemetry/api";

/** One span of the capture. `parent` is the name of the span that was active at its start. */
export interface CapturedSpan {
  name: string;
  parent: string | null;
  attributes: Record<string, unknown>;
  status?: unknown;
  ended: boolean;
}

/** One value of a metric. */
export interface CapturedPoint {
  metric: string;
  value: number;
  attributes: Record<string, unknown>;
}

/** The signals that the code sent. `span` is the name of the active span of a log record. */
export interface Capture {
  spans: CapturedSpan[];
  points: CapturedPoint[];
  records: { record: LogRecord; span: string | null }[];
  /** This function removes the false providers. */
  stop(): void;
}

/** This function registers false providers and gives the signals that they get. */
export function captureSignals(): Capture {
  const spans: CapturedSpan[] = [];
  const points: CapturedPoint[] = [];
  const records: Capture["records"] = [];
  const names = new WeakMap<object, CapturedSpan>();
  const activeSpan = (ctx: Context): string | null => {
    const span = trace.getSpan(ctx);
    return span === undefined ? null : (names.get(span)?.name ?? null);
  };
  const store = new AsyncLocalStorage<Context>();
  const manager: ContextManager = {
    active: () => store.getStore() ?? ROOT_CONTEXT,
    with: (ctx, fn, self, ...rest) => store.run(ctx, () => fn.call(self as ThisParameterType<typeof fn>, ...rest)),
    bind: (_ctx, target) => target,
    enable: () => manager,
    disable: () => manager,
  };
  const startSpan = (name: string, options?: { attributes?: Record<string, unknown> }, ctx: Context = context.active()) => {
    const span: CapturedSpan = { name, parent: activeSpan(ctx), attributes: { ...options?.attributes }, ended: false };
    spans.push(span);
    const api = {
      spanContext: () => ({ traceId: "1".repeat(32), spanId: "2".repeat(16), traceFlags: 1 }),
      setAttribute: (key: string, value: unknown) => ((span.attributes[key] = value), api),
      setAttributes: (more: Record<string, unknown>) => (Object.assign(span.attributes, more), api),
      setStatus: (status: unknown) => ((span.status = status), api),
      addEvent: () => api,
      recordException: () => undefined,
      updateName: () => api,
      isRecording: () => true,
      end: () => void (span.ended = true),
    };
    names.set(api, span);
    return api;
  };
  const startActiveSpan = (name: string, options: { attributes?: Record<string, unknown> }, fn: (span: unknown) => unknown): unknown => {
    const span = startSpan(name, options);
    return context.with(trace.setSpan(context.active(), span as unknown as Parameters<typeof trace.setSpan>[1]), () => fn(span));
  };
  const write = (metric: string) => (value: number, attributes: Record<string, unknown> = {}): void => void points.push({ metric, value, attributes });
  const recorder = (metric: string) => ({ record: write(metric) });
  const adder = (metric: string) => ({ add: write(metric) });
  context.setGlobalContextManager(manager);
  trace.setGlobalTracerProvider({ getTracer: () => ({ startSpan, startActiveSpan }) } as unknown as TracerProvider);
  metrics.setGlobalMeterProvider({ getMeter: () => ({ createGauge: recorder, createHistogram: recorder, createCounter: adder }) } as unknown as MeterProvider);
  logs.setGlobalLoggerProvider({ getLogger: () => ({ enabled: () => true, emit: (record: LogRecord) => void records.push({ record, span: activeSpan(context.active()) }) }) } as unknown as LoggerProvider);
  return {
    spans,
    points,
    records,
    stop: () => {
      context.disable();
      trace.disable();
      metrics.disable();
      logs.disable();
    },
  };
}
