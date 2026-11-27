export interface GuardLimits {
  hourlyUsd: number;
  dailyUsd: number;
  storageUsd: number;
  skip: string[];
  dryRun: boolean;
  /** Script name to the D1 rows it may read per UTC day. Settings saved before this field existed omit it. */
  d1RowsPerDay?: Record<string, number>;
}

/** Throws unless `value` maps script names to non-negative whole row counts. */
export function rowCaps(value: unknown): Record<string, number> {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
      !Object.entries(value).every(([name, rows]) => /^[a-zA-Z0-9_-]{1,63}$/.test(name) && Number.isSafeInteger(rows) && (rows as number) >= 0)) {
    throw new Error("D1 row caps must map script names (1–63 letters, numbers, hyphens or underscores) to non-negative whole numbers.");
  }
  return value as Record<string, number>;
}

/** Parses "script:rows, script:rows", the format of the D1_ROWS_PER_DAY var and dashboard field. */
export function parseRowCaps(text: string): Record<string, number> {
  const caps: Record<string, unknown> = {};
  for (const entry of text.split(",").map((e) => e.trim()).filter(Boolean)) {
    const parts = entry.split(":").map((p) => p.trim());
    caps[parts[0]] = parts.length === 2 && /^\d+$/.test(parts[1]) ? Number(parts[1]) : NaN;
  }
  return rowCaps(caps);
}

export const formatRowCaps = (caps: Record<string, number>) => Object.entries(caps).map(([name, rows]) => `${name}:${rows}`).join(", ");

export interface ResumeCommand {
  id: string;
  type: "resume";
  scriptName: string;
  versionId: string;
  stubVersionId: string;
}

export interface PauseCommand {
  id: string;
  type: "pause";
  scriptName: string;
}

export type GuardCommand = ResumeCommand | PauseCommand;

export type OpenPause = Pick<ResumeCommand, "id" | "scriptName" | "stubVersionId">;

export interface RunReport {
  accountId: string;
  guardVersion?: string;
  usageError?: string;
  scripts: { scriptName: string; hourlyUsd: number; dailyUsd: number }[];
  pauses: { scriptName: string; reason: string; id?: string; versionId?: string; stubVersionId?: string; resumable?: boolean }[];
  alerts: { subject: string; text: string }[];
  acknowledgedCommands?: string[];
  resumedPauses?: string[];
  /** Wrangler HOURLY_LIMIT_USD. Present so a lapse email can name the real fallback. Omitted by older guards. */
  fallbackHourlyUsd?: number;
  /** Wrangler DAILY_LIMIT_USD. Present so a lapse email can name the real fallback. Omitted by older guards. */
  fallbackDailyUsd?: number;
}

export interface GuardConfig {
  plan: "active" | "lapsed";
  limits: GuardLimits | null;
  commands: GuardCommand[];
  openPauses?: OpenPause[];
}
