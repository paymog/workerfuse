import { EmailMessage } from "cloudflare:email";
import { formatRowCaps, parseRowCaps, rowCaps, type GuardCommand, type GuardConfig, type GuardLimits, type OpenPause, type ResumeCommand, type RunReport } from "../shared/protocol";
import { resumeToken } from "../shared/resume";
import { GUARD_VERSION } from "../shared/version";

interface Env {
  CF_API_TOKEN: string;
  ACCOUNT_ID: string;
  GUARD_NAME?: string;
  HOURLY_LIMIT_USD: string;
  DAILY_LIMIT_USD: string;
  SKIP: string;
  DRY_RUN: string;
  STORAGE_LIMIT_USD: string;
  D1_ROWS_PER_DAY?: string;
  ALERT_FROM: string;
  ALERT_TO: string;
  ALERT: SendEmail;
  CONTROL_URL?: string;
  CONTROL_KEY?: string;
  STATE?: KVNamespace;
  RECORD_ONLY?: boolean;
}

type RunEnv = Env & { report?: RunReport };

function config(value: unknown): GuardConfig {
  if (typeof value !== "object" || value === null || !("plan" in value) || !("limits" in value)) throw new Error("Invalid control config");
  if (value.plan !== "active" && value.plan !== "lapsed") throw new Error("Invalid control plan");
  const limits = value.limits;
  if (limits !== null) {
    if (typeof limits !== "object" || Array.isArray(limits)) throw new Error("Invalid control limits");
    const fields = limits as Record<string, unknown>;
    for (const key of ["hourlyUsd", "dailyUsd", "storageUsd"] as const) {
      const amount = fields[key];
      if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) throw new Error("Invalid control limit");
    }
    if (!("skip" in limits) || !Array.isArray(limits.skip) || !limits.skip.every((s: unknown) => typeof s === "string") || !("dryRun" in limits) || typeof limits.dryRun !== "boolean") throw new Error("Invalid control settings");
    if ("d1RowsPerDay" in limits) rowCaps(limits.d1RowsPerDay);
  }
  const commands: GuardCommand[] = [];
  if ("commands" in value && Array.isArray(value.commands)) {
    for (const command of value.commands) {
      if (typeof command !== "object" || command === null || !["pause", "resume"].includes(command.type) ||
          typeof command.id !== "string" || !/^[a-f0-9-]{36}$/.test(command.id) ||
          typeof command.scriptName !== "string" || !/^[a-z0-9_][a-z0-9_-]*$/.test(command.scriptName)) throw new Error("Invalid control command");
      if (command.type === "resume" && ![command.versionId, command.stubVersionId].every(v => typeof v === "string" && /^[a-f0-9-]{36}$/.test(v))) throw new Error("Invalid resume command");
      commands.push(command as GuardCommand);
    }
  }
  const openPauses: OpenPause[] = [];
  if ("openPauses" in value && Array.isArray(value.openPauses)) {
    for (const pause of value.openPauses) {
      if (typeof pause !== "object" || pause === null || ![pause.id, pause.stubVersionId].every(v => typeof v === "string" && /^[a-f0-9-]{36}$/.test(v)) ||
          typeof pause.scriptName !== "string" || !/^[a-z0-9_][a-z0-9_-]*$/.test(pause.scriptName)) throw new Error("Invalid open pause");
      openPauses.push({ id: pause.id, scriptName: pause.scriptName, stubVersionId: pause.stubVersionId });
    }
  }
  return { plan: value.plan, limits: limits as GuardLimits | null, commands, openPauses };
}

const API = "https://api.cloudflare.com/client/v4";
const STUB_TAG = "workerfuse-stub";
function self(env: Env): string {
  return env.GUARD_NAME || "workerfuse";
}
const UNATTRIBUTED = "(unattributed)";
let warnedControlUrl = false;

// List prices per unit. Included allowances are ignored on purpose, so a runaway trips early.
const PRICE = {
  workerReq: 0.3e-6,
  workerCpuMs: 0.02e-6,
  doReq: 0.15e-6,
  doGbS: 12.5e-6,
  rowRead: 0.001e-6,
  rowWrite: 1e-6,
  doKvRead: 0.2e-6,
  doKvWrite: 1e-6,
  kvRead: 0.5e-6,
  kvWrite: 5e-6,
  r2A: 4.5e-6,
  r2B: 0.36e-6,
  queueOp: 0.4e-6,
  neuron: 0.011e-3,
  ctCpuS: 20e-6,
  ctMemByteS: 2.5e-6 / 2 ** 30,
  ctDiskByteS: 0.07e-6 / 1e9,
  ctEgressByte: 0.05 / 1e9,
  browserMs: 0.09 / 3600_000,
  wfStep: 0.8 / 100_000,
  vectorDimQueried: 0.01 / 1e6,
  pipelineByte: (0.04 + 0.06) / 1e9,
  r2ByteMonth: 0.015 / 1e9,
  d1ByteMonth: 0.75 / 1e9,
  doByteMonth: 0.2 / 1e9,
  kvByteMonth: 0.5 / 1e9,
  vectorDimMonth: 0.05 / 1e8,
};
const R2_CLASS_B: Record<string, true> = { GetObject: true, HeadObject: true, HeadBucket: true, UsageSummary: true, GetBucketEncryption: true, GetBucketLocation: true, GetBucketCors: true, GetBucketLifecycleConfiguration: true };
const R2_FREE: Record<string, true> = { DeleteObject: true, DeleteObjects: true, DeleteBucket: true, AbortMultipartUpload: true };

const QUERY = `query($a:String!,$s:Time!){viewer{accounts(filter:{accountTag:$a}){
w:workersInvocationsAdaptive(limit:10000,filter:{datetime_geq:$s}){sum{requests cpuTimeUs} dimensions{scriptName datetimeFiveMinutes}}
doi:durableObjectsInvocationsAdaptiveGroups(limit:10000,filter:{datetime_geq:$s}){sum{requests} dimensions{namespaceId datetimeFiveMinutes}}
dop:durableObjectsPeriodicGroups(limit:10000,filter:{datetime_geq:$s}){sum{duration rowsRead rowsWritten storageReadUnits storageWriteUnits storageDeletes inboundWebsocketMsgCount} dimensions{namespaceId datetimeFiveMinutes}}
d1:d1AnalyticsAdaptiveGroups(limit:10000,filter:{datetime_geq:$s}){sum{rowsRead rowsWritten} dimensions{databaseId datetimeFiveMinutes}}
kv:kvOperationsAdaptiveGroups(limit:10000,filter:{datetime_geq:$s}){sum{requests} dimensions{namespaceId actionType datetimeFiveMinutes}}
r2:r2OperationsAdaptiveGroups(limit:10000,filter:{datetime_geq:$s}){sum{requests} dimensions{bucketName actionType datetimeFiveMinutes}}
q:queueMessageOperationsAdaptiveGroups(limit:10000,filter:{datetime_geq:$s}){sum{billableOperations} dimensions{queueId datetimeFiveMinutes}}
ai:aiInferenceAdaptiveGroups(limit:10000,filter:{datetime_geq:$s}){sum{totalNeurons} dimensions{datetimeFiveMinutes}}
ct:containersUsageAdaptiveGroups(limit:10000,filter:{datetime_geq:$s}){sum{cpuTimeSec allocatedMemory allocatedDisk txBytes} dimensions{applicationId datetimeFiveMinutes}}
br:browserRenderingBrowserTimeUsageAdaptiveGroups(limit:10000,filter:{datetime_geq:$s}){sum{totalSessionDurationMs} dimensions{sessionId datetimeFiveMinutes}}
wf:workflowsAdaptiveGroups(limit:10000,filter:{datetime_geq:$s}){count sum{allStepCount cpuTime} dimensions{workflowName eventType datetimeFiveMinutes}}
vq:vectorizeV2QueriesAdaptiveGroups(limit:10000,filter:{datetime_geq:$s}){sum{queriedVectorDimensions} dimensions{indexName datetimeFiveMinutes:datetimeMinute}}
pl:pipelinesIngestionAdaptiveGroups(limit:10000,filter:{datetime_geq:$s}){sum{ingestedBytes} dimensions{datetimeFiveMinutes}}
ag:aiGatewayRequestsAdaptiveGroups(limit:10000,filter:{datetime_geq:$s,provider_neq:"workers-ai"}){sum{cost} dimensions{gateway datetimeFiveMinutes}}
}}}`;

type Row<S> = { sum: S; dimensions: Record<string, string> & { datetimeFiveMinutes: string } };
interface Usage {
  w: Row<{ requests: number; cpuTimeUs: number }>[];
  doi: Row<{ requests: number }>[];
  dop: Row<{ duration: number; rowsRead: number; rowsWritten: number; storageReadUnits: number; storageWriteUnits: number; storageDeletes: number; inboundWebsocketMsgCount: number }>[];
  d1: Row<{ rowsRead: number; rowsWritten: number }>[];
  kv: Row<{ requests: number }>[];
  r2: Row<{ requests: number }>[];
  q: Row<{ billableOperations: number }>[];
  ai: Row<{ totalNeurons: number }>[];
  ct: Row<{ cpuTimeSec: number; allocatedMemory: number; allocatedDisk: number; txBytes: number }>[];
  br: Row<{ totalSessionDurationMs: number }>[];
  wf: (Row<{ allStepCount: number; cpuTime: number }> & { count: number })[];
  vq: Row<{ queriedVectorDimensions: number }>[];
  pl: Row<{ ingestedBytes: number }>[];
  ag: Row<{ cost: number }>[];
}

interface Binding {
  type: string;
  id?: string;
  namespace_id?: string;
  bucket_name?: string;
  queue_name?: string;
  index_name?: string;
}

// Retries only reads: a repeated write could deploy a pause stub twice.
async function fetchRetry(url: string, init: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, init);
      if (res.status < 500 || attempt === 3) return res;
    } catch (e) {
      if (attempt === 3) throw e;
    }
    await new Promise(resolve => setTimeout(resolve, 500 * attempt));
  }
}

async function cf<T>(env: Env, path: string, init: RequestInit = {}): Promise<T> {
  const req = { ...init, headers: { authorization: `Bearer ${env.CF_API_TOKEN}`, ...init.headers } };
  const res = await (init.method && init.method !== "GET" ? fetch(API + path, req) : fetchRetry(API + path, req));
  const body = (await res.json()) as { success: boolean; result: T; errors: unknown };
  if (!body.success) throw new Error(`${init.method ?? "GET"} ${path}: ${JSON.stringify(body.errors)}`, { cause: { status: res.status, errors: body.errors } });
  return body.result;
}

async function graphql<T>(env: Env, query: string, variables: Record<string, string>): Promise<T> {
  const res = await fetchRetry(`${API}/graphql`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.CF_API_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ query, variables: { a: env.ACCOUNT_ID, ...variables } }),
  });
  const body = (await res.json()) as { data?: { viewer: { accounts: T[] } }; errors?: { message: string }[] };
  if (body.errors?.length || !body.data) throw new Error(`graphql: ${JSON.stringify(body.errors ?? res.status)}`);
  return body.data.viewer.accounts[0];
}

// Stored data bills per GB-month and grows slowly, so it is checked once a day and only alerts.
const STORAGE_QUERY = `query($a:String!,$d:Date!){viewer{accounts(filter:{accountTag:$a}){
r2:r2StorageAdaptiveGroups(limit:10000,filter:{date_geq:$d}){max{payloadSize metadataSize} dimensions{bucketName}}
d1:d1StorageAdaptiveGroups(limit:10000,filter:{date_geq:$d}){max{databaseSizeBytes} dimensions{databaseId}}
do:durableObjectsSqlStorageGroups(limit:10000,filter:{date_geq:$d}){max{storedBytes} dimensions{namespaceId}}
kv:kvStorageAdaptiveGroups(limit:10000,filter:{date_geq:$d}){max{byteCount} dimensions{namespaceId}}
vz:vectorizeV2StorageAdaptiveGroups(limit:10000,filter:{date_geq:$d}){max{storedVectorDimensions} dimensions{indexName}}
}}}`;

type Max<M> = { max: M; dimensions: Record<string, string> }[];
interface Storage {
  r2: Max<{ payloadSize: number; metadataSize: number }>;
  d1: Max<{ databaseSizeBytes: number }>;
  do: Max<{ storedBytes: number }>;
  kv: Max<{ byteCount: number }>;
  vz: Max<{ storedVectorDimensions: number }>;
}

/** One line per resource whose current size would cost more than the limit per month. */
async function storage(env: Env, byResource: Map<string, string[]>, now: Date): Promise<string[]> {
  const s = await graphql<Storage>(env, STORAGE_QUERY, { d: new Date(now.getTime() - 86400_000).toISOString().slice(0, 10) });
  const perMonth: [string, number][] = [
    ...s.r2.map((r): [string, number] => [`r2:${r.dimensions.bucketName}`, (r.max.payloadSize + r.max.metadataSize) * PRICE.r2ByteMonth]),
    ...s.d1.map((r): [string, number] => [`d1:${r.dimensions.databaseId}`, r.max.databaseSizeBytes * PRICE.d1ByteMonth]),
    ...s.do.map((r): [string, number] => [`do:${r.dimensions.namespaceId}`, r.max.storedBytes * PRICE.doByteMonth]),
    ...s.kv.map((r): [string, number] => [`kv:${r.dimensions.namespaceId}`, r.max.byteCount * PRICE.kvByteMonth]),
    ...s.vz.map((r): [string, number] => [`vectorize:${r.dimensions.indexName}`, r.max.storedVectorDimensions * PRICE.vectorDimMonth]),
  ];
  const limit = Number(env.STORAGE_LIMIT_USD);
  return perMonth.filter(([, usd]) => usd > limit).map(([key, usd]) => `${key}: ~$${usd.toFixed(2)}/month, bound to ${byResource.get(key)?.join(", ") ?? "no script"}`);
}

interface Owners {
  scripts: string[];
  /** Resource key ("d1:<id>", "do:<namespace>", ...) to the scripts that can drive its usage. */
  byResource: Map<string, string[]>;
  /** Script to the Durable Object classes it defines. */
  classes: Map<string, string[]>;
}

async function owners(env: Env): Promise<Owners> {
  const acc = `/accounts/${env.ACCOUNT_ID}`;
  const [scripts, namespaces, queues, workflows] = await Promise.all([
    cf<{ id: string }[]>(env, `${acc}/workers/scripts`),
    cf<{ id: string; script: string; class: string }[]>(env, `${acc}/workers/durable_objects/namespaces?per_page=1000`),
    cf<{ queue_id: string; queue_name: string }[]>(env, `${acc}/queues`),
    cf<{ name: string; script_name: string }[]>(env, `${acc}/workflows?per_page=100`),
  ]);
  const byResource = new Map<string, string[]>();
  const add = (key: string, script: string) => byResource.set(key, [...(byResource.get(key) ?? []), script]);
  const queueId = Object.fromEntries(queues.map((q) => [q.queue_name, q.queue_id]));
  const classes = new Map<string, string[]>();
  for (const ns of namespaces) {
    add(`do:${ns.id}`, ns.script);
    classes.set(ns.script, [...(classes.get(ns.script) ?? []), ns.class]);
  }
  for (const w of workflows) add(`wf:${w.name}`, w.script_name);
  await Promise.all(
    scripts.map(async ({ id: script }) => {
      const { bindings } = await cf<{ bindings: Binding[] }>(env, `${acc}/workers/scripts/${script}/settings`);
      for (const b of bindings) {
        if (b.type === "d1" && b.id) add(`d1:${b.id}`, script);
        if (b.type === "kv_namespace" && b.namespace_id) add(`kv:${b.namespace_id}`, script);
        if (b.type === "r2_bucket" && b.bucket_name) add(`r2:${b.bucket_name}`, script);
        if (b.type === "queue" && b.queue_name && queueId[b.queue_name]) add(`q:${queueId[b.queue_name]}`, script);
        if (b.type === "ai" || b.type === "browser" || b.type === "pipelines") add(b.type, script);
        if (b.type === "vectorize" && b.index_name) add(`vectorize:${b.index_name}`, script);
      }
    }),
  );
  return { scripts: scripts.map((s) => s.id), byResource, classes };
}

/** Estimated USD per script per 5-minute bucket. A shared resource charges its full cost to every bound script. */
function costs(u: Usage, byResource: Map<string, string[]>): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  const charge = (scripts: string[] | undefined, bucket: string, usd: number) => {
    for (const s of scripts ?? [UNATTRIBUTED]) {
      const m = out.get(s) ?? out.set(s, new Map()).get(s)!;
      m.set(bucket, (m.get(bucket) ?? 0) + usd);
    }
  };
  for (const r of u.w) {
    const script = r.dimensions.scriptName === "__unknown__" ? UNATTRIBUTED : r.dimensions.scriptName;
    charge([script], r.dimensions.datetimeFiveMinutes, r.sum.requests * PRICE.workerReq + (r.sum.cpuTimeUs / 1000) * PRICE.workerCpuMs);
  }
  for (const r of u.doi) charge(byResource.get(`do:${r.dimensions.namespaceId}`), r.dimensions.datetimeFiveMinutes, r.sum.requests * PRICE.doReq);
  for (const r of u.dop) {
    const s = r.sum;
    const usd =
      s.duration * PRICE.doGbS +
      (s.inboundWebsocketMsgCount / 20) * PRICE.doReq +
      s.rowsRead * PRICE.rowRead +
      s.rowsWritten * PRICE.rowWrite +
      s.storageReadUnits * PRICE.doKvRead +
      (s.storageWriteUnits + s.storageDeletes) * PRICE.doKvWrite;
    charge(byResource.get(`do:${r.dimensions.namespaceId}`), r.dimensions.datetimeFiveMinutes, usd);
  }
  for (const r of u.d1) charge(byResource.get(`d1:${r.dimensions.databaseId}`), r.dimensions.datetimeFiveMinutes, r.sum.rowsRead * PRICE.rowRead + r.sum.rowsWritten * PRICE.rowWrite);
  for (const r of u.kv) charge(byResource.get(`kv:${r.dimensions.namespaceId}`), r.dimensions.datetimeFiveMinutes, r.sum.requests * (r.dimensions.actionType === "read" ? PRICE.kvRead : PRICE.kvWrite));
  for (const r of u.r2) {
    const a = r.dimensions.actionType;
    charge(byResource.get(`r2:${r.dimensions.bucketName}`), r.dimensions.datetimeFiveMinutes, R2_FREE[a] ? 0 : r.sum.requests * (R2_CLASS_B[a] ? PRICE.r2B : PRICE.r2A));
  }
  for (const r of u.q) charge(byResource.get(`q:${r.dimensions.queueId}`), r.dimensions.datetimeFiveMinutes, r.sum.billableOperations * PRICE.queueOp);
  // Workers AI, Browser Rendering and Pipelines analytics do not name the calling script, so every script with that binding is charged for all of it.
  for (const r of u.ai) charge(byResource.get("ai"), r.dimensions.datetimeFiveMinutes, r.sum.totalNeurons * PRICE.neuron);
  for (const r of u.br) charge(byResource.get("browser"), r.dimensions.datetimeFiveMinutes, r.sum.totalSessionDurationMs * PRICE.browserMs);
  // Ingest is free; charging it as if every byte were transformed and sunk as Parquet keeps the estimate high.
  for (const r of u.pl) charge(byResource.get("pipelines"), r.dimensions.datetimeFiveMinutes, r.sum.ingestedBytes * PRICE.pipelineByte);
  for (const r of u.vq) charge(byResource.get(`vectorize:${r.dimensions.indexName}`), r.dimensions.datetimeFiveMinutes, r.sum.queriedVectorDimensions * PRICE.vectorDimQueried);
  // Workers AI through a gateway is already counted as neurons.
  for (const r of u.ag) charge([`(AI Gateway ${r.dimensions.gateway})`], r.dimensions.datetimeFiveMinutes, r.sum.cost);
  for (const r of u.ct) {
    const s = r.sum;
    const usd = s.cpuTimeSec * PRICE.ctCpuS + s.allocatedMemory * PRICE.ctMemByteS + s.allocatedDisk * PRICE.ctDiskByteS + s.txBytes * PRICE.ctEgressByte;
    charge(byResource.get(`ct:${r.dimensions.applicationId}`), r.dimensions.datetimeFiveMinutes, usd);
  }
  for (const r of u.wf) {
    const starts = r.dimensions.eventType === "WORKFLOW_START" ? r.count : 0;
    charge(byResource.get(`wf:${r.dimensions.workflowName}`), r.dimensions.datetimeFiveMinutes, starts * PRICE.workerReq + r.sum.cpuTime * PRICE.workerCpuMs + r.sum.allStepCount * PRICE.wfStep);
  }
  return out;
}

/** D1 rows read per script per 5-minute bucket. A shared database charges all of its reads to every bound script, like `costs`. */
function d1Rows(u: Usage, byResource: Map<string, string[]>): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const r of u.d1) {
    for (const s of byResource.get(`d1:${r.dimensions.databaseId}`) ?? []) {
      const m = out.get(s) ?? out.set(s, new Map()).get(s)!;
      m.set(r.dimensions.datetimeFiveMinutes, (m.get(r.dimensions.datetimeFiveMinutes) ?? 0) + r.sum.rowsRead);
    }
  }
  return out;
}

const sumSince = (buckets: Map<string, number>, after: number) => [...buckets].reduce((t, [b, usd]) => (Date.parse(b) >= after ? t + usd : t), 0);

// DO alarms that fire while paused are consumed; queue messages are retried with a 12h delay and count against max_retries.
function stubModule(classes: string[]): string {
  const off = `() => new Response("Paused by workerfuse", { status: 503 })`;
  return `const off = ${off};
export default { fetch: off, scheduled() {}, queue(batch) { batch.retryAll({ delaySeconds: 43200 }); }, email(message) { message.setReject("Paused by workerfuse"); } };
${classes.map((c) => `export class ${c} { constructor() {} fetch() { return off(); } alarm() {} webSocketMessage(ws) { ws.close(1013, "paused"); } webSocketClose() {} }`).join("\n")}
`;
}

/** Ends a script's live Workflow instances. They keep running the old code after the stub deploys. Returns the Workflow names. */
async function endWorkflows(env: Env, script: string): Promise<string[]> {
  const acc = `/accounts/${env.ACCOUNT_ID}/workflows`;
  const names = (await cf<{ name: string; script_name: string }[]>(env, `${acc}?per_page=100`)).filter((w) => w.script_name === script).map((w) => w.name);
  for (const name of names) {
    for (const status of ["queued", "running", "waiting", "waitingForPause"]) {
      // ponytail: 100 instances per status per run; later runs end the rest while the script stays over its limit.
      const ids = (await cf<{ id: string }[]>(env, `${acc}/${name}/instances?status=${status}&per_page=100`)).map((i) => i.id);
      if (ids.length) await cf(env, `${acc}/${name}/instances/batch/terminate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ids) });
    }
  }
  return names;
}

async function pause(env: Env, script: string, classes: string[], reason: string): Promise<string> {
  const form = new FormData();
  form.append(
    "metadata",
    JSON.stringify({
      main_module: "stub.mjs",
      compatibility_date: "2026-10-01",
      bindings: [],
      annotations: { "workers/tag": STUB_TAG, "workers/message": reason.slice(0, 1000) },
    }),
  );
  form.append("stub.mjs", new File([stubModule(classes)], "stub.mjs", { type: "application/javascript+module" }));
  const acc = `/accounts/${env.ACCOUNT_ID}/workers/scripts/${script}`;
  const version = await cf<{ id: string }>(env, `${acc}/versions`, { method: "POST", body: form });
  await cf(env, `${acc}/deployments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ strategy: "percentage", versions: [{ version_id: version.id, percentage: 100 }], annotations: { "workers/message": reason.slice(0, 1000) } }),
  });
  return version.id;
}

export async function resume(env: Env, command: ResumeCommand): Promise<void> {
  if ([self(env), ...env.SKIP.split(",").map(s => s.trim())].includes(command.scriptName)) throw new Error("The script is the guard itself or is on the skip list.");
  if (env.DRY_RUN === "true") throw new Error("Resume refused in dry-run mode");
  const path = `/accounts/${env.ACCOUNT_ID}/workers/scripts/${command.scriptName}/deployments`;
  const { deployments } = await cf<{ deployments: { versions: { version_id: string }[] }[] }>(env, path);
  const versions = deployments[0]?.versions;
  if (versions?.length === 1 && versions[0].version_id === command.versionId) return;
  if (versions?.length !== 1 || versions[0].version_id !== command.stubVersionId) throw new Error("Script changed since this pause; resume manually");
  const acc = `/accounts/${env.ACCOUNT_ID}/workers/scripts/${command.scriptName}`;
  const stub = await cf<{ annotations?: Record<string, string> }>(env, `${acc}/versions/${command.stubVersionId}`);
  const target = await cf<{ annotations?: Record<string, string> }>(env, `${acc}/versions/${command.versionId}`);
  if (stub.annotations?.["workers/tag"] !== STUB_TAG || target.annotations?.["workers/tag"] === STUB_TAG) throw new Error("Resume requires a guard stub and a non-stub target");
  await cf(env, path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ strategy: "percentage", versions: [{ version_id: command.versionId, percentage: 100 }], annotations: { "workers/message": `workerfuse resume ${command.id}` } }),
  });
}

async function alert(env: RunEnv, subject: string, text: string): Promise<void> {
  env.report?.alerts.push({ subject, text });
  if (env.RECORD_ONLY) return;
  console.warn(`${subject}\n${text}`);
  const raw = [
    `From: workerfuse <${env.ALERT_FROM}>`,
    `To: ${env.ALERT_TO}`,
    `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${env.ALERT_FROM.split("@")[1]}>`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    text,
  ].join("\r\n");
  await env.ALERT.send(new EmailMessage(env.ALERT_FROM, env.ALERT_TO, raw));
}

export async function guard(env: Env, now = new Date()): Promise<void> {
  if (!env.ACCOUNT_ID?.trim()) throw new Error("ACCOUNT_ID is required");
  if (!env.CONTROL_URL || !env.CONTROL_KEY) return run(env, now);
  let controlUrl: URL;
  try {
    controlUrl = new URL(env.CONTROL_URL);
    if (controlUrl.protocol !== "https:" && !(controlUrl.protocol === "http:" && ["localhost", "127.0.0.1"].includes(controlUrl.hostname))) {
      throw new Error("Insecure control URL");
    }
  } catch {
    if (!warnedControlUrl) {
      console.warn("workerfuse: CONTROL_URL must use HTTPS (HTTP is allowed only for localhost or 127.0.0.1); running unpaired");
      warnedControlUrl = true;
    }
    return run({ ...env, CONTROL_URL: undefined, CONTROL_KEY: undefined }, now);
  }
  const fallbackHourlyUsd = Number(env.HOURLY_LIMIT_USD);
  const fallbackDailyUsd = Number(env.DAILY_LIMIT_USD);
  const report: RunReport = {
    accountId: env.ACCOUNT_ID, guardVersion: GUARD_VERSION, scripts: [], pauses: [], alerts: [],
    ...(Number.isFinite(fallbackHourlyUsd) && fallbackHourlyUsd >= 0 ? { fallbackHourlyUsd } : {}),
    ...(Number.isFinite(fallbackDailyUsd) && fallbackDailyUsd >= 0 ? { fallbackDailyUsd } : {}),
  };
  let effective: RunEnv = { ...env, report };
  try {
    const cached: unknown = await env.STATE?.get("control-config", "json");
    if (cached) {
      const stored = config(cached);
      effective = await applyConfig(effective, stored, Boolean(env.STATE));
    }
  } catch (e) {
    console.error("workerfuse cannot read cached control config", e);
  }
  try {
    await run(effective, now);
  } finally {
    try {
      const response = await fetch(new URL("/api/report", controlUrl), {
        method: "POST",
        headers: { authorization: `Bearer ${env.CONTROL_KEY}`, "content-type": "application/json" },
        body: JSON.stringify(report),
        signal: AbortSignal.timeout(10_000),
        redirect: "manual",
      });
      if (!response.ok) throw new Error(`Control report: HTTP ${response.status}`);
      const next = config(await response.json());
      await env.STATE?.put("control-config", JSON.stringify(next));
    } catch (e) {
      console.error("workerfuse cannot report to control plane; keeping cached config", e);
    }
  }
}

async function applyConfig(env: RunEnv, stored: GuardConfig, commands: boolean): Promise<RunEnv> {
  if (!env.ACCOUNT_ID?.trim() || !env.CF_API_TOKEN?.trim()) return env;
  if (stored.plan !== "active") return env;
  if (stored.limits) {
    const l = stored.limits;
    env = { ...env, HOURLY_LIMIT_USD: String(l.hourlyUsd), DAILY_LIMIT_USD: String(l.dailyUsd), STORAGE_LIMIT_USD: String(l.storageUsd), SKIP: l.skip.join(","), DRY_RUN: String(l.dryRun), D1_ROWS_PER_DAY: formatRowCaps(l.d1RowsPerDay ?? {}) };
  }
  if (commands) for (const command of stored.commands) {
    try {
      if (command.type === "resume") await resume(env, command);
      else if ([self(env), ...env.SKIP.split(",").map(s => s.trim())].includes(command.scriptName)) {
        await alert(env, `workerfuse refused pause ${command.scriptName}`, "The script is the guard itself or is on the skip list.");
      } else {
        const own = await owners(env);
        if (!own.scripts.includes(command.scriptName)) throw new Error("Script not found");
        await enforce(env, command.scriptName, new Map(), own.classes.get(command.scriptName) ?? [], { hourAgo: 0, dayStart: 0, hourly: 0, daily: 0, rows: new Map(), rowCap: Infinity }, `workerfuse: pause requested by MCP (${command.id})`);
      }
      (env.report!.acknowledgedCommands ??= []).push(command.id);
    } catch (e) {
      if (env.RECORD_ONLY) await alert(env, "workerfuse command failed", `Command ${command.id}: ${e instanceof Error ? e.message : String(e)}`);
      else console.error("workerfuse command failed", command.id, e);
    }
  }
  for (const pause of stored.openPauses ?? []) {
    try {
      const { deployments } = await cf<{ deployments: { versions: { version_id: string }[] }[] }>(env, `/accounts/${env.ACCOUNT_ID}/workers/scripts/${pause.scriptName}/deployments`);
      if (!deployments[0]?.versions.some(v => v.version_id === pause.stubVersionId)) (env.report!.resumedPauses ??= []).push(pause.id);
    } catch (e) {
      const cause: unknown = e instanceof Error ? e.cause : undefined;
      if (typeof cause === "object" && cause !== null && "status" in cause && "errors" in cause &&
          (cause.status === 404 || (Array.isArray(cause.errors) && cause.errors.some((error: unknown) => typeof error === "object" && error !== null && "code" in error && error.code === 10007)))) {
        (env.report!.resumedPauses ??= []).push(pause.id);
      } else console.error("workerfuse cannot check pause", pause.id, e);
    }
  }
  return env;
}

export async function runGuard(env: Env, settings: GuardConfig, now = new Date()): Promise<RunReport> {
  if (settings.plan !== "active") throw new Error("Managed guard requires active access");
  const report: RunReport = { accountId: env.ACCOUNT_ID, guardVersion: GUARD_VERSION, scripts: [], pauses: [], alerts: [] };
  await run(await applyConfig({ ...env, report, RECORD_ONLY: true }, config(settings), true), now);
  return report;
}

async function run(env: RunEnv, now: Date): Promise<void> {
  const missing = !env.ACCOUNT_ID?.trim() ? "ACCOUNT_ID" : !env.CF_API_TOKEN?.trim() ? "CF_API_TOKEN" : null;
  if (missing) {
    const error = new Error(`${missing} is required`);
    if (env.report) env.report.usageError = error.message;
    throw error;
  }
  const hourAgo = now.getTime() - 3600_000;
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const hourly = Number(env.HOURLY_LIMIT_USD);
  const daily = Number(env.DAILY_LIMIT_USD);
  const skip: Record<string, true> = Object.fromEntries([self(env), ...env.SKIP.split(",")].map((s) => [s.trim(), true]));
  let caps: Record<string, number> = {};
  try {
    caps = parseRowCaps(env.D1_ROWS_PER_DAY ?? "");
  } catch (e) {
    // Keep enforcing USD limits; a bad cap list must not disable the guard.
    if (now.getUTCMinutes() < 5) await alert(env, "workerfuse: invalid D1_ROWS_PER_DAY", `${e}\nD1 row caps are off until this is fixed. Format: script:rows, script:rows`);
    else console.error(e);
  }

  let u: Usage, own: Owners;
  try {
    [u, own] = await Promise.all([graphql<Usage>(env, QUERY, { s: new Date(Math.min(hourAgo, dayStart)).toISOString() }), owners(env)]);
  } catch (e) {
    if (env.report) env.report.usageError = e instanceof Error ? e.message : String(e);
    if (env.RECORD_ONLY) {
      await alert(env, "workerfuse cannot read usage", "Cloudflare usage could not be read. Check the token and its account permissions.");
      return;
    }
    // One alert per hour at most while blind; the next good run recovers by itself.
    if (now.getUTCMinutes() < 5) await alert(env, "workerfuse cannot read usage", String(e));
    else console.error(e);
    return;
  }
  // The applications API returns 401 on the Free plan or without Containers Read, so call it only when containers ran.
  if (u.ct.length) {
    try {
      const apps = await cf<{ id: string; durable_objects?: { namespace_id: string } }[]>(env, `/accounts/${env.ACCOUNT_ID}/containers/applications?per_page=500`);
      for (const a of apps) {
        const scripts = own.byResource.get(`do:${a.durable_objects?.namespace_id}`);
        if (scripts) own.byResource.set(`ct:${a.id}`, scripts);
      }
    } catch (e) {
      if (now.getUTCMinutes() < 5) await alert(env, "workerfuse cannot map containers to scripts", `${e}\nContainer spend counts as unattributed and only alerts. Add Containers Read to the token.`);
      else console.error(e);
    }
  }

  const report: string[] = [];
  const d1 = d1Rows(u, own.byResource);
  for (const [script, buckets] of costs(u, own.byResource)) {
    const h = sumSince(buckets, hourAgo);
    const d = sumSince(buckets, dayStart);
    const rows = d1.get(script) ?? new Map<string, number>();
    const rowCap = caps[script] ?? Infinity;
    const r = sumSince(rows, dayStart);
    env.report?.scripts.push({ scriptName: script, hourlyUsd: h, dailyUsd: d });
    if (skip[script]) continue;
    report.push(`${script}: $${h.toFixed(4)}/h, $${d.toFixed(4)} today${rowCapText(r, rowCap)}`);
    if (h <= hourly && d <= daily && r <= rowCap) continue;
    const reason = `workerfuse: ${script} used ~$${h.toFixed(2)} in the last hour and ~$${d.toFixed(2)} today (limits $${hourly}/h, $${daily}/day)${rowCapText(r, rowCap)}`;
    if (script === UNATTRIBUTED) {
      // New scripts and namespaces show up unnamed in analytics for up to ~25 minutes; they cannot be paused by name yet.
      if (now.getUTCMinutes() < 5) await alert(env, "workerfuse: high usage from an unknown script", `${reason}\nCheck the Workers dashboard for new scripts or Durable Object namespaces.`);
      continue;
    }
    if (script.startsWith("(AI Gateway")) {
      // Gateway spend is billed by outside providers and is not tied to a script, so it can only alert.
      if (now.getUTCMinutes() < 5) await alert(env, `workerfuse: high spend through ${script}`, `${reason}\nThis is spend at outside model providers, not a Cloudflare charge. Nothing was paused.`);
      continue;
    }
    try {
      await enforce(env, script, buckets, own.classes.get(script) ?? [], { hourAgo, dayStart, hourly, daily, rows, rowCap });
    } catch (e) {
      await alert(env, `workerfuse FAILED to pause ${script}`, `${reason}\n\n${e}`);
    }
  }
  if (!env.RECORD_ONLY) console.log(report.join("\n") || "no usage");

  if (now.getUTCHours() !== 0 || now.getUTCMinutes() >= 5) return;
  try {
    const big = await storage(env, own.byResource, now);
    if (big.length) await alert(env, "workerfuse: stored data over the monthly limit", `Stored data that would cost more than $${env.STORAGE_LIMIT_USD}/month at list price. Nothing was paused.\n\n${big.join("\n")}`);
  } catch (e) {
    await alert(env, "workerfuse cannot read storage", String(e));
  }
}

interface Limits {
  hourAgo: number;
  dayStart: number;
  hourly: number;
  daily: number;
  /** D1 rows read per 5-minute bucket, and the per-day cap (Infinity when none). */
  rows: Map<string, number>;
  rowCap: number;
}

const rowCapText = (rows: number, cap: number) => (Number.isFinite(cap) ? `, ${rows} D1 rows read today (cap ${cap})` : "");

async function enforce(env: RunEnv, script: string, buckets: Map<string, number>, classes: string[], l: Limits, requestedReason?: string): Promise<void> {
  const acc = `/accounts/${env.ACCOUNT_ID}/workers/scripts/${script}`;
  const { deployments } = await cf<{ deployments: { created_on: string; versions: { version_id: string }[] }[] }>(env, `${acc}/deployments`);
  const current = deployments[0];
  const version = await cf<{ annotations?: Record<string, string> }>(env, `${acc}/versions/${current.versions[0].version_id}`);
  if (version.annotations?.["workers/tag"] === STUB_TAG) {
    await endWorkflows(env, script);
    return;
  }
  // Count only usage after the latest deploy, so a fix or rollback is not paused again for old usage.
  const deployed = Date.parse(current.created_on);
  const h = sumSince(buckets, Math.max(l.hourAgo, deployed));
  const d = sumSince(buckets, Math.max(l.dayStart, deployed));
  const r = sumSince(l.rows, Math.max(l.dayStart, deployed));
  if (!requestedReason && h <= l.hourly && d <= l.daily && r <= l.rowCap) return;

  const reason = requestedReason ?? `workerfuse: ${script} used ~$${h.toFixed(4)} in the last hour and ~$${d.toFixed(4)} today since its last deploy (limits $${l.hourly}/h, $${l.daily}/day)${rowCapText(r, l.rowCap)}`;
  if (env.DRY_RUN === "true") {
    await alert(env, `workerfuse would pause ${script}`, `${reason}\nDRY_RUN is on, so nothing changed.`);
    return;
  }
  const stub = await pause(env, script, classes, reason);
  const pauseId = crypto.randomUUID();
  const versionId = current.versions[0].version_id;
  env.report?.pauses.push({ scriptName: script, reason, id: pauseId, versionId, stubVersionId: stub, resumable: current.versions.length === 1 });
  let workflows = "";
  try {
    const names = await endWorkflows(env, script);
    if (names.length) workflows = ` Live instances of Workflows ${names.join(", ")} were terminated; a rollback does not restart them.`;
  } catch (e) {
    workflows = ` FAILED to terminate Workflow instances, which keep running the old code: ${e}`;
  }
  const rollback = env.RECORD_ONLY && current.versions.length === 1 ? "Use Resume on the workerfuse dashboard, or call the resume_script MCP tool." : current.versions.length === 1 ? `npx wrangler rollback ${current.versions[0].version_id} --name ${script} --message "resume after workerfuse"` : `npx wrangler versions deploy --name ${script} (previous split: ${current.versions.map((v) => v.version_id).join(", ")})`;
  let resumeLink = "";
  if (env.CONTROL_URL && env.CONTROL_KEY && current.versions.length === 1) {
    const url = new URL("/resume", env.CONTROL_URL);
    url.searchParams.set("token", await resumeToken(pauseId, env.CONTROL_KEY));
    resumeLink = `\n\nResume in the control plane (trial or subscription required):\n${url}`;
  }
  await alert(
    env,
    `workerfuse paused ${script}`,
    `${reason}\n\nDeployed stub version ${stub}. Every handler now returns 503 or does nothing. Durable Object storage is kept. Busy Durable Objects can take about 5 minutes to switch to the stub.${workflows}\n\nTo resume:\n  ${rollback}${resumeLink}`,
  );
}

export default {
  async scheduled(_event, env): Promise<void> {
    await guard(env);
  },
} satisfies ExportedHandler<Env>;
