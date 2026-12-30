export type MeetingAudioSource = "mic" | "system";

export type MeetingCaptureMode = "mic_and_system" | "system_only" | "mic_only";

export type MeetingSegment = {
  id: string;
  startSec: number;
  endSec: number;
  source: MeetingAudioSource;
  speaker: string;
  text: string;
  translatedText?: string | null;
  translatedLanguage?: string | null;
  createdAt: string;
};

export type MeetingAghubSyncRecord = {
  syncedAt: string;
  mode: "changeset" | "proposal";
  contextId: string;
  contextUri: string;
  contextTitle: string;
  changesetId?: string;
  proposalIds?: string[];
  resourceUris: string[];
  counts: {
    summary: number;
    decisions: number;
    openQuestions: number;
  };
};

export type MeetingSession = {
  id: string;
  title: string;
  captureMode: MeetingCaptureMode;
  discardRawAudio: boolean;
  language: string | null;
  translationTargetLanguage?: string | null;
  status: "recording" | "paused" | "completed";
  startedAt: string;
  endedAt: string | null;
  durationSec: number;
  segments: MeetingSegment[];
  summaryMarkdown: string | null;
  translatedSummaryMarkdown?: string | null;
  exportedPath: string | null;
  aghubSync?: MeetingAghubSyncRecord | null;
  updatedAt: string;
};

export type MeetingModelSelection = {
  providerId: string;
  model: string;
  tier?: number | null;
};

type StateCapability = {
  get: (key: string) => Promise<unknown>;
  set: (key: string, value: unknown) => Promise<void>;
  delete?: (key: string) => Promise<void>;
};

type FsCapability = {
  writeFile?: (relativePath: string, content: string) => Promise<void>;
  write?: (relativePath: string, content: string) => Promise<void>;
};

type AiCapability = {
  complete: (input: {
    role?: string;
    providerId?: string;
    model?: string;
    tier?: number | null;
    prompt: string;
    system?: string;
    maxTokens?: number;
  }) => Promise<{ text: string }>;
  transcribe?: (input: {
    audioBase64: string;
    mimeType: string;
    fileName?: string;
    language?: string;
    prompt?: string;
    preferLocal?: boolean;
    providerId?: string;
    model?: string;
  }) => Promise<{ text: string; engine?: string; model?: string }>;
};

type AghubMountSummary = {
  id: string;
  contextId: string;
  contextUri: string;
  mode: "ro" | "rw";
  isPrimary: boolean;
  context: {
    id: string;
    slug: string;
    uri: string;
    title: string;
    charter: string;
    primaryLanguage: string;
    headRevision: number;
  } | null;
};

type AghubCapability = {
  listMounts: () => Promise<AghubMountSummary[]>;
  listResources?: (filter?: {
    kinds?: readonly string[];
    includeSuperseded?: boolean;
  }) => Promise<unknown[]>;
  commitChangeset: (input: {
    contextId?: string;
    sourceLocator?: string | null;
    reason: string;
    operations: readonly Record<string, unknown>[];
  }) => Promise<unknown>;
  createProposal: (input: {
    contextId?: string;
    op: "create" | "update" | "supersede" | "patch_section";
    targetUri: string;
    targetResourceId?: string | null;
    baseRevision?: number | null;
    proposedPayload: Record<string, unknown>;
    facts?: readonly Record<string, unknown>[];
    governanceReason?:
      | "contradiction"
      | "unconfirmed_task_inference"
      | "ro_mount_suggestion";
    sourceLocator?: string | null;
  }) => Promise<unknown>;
};

type HttpHandler = (request: Request) => Response | Promise<Response>;

type ModuleHostContext = {
  spaceId?: string;
  moduleId?: string;
  apiBaseUrl?: string;
  apiToken?: string;
  backendToken?: string;
  state?: StateCapability;
  ai?: AiCapability;
  aghub?: AghubCapability;
  workspace?: {
    fs?: FsCapability;
  };
  host?: {
    state?: StateCapability;
    ai?: AiCapability;
    aghub?: AghubCapability;
    workspace?: { fs?: FsCapability };
  };
  capabilities?: {
    state?: StateCapability;
    ai?: AiCapability;
    aghub?: AghubCapability;
    workspace?: { fs?: FsCapability };
  };
  registerTool?: (name: string, handler: (input: unknown) => unknown) => void;
  onFetch?: (handler: HttpHandler) => void;
  registerHttpHandler?: (handler: HttpHandler) => void;
  fetchFn?: typeof fetch;
};

const STATE_KEY = "meeting_sessions_v1";
const TRANSCRIBE_MODEL_STATE_KEY = "meeting_transcribe.transcribeModel";
const SUMMARY_MODEL_STATE_KEY = "meeting_transcribe.summaryModel";
const TRANSLATE_MODEL_STATE_KEY = "meeting_transcribe.translationModel";

const LANGUAGE_LABELS: Record<string, string> = {
  en: "English",
  "zh-Hant": "Traditional Chinese (繁體中文)",
  "zh-Hans": "Simplified Chinese (简体中文)",
  ja: "Japanese (日本語)",
  ko: "Korean (한국어)",
  es: "Spanish (Español)",
  fr: "French (Français)",
  de: "German (Deutsch)",
  pt: "Portuguese (Português)",
  vi: "Vietnamese (Tiếng Việt)",
  th: "Thai (ไทย)",
};

export function normalizeTranslationLanguage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.toLowerCase() === "off" ||
    trimmed.toLowerCase() === "none"
  ) {
    return null;
  }
  return trimmed.slice(0, 64);
}

function describeLanguage(code: string): string {
  return LANGUAGE_LABELS[code] ?? code;
}

function parseCaptureMode(value: unknown): MeetingCaptureMode {
  if (value === "mic_only") return "mic_only";
  if (value === "system_only") return "system_only";
  return "mic_and_system";
}

function formatCaptureModeLabel(mode: MeetingCaptureMode): string {
  switch (mode) {
    case "system_only":
      return "System Audio Only";
    case "mic_only":
      return "Microphone Only";
    default:
      return "Mic + System Audio (macOS)";
  }
}

function parseModelSelection(value: unknown): MeetingModelSelection | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const rec = value as Record<string, unknown>;
  const providerId =
    typeof rec.providerId === "string" ? rec.providerId.trim() : "";
  const model = typeof rec.model === "string" ? rec.model.trim() : "";
  if (!providerId || !model) return null;
  return {
    providerId,
    model,
    ...(typeof rec.tier === "number" ? { tier: rec.tier } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function makeId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function formatTimestamp(sec: number): string {
  const clamped = Math.max(0, Math.floor(sec));
  const hrs = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
  }
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

export function renderMeetingMarkdown(session: MeetingSession): string {
  const lines: string[] = [
    `# ${session.title}`,
    "",
    `- **Date**: ${session.startedAt}`,
    `- **Duration**: ${formatTimestamp(session.durationSec)}`,
    `- **Capture Mode**: ${formatCaptureModeLabel(session.captureMode)}`,
    `- **Raw Audio Policy**: ${session.discardRawAudio ? "Discarded immediately after transcription" : "Retained"}`,
    ...(session.translationTargetLanguage
      ? [
          `- **AI Translation**: ${describeLanguage(session.translationTargetLanguage)}`,
        ]
      : []),
    "",
  ];

  if (session.summaryMarkdown) {
    lines.push(
      "## Summary & Action Items",
      "",
      session.summaryMarkdown.trim(),
      "",
    );
  }

  if (session.translatedSummaryMarkdown) {
    lines.push(
      `## Translated Summary${session.translationTargetLanguage ? ` (${describeLanguage(session.translationTargetLanguage)})` : ""}`,
      "",
      session.translatedSummaryMarkdown.trim(),
      "",
    );
  }

  lines.push("## Transcript", "");
  if (session.segments.length === 0) {
    lines.push("_No transcript segments recorded._");
  } else {
    for (const seg of session.segments) {
      lines.push(
        `- **[${formatTimestamp(seg.startSec)}]** **${seg.speaker}** (${seg.source === "system" ? "System" : "Mic"}): ${seg.text}`,
      );
      if (seg.translatedText) {
        lines.push(`  > ${seg.translatedText}`);
      }
    }
  }
  lines.push("");
  return lines.join("\n");
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "meeting"
  );
}

function slugifyAghubAscii(
  value: string,
  fallback: string,
  maxLen = 56,
): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen)
    .replace(/-+$/g, "");
  return cleaned || fallback;
}

type StructuredMeetingSyncData = {
  executiveSummary: string;
  decisions: Array<{
    title: string;
    decision: string;
    rationale: string;
    consequences: string[];
  }>;
  openQuestions: Array<{
    title: string;
    question: string;
    context: string;
  }>;
  actionItems: string[];
};

function stripBulletPrefix(line: string): string {
  return line
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/, "")
    .replace(/^\[[ xX]\]\s+/, "")
    .trim();
}

function parseSummaryMarkdownToStructured(
  markdown: string,
  session: MeetingSession,
): StructuredMeetingSyncData {
  const sections: Record<string, string[]> = {
    summary: [],
    decisions: [],
    questions: [],
    actions: [],
  };
  let current: keyof typeof sections = "summary";

  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const headingMatch = /^#{1,4}\s+(.+)$/.exec(trimmed);
    if (headingMatch?.[1]) {
      const heading = headingMatch[1].toLowerCase();
      if (/decision|決定|決議|决策|决议/.test(heading)) {
        current = "decisions";
      } else if (
        /question|待確認|待确认|問題|问题|open|未決|未决/.test(heading)
      ) {
        current = "questions";
      } else if (
        /action|todo|待辦|待办|任務|任务|follow[- ]?up/.test(heading)
      ) {
        current = "actions";
      } else {
        current = "summary";
      }
      continue;
    }
    sections[current]?.push(trimmed);
  }

  const executiveSummary =
    sections.summary.join("\n").trim() ||
    `Meeting "${session.title}" recorded on ${session.startedAt.slice(0, 10)} (${session.segments.length} transcript segments).`;

  const decisions = sections.decisions
    .map(stripBulletPrefix)
    .filter((line) => line.length > 0 && !/^none\.?$/i.test(line))
    .slice(0, 8)
    .map((line, idx) => {
      const splitIdx = line.indexOf(":");
      const hasLabel = splitIdx > 0 && splitIdx < 60;
      const title = hasLabel
        ? line.slice(0, splitIdx).replace(/\*\*/g, "").trim()
        : line.replace(/\*\*/g, "").slice(0, 72).trim() ||
          `Decision ${idx + 1}`;
      return {
        title,
        decision: line.replace(/\*\*/g, ""),
        rationale: `Agreed during meeting "${session.title}" (${session.startedAt.slice(0, 10)}).`,
        consequences: [],
      };
    });

  const openQuestions = sections.questions
    .map(stripBulletPrefix)
    .filter((line) => line.length > 0 && !/^none\.?$/i.test(line))
    .slice(0, 8)
    .map((line, idx) => ({
      title:
        line.replace(/\*\*/g, "").slice(0, 72).trim() ||
        `Open Question ${idx + 1}`,
      question: line.replace(/\*\*/g, ""),
      context: `Raised during meeting "${session.title}" (${session.startedAt.slice(0, 10)}).`,
    }));

  const actionItems = sections.actions
    .map(stripBulletPrefix)
    .filter((line) => line.length > 0 && !/^none\.?$/i.test(line))
    .slice(0, 15);

  return {
    executiveSummary,
    decisions,
    openQuestions,
    actionItems,
  };
}

function tryParseStructuredJson(
  rawText: string,
): StructuredMeetingSyncData | null {
  const trimmed = rawText.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() || trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as Record<
      string,
      unknown
    >;
    const executiveSummary =
      typeof parsed.executiveSummary === "string"
        ? parsed.executiveSummary.trim()
        : "";
    if (!executiveSummary) return null;

    const rawDecisions = Array.isArray(parsed.decisions)
      ? parsed.decisions
      : [];
    const decisions = rawDecisions
      .map((item, idx) => {
        const rec = asRecord(item);
        const decision =
          typeof rec.decision === "string"
            ? rec.decision.trim()
            : typeof item === "string"
              ? item.trim()
              : "";
        if (!decision) return null;
        const title =
          typeof rec.title === "string" && rec.title.trim()
            ? rec.title.trim().slice(0, 96)
            : decision.slice(0, 72) || `Decision ${idx + 1}`;
        const rationale =
          typeof rec.rationale === "string" ? rec.rationale.trim() : "";
        const consequences = Array.isArray(rec.consequences)
          ? rec.consequences
              .filter(
                (c): c is string =>
                  typeof c === "string" && c.trim().length > 0,
              )
              .map((c) => c.trim())
          : [];
        return { title, decision, rationale, consequences };
      })
      .filter((d): d is NonNullable<typeof d> => d !== null)
      .slice(0, 10);

    const rawQuestions = Array.isArray(parsed.openQuestions)
      ? parsed.openQuestions
      : [];
    const openQuestions = rawQuestions
      .map((item, idx) => {
        const rec = asRecord(item);
        const question =
          typeof rec.question === "string"
            ? rec.question.trim()
            : typeof item === "string"
              ? item.trim()
              : "";
        if (!question) return null;
        const title =
          typeof rec.title === "string" && rec.title.trim()
            ? rec.title.trim().slice(0, 96)
            : question.slice(0, 72) || `Open Question ${idx + 1}`;
        const context =
          typeof rec.context === "string" ? rec.context.trim() : "";
        return { title, question, context };
      })
      .filter((q): q is NonNullable<typeof q> => q !== null)
      .slice(0, 10);

    const rawActions = Array.isArray(parsed.actionItems)
      ? parsed.actionItems
      : [];
    const actionItems = rawActions
      .filter((a): a is string => typeof a === "string" && a.trim().length > 0)
      .map((a) => a.trim())
      .slice(0, 15);

    return { executiveSummary, decisions, openQuestions, actionItems };
  } catch {
    return null;
  }
}

function renderSummaryFromStructured(data: StructuredMeetingSyncData): string {
  const parts: string[] = ["### Executive Summary", data.executiveSummary, ""];
  if (data.decisions.length > 0) {
    parts.push(
      "### Key Decisions",
      ...data.decisions.map(
        (d) =>
          `- **${d.title}**: ${d.decision}${d.rationale ? ` (${d.rationale})` : ""}`,
      ),
      "",
    );
  }
  if (data.openQuestions.length > 0) {
    parts.push(
      "### Open Questions",
      ...data.openQuestions.map(
        (q) =>
          `- **${q.title}**: ${q.question}${q.context ? ` — ${q.context}` : ""}`,
      ),
      "",
    );
  }
  if (data.actionItems.length > 0) {
    parts.push(
      "### Action Items",
      ...data.actionItems.map((a) => `- [ ] ${a}`),
      "",
    );
  }
  return parts.join("\n").trim();
}

export default function activate(ctx: ModuleHostContext) {
  const fetchFn = ctx.fetchFn ?? fetch;
  const memoryFallback = new Map<string, unknown>();

  const stateApi: StateCapability = ctx.state ??
    ctx.host?.state ??
    ctx.capabilities?.state ?? {
      get: async (key) => memoryFallback.get(key),
      set: async (key, value) => {
        memoryFallback.set(key, value);
      },
    };

  const fsApi =
    ctx.workspace?.fs ??
    ctx.host?.workspace?.fs ??
    ctx.capabilities?.workspace?.fs;
  const aiApi = ctx.ai ?? ctx.host?.ai ?? ctx.capabilities?.ai;
  const aghubApi = ctx.aghub ?? ctx.host?.aghub ?? ctx.capabilities?.aghub;

  const env =
    typeof process !== "undefined" && process.env
      ? process.env
      : ({} as Record<string, string | undefined>);
  const apiBaseUrl = (
    ctx.apiBaseUrl ??
    env.AURA_BACKEND_URL ??
    env.AURA_API_BASE_URL ??
    ""
  ).replace(/\/+$/, "");
  const apiToken =
    ctx.backendToken ??
    ctx.apiToken ??
    env.AURA_BACKEND_TOKEN ??
    env.AURA_API_TOKEN ??
    "";
  const spaceId = ctx.spaceId ?? env.AURA_SPACE_ID ?? "";
  const moduleId = ctx.moduleId ?? env.AURA_MODULE_ID ?? "meeting-transcribe";

  async function loadSessions(): Promise<MeetingSession[]> {
    const raw = await stateApi.get(STATE_KEY);
    return Array.isArray(raw) ? (raw as MeetingSession[]) : [];
  }

  async function saveSessions(sessions: MeetingSession[]): Promise<void> {
    await stateApi.set(STATE_KEY, sessions);
  }

  async function getSession(sessionId: string): Promise<MeetingSession | null> {
    const sessions = await loadSessions();
    return sessions.find((s) => s.id === sessionId) ?? null;
  }

  async function upsertSession(
    session: MeetingSession,
  ): Promise<MeetingSession> {
    const sessions = await loadSessions();
    const idx = sessions.findIndex((s) => s.id === session.id);
    if (idx >= 0) {
      sessions[idx] = session;
    } else {
      sessions.unshift(session);
    }
    await saveSessions(sessions);
    return session;
  }

  async function transcribeViaAura(input: {
    audioBase64: string;
    mimeType: string;
    language?: string | null;
    prompt?: string;
    modelSelection?: MeetingModelSelection | null;
  }): Promise<{ text: string; engine?: string; model?: string }> {
    const selected =
      input.modelSelection ??
      parseModelSelection(
        await stateApi.get(TRANSCRIBE_MODEL_STATE_KEY).catch(() => null),
      );

    if (typeof aiApi?.transcribe === "function") {
      return aiApi.transcribe({
        audioBase64: input.audioBase64,
        mimeType: input.mimeType,
        ...(input.language ? { language: input.language } : {}),
        ...(input.prompt ? { prompt: input.prompt } : {}),
        ...(selected
          ? { providerId: selected.providerId, model: selected.model }
          : {}),
      });
    }

    if (!apiBaseUrl || !apiToken || !spaceId) {
      throw new Error(
        "Aura voice backend bridge is unavailable in this host context.",
      );
    }
    const endpoint = `${apiBaseUrl}/spaces/${encodeURIComponent(spaceId)}/code-modules/${encodeURIComponent(moduleId)}/voice/transcribe`;
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        audioBase64: input.audioBase64,
        mimeType: input.mimeType,
        language: input.language ?? undefined,
        prompt: input.prompt,
        ...(selected
          ? { providerId: selected.providerId, model: selected.model }
          : {}),
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        detail || `Transcription request failed (${res.status}).`,
      );
    }
    return (await res.json()) as {
      text: string;
      engine?: string;
      model?: string;
    };
  }

  async function resolveTranslationModel(
    explicitModel?: MeetingModelSelection | null,
  ): Promise<MeetingModelSelection | null> {
    if (explicitModel !== undefined) return explicitModel;
    const dedicated = parseModelSelection(
      await stateApi.get(TRANSLATE_MODEL_STATE_KEY).catch(() => null),
    );
    if (dedicated) return dedicated;
    return parseModelSelection(
      await stateApi.get(SUMMARY_MODEL_STATE_KEY).catch(() => null),
    );
  }

  async function translateSingleText(input: {
    text: string;
    targetLanguage: string;
    meetingTitle?: string;
    modelSelection?: MeetingModelSelection | null;
    preserveMarkdown?: boolean;
  }): Promise<string> {
    if (!aiApi?.complete) {
      throw new Error(
        "AI translation is unavailable because the AI chat capability is not configured.",
      );
    }
    const targetDesc = describeLanguage(input.targetLanguage);
    const model = await resolveTranslationModel(input.modelSelection);
    const result = await aiApi.complete({
      role: "chat",
      ...(model
        ? {
            providerId: model.providerId,
            model: model.model,
            ...(typeof model.tier === "number" ? { tier: model.tier } : {}),
          }
        : {}),
      system: input.preserveMarkdown
        ? `You are a precise meeting translator. Translate the provided Markdown notes into ${targetDesc}. Preserve all Markdown headings, bullet points, checkboxes, and technical terms. Output ONLY the translated Markdown with no preamble or commentary.`
        : `You are a precise live meeting translator. Translate the user's transcript utterance into ${targetDesc}. Preserve names, product names, and technical terms accurately. If the utterance is already in ${targetDesc}, return it naturally as-is. Output ONLY the translated text with no quotes, labels, or explanations.`,
      prompt: input.meetingTitle
        ? `Meeting context: ${input.meetingTitle}\n\nText to translate:\n${input.text}`
        : input.text,
      maxTokens: input.preserveMarkdown ? 1400 : 400,
    });
    return result.text.trim();
  }

  function parseBatchTranslationsJson(
    rawText: string,
  ): Map<string, string> | null {
    const trimmed = rawText.trim();
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    const candidate = fenced?.[1]?.trim() || trimmed;
    const start = candidate.indexOf("[");
    const end = candidate.lastIndexOf("]");
    if (start === -1 || end <= start) return null;
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
      if (!Array.isArray(parsed)) return null;
      const out = new Map<string, string>();
      for (const item of parsed) {
        const rec = asRecord(item);
        const id = typeof rec.id === "string" ? rec.id.trim() : "";
        const translation =
          typeof rec.translation === "string"
            ? rec.translation.trim()
            : typeof rec.text === "string"
              ? rec.text.trim()
              : "";
        if (id && translation) {
          out.set(id, translation);
        }
      }
      return out;
    } catch {
      return null;
    }
  }

  async function translateSession(
    sessionId: string,
    options: {
      targetLanguage: string;
      translationModel?: MeetingModelSelection | null;
      includeSummary?: boolean;
    },
  ): Promise<{
    session: MeetingSession;
    translatedCount: number;
    targetLanguage: string;
  }> {
    const session = await getSession(sessionId);
    if (!session) throw new Error(`Meeting session "${sessionId}" not found.`);
    const targetLanguage = normalizeTranslationLanguage(options.targetLanguage);
    if (!targetLanguage) {
      throw new Error("A target language is required for AI translation.");
    }
    if (!aiApi?.complete) {
      throw new Error(
        "AI translation is unavailable because the AI chat capability is not configured.",
      );
    }
    if (session.segments.length === 0 && !session.summaryMarkdown) {
      throw new Error("Cannot translate an empty transcript.");
    }

    const model = await resolveTranslationModel(options.translationModel);
    const targetDesc = describeLanguage(targetLanguage);
    const translatedById = new Map<string, string>();

    const BATCH_SIZE = 20;
    for (let i = 0; i < session.segments.length; i += BATCH_SIZE) {
      const batch = session.segments.slice(i, i + BATCH_SIZE);
      const payload = batch.map((seg) => ({
        id: seg.id,
        speaker: seg.speaker,
        text: seg.text,
      }));
      let batchMap: Map<string, string> | null = null;
      try {
        const res = await aiApi.complete({
          role: "chat",
          ...(model
            ? {
                providerId: model.providerId,
                model: model.model,
                ...(typeof model.tier === "number" ? { tier: model.tier } : {}),
              }
            : {}),
          system: `You are a precise meeting translator. Translate each segment's "text" field into ${targetDesc}. Preserve names and technical terms accurately. If a segment is already in ${targetDesc}, keep it natural as-is. Return ONLY a valid JSON array matching the input ids: [{"id": "<id>", "translation": "<translated text>"}].`,
          prompt: `Meeting title: ${session.title}\n\nSegments JSON:\n${JSON.stringify(payload)}`,
          maxTokens: 2400,
        });
        batchMap = parseBatchTranslationsJson(res.text);
      } catch {
        batchMap = null;
      }

      for (const seg of batch) {
        const fromBatch = batchMap?.get(seg.id);
        if (fromBatch) {
          translatedById.set(seg.id, fromBatch);
        } else {
          const single = await translateSingleText({
            text: seg.text,
            targetLanguage,
            meetingTitle: session.title,
            modelSelection: model,
          });
          if (single) {
            translatedById.set(seg.id, single);
          }
        }
      }
    }

    const updatedSegments: MeetingSegment[] = session.segments.map((seg) => {
      const translated = translatedById.get(seg.id);
      return translated
        ? {
            ...seg,
            translatedText: translated,
            translatedLanguage: targetLanguage,
          }
        : seg;
    });

    let translatedSummaryMarkdown = session.translatedSummaryMarkdown ?? null;
    if (options.includeSummary !== false && session.summaryMarkdown) {
      translatedSummaryMarkdown = await translateSingleText({
        text: session.summaryMarkdown,
        targetLanguage,
        meetingTitle: session.title,
        modelSelection: model,
        preserveMarkdown: true,
      });
    }

    const updated = await upsertSession({
      ...session,
      translationTargetLanguage: targetLanguage,
      segments: updatedSegments,
      translatedSummaryMarkdown,
      updatedAt: new Date().toISOString(),
    });

    return {
      session: updated,
      translatedCount: translatedById.size,
      targetLanguage,
    };
  }

  async function summarizeSession(
    sessionId: string,
    explicitModel?: MeetingModelSelection | null,
  ): Promise<MeetingSession> {
    const session = await getSession(sessionId);
    if (!session) throw new Error(`Meeting session "${sessionId}" not found.`);
    if (session.segments.length === 0) {
      throw new Error("Cannot summarize an empty transcript.");
    }
    const transcriptText = session.segments
      .map((s) => `[${formatTimestamp(s.startSec)}] ${s.speaker}: ${s.text}`)
      .join("\n");

    const selectedModel =
      explicitModel !== undefined
        ? explicitModel
        : parseModelSelection(
            await stateApi.get(SUMMARY_MODEL_STATE_KEY).catch(() => null),
          );

    let summaryMarkdown: string;
    if (aiApi?.complete) {
      const result = await aiApi.complete({
        role: "chat",
        ...(selectedModel
          ? {
              providerId: selectedModel.providerId,
              model: selectedModel.model,
              ...(typeof selectedModel.tier === "number"
                ? { tier: selectedModel.tier }
                : {}),
            }
          : {}),
        system:
          "You are an executive meeting assistant. Produce concise Markdown notes with three sections: ### Executive Summary, ### Key Decisions, and ### Action Items (with owners if mentioned). Match the transcript language.",
        prompt: `Meeting title: ${session.title}\n\nTranscript:\n${transcriptText}`,
        maxTokens: 1200,
      });
      summaryMarkdown = result.text.trim();
    } else {
      const preview = session.segments
        .slice(0, 5)
        .map((s) => `- ${s.speaker}: ${s.text}`)
        .join("\n");
      summaryMarkdown = `### Executive Summary\nRecorded ${session.segments.length} transcript segments (${formatTimestamp(session.durationSec)}).\n\n### Highlights\n${preview}`;
    }

    return upsertSession({
      ...session,
      summaryMarkdown,
      updatedAt: new Date().toISOString(),
    });
  }

  async function exportSessionMarkdown(
    sessionId: string,
    explicitPath?: string,
  ): Promise<{ path: string; markdown: string; session: MeetingSession }> {
    const session = await getSession(sessionId);
    if (!session) throw new Error(`Meeting session "${sessionId}" not found.`);
    const datePrefix = session.startedAt.slice(0, 10);
    const relativePath =
      explicitPath?.trim() ||
      `.aura/meetings/${datePrefix}-${slugify(session.title)}.md`;
    const markdown = renderMeetingMarkdown(session);
    const writeFn = fsApi?.writeFile ?? fsApi?.write;
    if (typeof writeFn === "function") {
      await writeFn(relativePath, markdown);
    }
    const updated = await upsertSession({
      ...session,
      exportedPath: relativePath,
      updatedAt: new Date().toISOString(),
    });
    return { path: relativePath, markdown, session: updated };
  }

  async function extractMeetingForAghub(
    session: MeetingSession,
    explicitModel?: MeetingModelSelection | null,
  ): Promise<{
    structured: StructuredMeetingSyncData;
    summaryMarkdown: string;
  }> {
    const selectedModel =
      explicitModel !== undefined
        ? explicitModel
        : parseModelSelection(
            await stateApi.get(SUMMARY_MODEL_STATE_KEY).catch(() => null),
          );

    const transcriptText = session.segments
      .map((s) => `[${formatTimestamp(s.startSec)}] ${s.speaker}: ${s.text}`)
      .join("\n");

    if (aiApi?.complete && transcriptText.trim().length > 0) {
      try {
        const res = await aiApi.complete({
          role: "chat",
          ...(selectedModel
            ? {
                providerId: selectedModel.providerId,
                model: selectedModel.model,
                ...(typeof selectedModel.tier === "number"
                  ? { tier: selectedModel.tier }
                  : {}),
              }
            : {}),
          system:
            'You extract structured knowledge from meeting transcripts for an AgHub Knowledge Context. Return ONLY valid JSON with this exact shape: {"executiveSummary": string, "decisions": [{"title": string, "decision": string, "rationale": string, "consequences": string[]}], "openQuestions": [{"title": string, "question": string, "context": string}], "actionItems": string[]}. Match the transcript language. Keep arrays empty when none were discussed.',
          prompt: `Meeting title: ${session.title}\nDate: ${session.startedAt}\n${session.summaryMarkdown ? `\nExisting summary:\n${session.summaryMarkdown}\n` : ""}\nTranscript:\n${transcriptText}`,
          maxTokens: 1400,
        });
        const parsed = tryParseStructuredJson(res.text);
        if (parsed) {
          return {
            structured: parsed,
            summaryMarkdown:
              session.summaryMarkdown || renderSummaryFromStructured(parsed),
          };
        }
        if (res.text.trim()) {
          const fallbackStructured = parseSummaryMarkdownToStructured(
            res.text,
            session,
          );
          return {
            structured: fallbackStructured,
            summaryMarkdown: session.summaryMarkdown || res.text.trim(),
          };
        }
      } catch {
        // Fall through to deterministic summary parser below.
      }
    }

    const baseMarkdown =
      session.summaryMarkdown ||
      [
        "### Executive Summary",
        session.segments.length > 0
          ? session.segments
              .slice(0, 6)
              .map((s) => `${s.speaker}: ${s.text}`)
              .join("\n")
          : `Meeting "${session.title}" (${session.startedAt.slice(0, 10)}).`,
      ].join("\n");
    const structured = parseSummaryMarkdownToStructured(baseMarkdown, session);
    return {
      structured,
      summaryMarkdown: session.summaryMarkdown || baseMarkdown,
    };
  }

  async function syncSessionToAghub(
    sessionId: string,
    options: {
      mode?: "changeset" | "proposal";
      contextId?: string;
      summaryModel?: MeetingModelSelection | null;
    } = {},
  ): Promise<{ sync: MeetingAghubSyncRecord; session: MeetingSession }> {
    if (!aghubApi) {
      throw new Error(
        "AgHub capability is not available in this host context.",
      );
    }
    const session = await getSession(sessionId);
    if (!session) throw new Error(`Meeting session "${sessionId}" not found.`);
    if (session.segments.length === 0 && !session.summaryMarkdown) {
      throw new Error(
        "Cannot sync an empty meeting. Record transcript segments or add a summary first.",
      );
    }

    const mounts = await aghubApi.listMounts();
    const validMounts = mounts.filter((m) => m.context !== null);
    if (validMounts.length === 0) {
      throw new Error(
        "No AgHub Context is mounted in this Space. Mount an AgHub Context in the Context panel first.",
      );
    }

    const targetMount = options.contextId
      ? validMounts.find((m) => m.contextId === options.contextId)
      : (validMounts.find((m) => m.isPrimary) ?? validMounts[0]);
    if (!targetMount?.context) {
      throw new Error(
        "Selected AgHub Context mount was not found in this Space.",
      );
    }

    const effectiveMode: "changeset" | "proposal" =
      options.mode === "proposal" || targetMount.mode === "ro"
        ? "proposal"
        : "changeset";

    const { structured, summaryMarkdown } = await extractMeetingForAghub(
      session,
      options.summaryModel,
    );

    const contextSlug = targetMount.context.slug;
    const datePrefix = session.startedAt.slice(0, 10);
    const idSuffix =
      session.id
        .replace(/[^a-z0-9]/gi, "")
        .toLowerCase()
        .slice(-6) || "000001";
    const meetingSlug = slugifyAghubAscii(
      `meeting-${datePrefix}-${session.title}-${idSuffix}`,
      `meeting-${datePrefix}-${idSuffix}`,
      60,
    );
    const meetingSubjectUri = `aghub://contexts/${contextSlug}/subjects/${meetingSlug}`;
    const sourceLocator =
      session.exportedPath ?? `meeting-transcribe:${session.id}`;
    const origin =
      effectiveMode === "changeset" ? "user_confirmed" : "agent_inferred";

    const existingResources =
      (await aghubApi
        .listResources?.({ includeSuperseded: false })
        .catch(() => [])) ?? [];
    const existingByUri = new Map<string, Record<string, unknown>>();
    for (const item of existingResources) {
      const rec = asRecord(item);
      if (
        typeof rec.uri === "string" &&
        rec.contextId === targetMount.contextId
      ) {
        existingByUri.set(rec.uri, rec);
      }
    }

    const actionItemsMd =
      structured.actionItems.length > 0
        ? structured.actionItems.map((item) => `- [ ] ${item}`).join("\n")
        : "_No action items recorded._";

    const transcriptExcerptMd =
      session.segments.length > 0
        ? session.segments
            .slice(0, 12)
            .map(
              (seg) =>
                `- **[${formatTimestamp(seg.startSec)}]** **${seg.speaker}**: ${seg.text}`,
            )
            .join("\n")
        : "_No transcript segments recorded._";

    const meetingSections = [
      {
        sectionSlug: "executive-summary",
        heading: "Executive Summary",
        summary: structured.executiveSummary.slice(0, 180),
        bodyMd: structured.executiveSummary,
        position: 0,
      },
      {
        sectionSlug: "action-items",
        heading: "Action Items",
        summary: `${structured.actionItems.length} action item(s)`,
        bodyMd: actionItemsMd,
        position: 1,
      },
      {
        sectionSlug: "transcript-highlights",
        heading: "Transcript Highlights",
        summary: `${session.segments.length} transcript segment(s)`,
        bodyMd: transcriptExcerptMd,
        position: 2,
      },
    ];

    const summaryFact = {
      claim: structured.executiveSummary.slice(0, 280),
      quote: session.segments[0]?.text.slice(0, 200) ?? null,
      origin,
      sourceType: "doc_file",
      sourceLocator,
      occurredAt: session.startedAt,
      sectionSlug: "executive-summary",
    };

    const resourceUris: string[] = [meetingSubjectUri];
    const decisionSpecs = structured.decisions.map((item, idx) => {
      const slug = slugifyAghubAscii(
        `${item.title}-${idSuffix}-${idx + 1}`,
        `meeting-decision-${idSuffix}-${idx + 1}`,
        60,
      );
      const uri = `aghub://contexts/${contextSlug}/decisions/${slug}`;
      resourceUris.push(uri);
      return { item, slug, uri };
    });

    const questionSpecs = structured.openQuestions.map((item, idx) => {
      const slug = slugifyAghubAscii(
        `${item.title}-${idSuffix}-${idx + 1}`,
        `meeting-question-${idSuffix}-${idx + 1}`,
        60,
      );
      const uri = `aghub://contexts/${contextSlug}/questions/${slug}`;
      resourceUris.push(uri);
      return { item, slug, uri };
    });

    let changesetId: string | undefined;
    let proposalIds: string[] | undefined;

    if (effectiveMode === "changeset") {
      const operations: Record<string, unknown>[] = [];
      const existingSubject = existingByUri.get(meetingSubjectUri);
      if (existingSubject) {
        operations.push({
          op: "patch_section",
          uri: meetingSubjectUri,
          sectionSlug: "executive-summary",
          heading: "Executive Summary",
          summary: structured.executiveSummary.slice(0, 180),
          bodyMd: structured.executiveSummary,
          l0Abstract: structured.executiveSummary.slice(0, 240),
          l1Overview: summaryMarkdown,
          clearStale: true,
          facts: [summaryFact],
        });
        operations.push({
          op: "patch_section",
          uri: meetingSubjectUri,
          sectionSlug: "action-items",
          heading: "Action Items",
          summary: `${structured.actionItems.length} action item(s)`,
          bodyMd: actionItemsMd,
          clearStale: true,
        });
      } else {
        operations.push({
          op: "create",
          kind: "subject",
          slug: meetingSlug,
          origin,
          provisional: false,
          title: `${session.title} (${datePrefix})`,
          l0Abstract: structured.executiveSummary.slice(0, 240),
          l1Overview: summaryMarkdown,
          payload: {
            codePaths: session.exportedPath ? [session.exportedPath] : [],
            aliases: [session.title, `meeting:${session.id}`],
          },
          occurredAt: session.startedAt,
          sections: meetingSections,
          facts: [summaryFact],
        });
      }

      for (const { item, slug, uri } of decisionSpecs) {
        const fact = {
          claim: item.decision,
          origin,
          sourceType: "doc_file",
          sourceLocator,
          occurredAt: session.startedAt,
        };
        if (existingByUri.has(uri)) {
          operations.push({
            op: "update",
            uri,
            title: item.title,
            l0Abstract: item.decision.slice(0, 240),
            parentUri: meetingSubjectUri,
            origin,
            payload: {
              decision: item.decision,
              rationale: item.rationale,
              alternatives: [],
              consequences: item.consequences,
            },
            occurredAt: session.startedAt,
            facts: [fact],
          });
        } else {
          operations.push({
            op: "create",
            kind: "decision",
            slug,
            parentUri: meetingSubjectUri,
            origin,
            provisional: false,
            title: item.title,
            l0Abstract: item.decision.slice(0, 240),
            payload: {
              decision: item.decision,
              rationale: item.rationale,
              alternatives: [],
              consequences: item.consequences,
            },
            occurredAt: session.startedAt,
            facts: [fact],
          });
        }
      }

      for (const { item, slug, uri } of questionSpecs) {
        const fact = {
          claim: item.question,
          origin,
          sourceType: "doc_file",
          sourceLocator,
          occurredAt: session.startedAt,
        };
        if (existingByUri.has(uri)) {
          operations.push({
            op: "update",
            uri,
            title: item.title,
            l0Abstract: item.question.slice(0, 240),
            parentUri: meetingSubjectUri,
            origin,
            payload: {
              question: item.question,
              context: item.context,
              blockingUris: [],
              conflictingResourceIds: [],
            },
            occurredAt: session.startedAt,
            facts: [fact],
          });
        } else {
          operations.push({
            op: "create",
            kind: "open_question",
            slug,
            parentUri: meetingSubjectUri,
            origin,
            provisional: false,
            title: item.title,
            l0Abstract: item.question.slice(0, 240),
            payload: {
              question: item.question,
              context: item.context,
              blockingUris: [],
              conflictingResourceIds: [],
            },
            occurredAt: session.startedAt,
            facts: [fact],
          });
        }
      }

      const committed = asRecord(
        await aghubApi.commitChangeset({
          contextId: targetMount.contextId,
          sourceLocator,
          reason: `Sync meeting "${session.title}" (${datePrefix}) from Meeting Transcribe`,
          operations,
        }),
      );
      const cs = asRecord(committed.changeset);
      if (typeof cs.id === "string") {
        changesetId = cs.id;
      }
    } else {
      const governanceReason =
        targetMount.mode === "ro"
          ? "ro_mount_suggestion"
          : "unconfirmed_task_inference";
      proposalIds = [];

      const existingSubject = existingByUri.get(meetingSubjectUri);
      const summaryProposal = asRecord(
        await aghubApi.createProposal({
          contextId: targetMount.contextId,
          op: existingSubject ? "patch_section" : "create",
          targetUri: meetingSubjectUri,
          targetResourceId:
            typeof existingSubject?.id === "string" ? existingSubject.id : null,
          baseRevision:
            typeof existingSubject?.revision === "number"
              ? existingSubject.revision
              : null,
          proposedPayload: existingSubject
            ? {
                sectionSlug: "executive-summary",
                heading: "Executive Summary",
                summary: structured.executiveSummary.slice(0, 180),
                bodyMd: structured.executiveSummary,
                l0Abstract: structured.executiveSummary.slice(0, 240),
              }
            : {
                title: `${session.title} (${datePrefix})`,
                l0Abstract: structured.executiveSummary.slice(0, 240),
                l1Overview: summaryMarkdown,
                payload: {
                  codePaths: session.exportedPath ? [session.exportedPath] : [],
                  aliases: [session.title, `meeting:${session.id}`],
                },
                occurredAt: session.startedAt,
                sections: meetingSections,
              },
          facts: [summaryFact],
          governanceReason,
          sourceLocator,
        }),
      );
      if (typeof summaryProposal.id === "string") {
        proposalIds.push(summaryProposal.id);
      }

      for (const { item, uri } of decisionSpecs) {
        const existing = existingByUri.get(uri);
        const created = asRecord(
          await aghubApi.createProposal({
            contextId: targetMount.contextId,
            op: existing ? "update" : "create",
            targetUri: uri,
            targetResourceId:
              typeof existing?.id === "string" ? existing.id : null,
            baseRevision:
              typeof existing?.revision === "number" ? existing.revision : null,
            proposedPayload: {
              title: item.title,
              l0Abstract: item.decision.slice(0, 240),
              parentUri: meetingSubjectUri,
              payload: {
                decision: item.decision,
                rationale: item.rationale,
                alternatives: [],
                consequences: item.consequences,
              },
              occurredAt: session.startedAt,
            },
            facts: [
              {
                claim: item.decision,
                origin,
                sourceType: "doc_file",
                sourceLocator,
                occurredAt: session.startedAt,
              },
            ],
            governanceReason,
            sourceLocator,
          }),
        );
        if (typeof created.id === "string") {
          proposalIds.push(created.id);
        }
      }

      for (const { item, uri } of questionSpecs) {
        const existing = existingByUri.get(uri);
        const created = asRecord(
          await aghubApi.createProposal({
            contextId: targetMount.contextId,
            op: existing ? "update" : "create",
            targetUri: uri,
            targetResourceId:
              typeof existing?.id === "string" ? existing.id : null,
            baseRevision:
              typeof existing?.revision === "number" ? existing.revision : null,
            proposedPayload: {
              title: item.title,
              l0Abstract: item.question.slice(0, 240),
              parentUri: meetingSubjectUri,
              payload: {
                question: item.question,
                context: item.context,
                blockingUris: [],
                conflictingResourceIds: [],
              },
              occurredAt: session.startedAt,
            },
            facts: [
              {
                claim: item.question,
                origin,
                sourceType: "doc_file",
                sourceLocator,
                occurredAt: session.startedAt,
              },
            ],
            governanceReason,
            sourceLocator,
          }),
        );
        if (typeof created.id === "string") {
          proposalIds.push(created.id);
        }
      }
    }

    const syncRecord: MeetingAghubSyncRecord = {
      syncedAt: new Date().toISOString(),
      mode: effectiveMode,
      contextId: targetMount.contextId,
      contextUri: targetMount.contextUri,
      contextTitle: targetMount.context.title,
      ...(changesetId ? { changesetId } : {}),
      ...(proposalIds ? { proposalIds } : {}),
      resourceUris,
      counts: {
        summary: 1,
        decisions: decisionSpecs.length,
        openQuestions: questionSpecs.length,
      },
    };

    const updated = await upsertSession({
      ...session,
      summaryMarkdown,
      aghubSync: syncRecord,
      updatedAt: new Date().toISOString(),
    });
    return { sync: syncRecord, session: updated };
  }

  // Agent tools
  const toolListSessions = async () => {
    const sessions = await loadSessions();
    return {
      sessions: sessions.map((s) => ({
        id: s.id,
        title: s.title,
        status: s.status,
        startedAt: s.startedAt,
        durationSec: s.durationSec,
        segmentCount: s.segments.length,
        hasSummary: Boolean(s.summaryMarkdown),
        exportedPath: s.exportedPath,
      })),
    };
  };

  const toolGetTranscript = async (raw: unknown) => {
    const input = asRecord(raw);
    const sessionId = String(input.sessionId ?? "");
    const session = await getSession(sessionId);
    if (!session) throw new Error(`Meeting session "${sessionId}" not found.`);
    return { session, markdown: renderMeetingMarkdown(session) };
  };

  const toolSummarize = async (raw: unknown) => {
    const input = asRecord(raw);
    const session = await summarizeSession(String(input.sessionId ?? ""));
    return { sessionId: session.id, summaryMarkdown: session.summaryMarkdown };
  };

  const toolTranslate = async (raw: unknown) => {
    const input = asRecord(raw);
    const res = await translateSession(String(input.sessionId ?? ""), {
      targetLanguage: String(input.targetLanguage ?? ""),
    });
    return {
      sessionId: res.session.id,
      targetLanguage: res.targetLanguage,
      translatedCount: res.translatedCount,
      translatedSummaryMarkdown: res.session.translatedSummaryMarkdown ?? null,
    };
  };

  const toolSaveMarkdown = async (raw: unknown) => {
    const input = asRecord(raw);
    const res = await exportSessionMarkdown(
      String(input.sessionId ?? ""),
      typeof input.relativePath === "string" ? input.relativePath : undefined,
    );
    return { sessionId: res.session.id, path: res.path };
  };

  const toolSyncAghub = async (raw: unknown) => {
    const input = asRecord(raw);
    const mode =
      input.mode === "proposal" || input.mode === "changeset"
        ? input.mode
        : undefined;
    const contextId =
      typeof input.contextId === "string" && input.contextId.trim()
        ? input.contextId.trim()
        : undefined;
    const res = await syncSessionToAghub(String(input.sessionId ?? ""), {
      mode,
      contextId,
    });
    return { sessionId: res.session.id, sync: res.sync };
  };

  const handleHttp: HttpHandler = async (request) => {
    const url = new URL(request.url, "http://localhost");
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    try {
      if (method === "GET" && pathname === "/api/platform") {
        const platform =
          typeof process !== "undefined" ? process.platform : "unknown";
        return Response.json({
          platform,
          macOsLoopbackSupported: platform === "darwin",
          discardRawAudioDefault: true,
        });
      }

      if (method === "GET" && pathname === "/api/aghub/status") {
        if (!aghubApi) {
          return Response.json({ available: false, mounts: [] });
        }
        const mounts = (await aghubApi.listMounts().catch(() => []))
          .filter((m) => m.context !== null)
          .map((m) => ({
            mountId: m.id,
            contextId: m.contextId,
            contextUri: m.contextUri,
            mode: m.mode,
            isPrimary: m.isPrimary,
            title: m.context?.title ?? m.contextUri,
            slug: m.context?.slug ?? "",
          }));
        return Response.json({
          available: mounts.length > 0,
          mounts,
        });
      }

      if (method === "GET" && pathname === "/api/sessions") {
        return Response.json({ sessions: await loadSessions() });
      }

      if (method === "POST" && pathname === "/api/sessions") {
        const body = asRecord(await request.json().catch(() => ({})));
        const nowIso = new Date().toISOString();
        const session: MeetingSession = {
          id: makeId("mtg"),
          title:
            typeof body.title === "string" && body.title.trim()
              ? body.title.trim()
              : `Meeting ${nowIso.slice(0, 16).replace("T", " ")}`,
          captureMode: parseCaptureMode(body.captureMode),
          discardRawAudio: body.discardRawAudio !== false,
          language:
            typeof body.language === "string" && body.language.trim()
              ? body.language.trim()
              : null,
          translationTargetLanguage: normalizeTranslationLanguage(
            body.translationTargetLanguage,
          ),
          status: "recording",
          startedAt: nowIso,
          endedAt: null,
          durationSec: 0,
          segments: [],
          summaryMarkdown: null,
          translatedSummaryMarkdown: null,
          exportedPath: null,
          updatedAt: nowIso,
        };
        await upsertSession(session);
        return Response.json({ session }, { status: 201 });
      }

      const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
      if (sessionMatch?.[1]) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        if (method === "GET") {
          const session = await getSession(sessionId);
          if (!session)
            return Response.json({ error: "not_found" }, { status: 404 });
          return Response.json({ session });
        }
        if (method === "PATCH") {
          const session = await getSession(sessionId);
          if (!session)
            return Response.json({ error: "not_found" }, { status: 404 });
          const body = asRecord(await request.json().catch(() => ({})));
          const updated: MeetingSession = {
            ...session,
            title:
              typeof body.title === "string" && body.title.trim()
                ? body.title.trim()
                : session.title,
            ...("translationTargetLanguage" in body
              ? {
                  translationTargetLanguage: normalizeTranslationLanguage(
                    body.translationTargetLanguage,
                  ),
                }
              : {}),
            status:
              body.status === "recording" ||
              body.status === "paused" ||
              body.status === "completed"
                ? body.status
                : session.status,
            durationSec:
              typeof body.durationSec === "number"
                ? Math.max(session.durationSec, body.durationSec)
                : session.durationSec,
            endedAt:
              body.status === "completed"
                ? (session.endedAt ?? new Date().toISOString())
                : session.endedAt,
            updatedAt: new Date().toISOString(),
          };
          await upsertSession(updated);
          return Response.json({ session: updated });
        }
        if (method === "DELETE") {
          const sessions = await loadSessions();
          const filtered = sessions.filter((s) => s.id !== sessionId);
          await saveSessions(filtered);
          return Response.json({ deleted: true });
        }
      }

      const chunkMatch = /^\/api\/sessions\/([^/]+)\/chunks$/.exec(pathname);
      if (method === "POST" && chunkMatch?.[1]) {
        const sessionId = decodeURIComponent(chunkMatch[1]);
        const session = await getSession(sessionId);
        if (!session)
          return Response.json({ error: "not_found" }, { status: 404 });
        const body = asRecord(await request.json().catch(() => ({})));
        const source: MeetingAudioSource =
          body.source === "system" ? "system" : "mic";
        const speaker =
          typeof body.speaker === "string" && body.speaker.trim()
            ? body.speaker.trim()
            : source === "system"
              ? "Meeting"
              : "You";
        const startSec = Number(body.startSec ?? session.durationSec);
        const endSec = Number(body.endSec ?? startSec + 8);

        const explicitTranscribeModel =
          parseModelSelection(body.transcribeModel) ??
          parseModelSelection({
            providerId: body.providerId,
            model: body.model,
          });

        let transcriptText =
          typeof body.text === "string" ? body.text.trim() : "";
        let sttMeta: { engine?: string; model?: string } = {};
        if (
          !transcriptText &&
          typeof body.audioBase64 === "string" &&
          body.audioBase64
        ) {
          const stt = await transcribeViaAura({
            audioBase64: body.audioBase64,
            mimeType:
              typeof body.mimeType === "string" ? body.mimeType : "audio/webm",
            language: session.language,
            prompt: `Meeting: ${session.title}`,
            modelSelection: explicitTranscribeModel,
          });
          transcriptText = stt.text.trim();
          sttMeta = { engine: stt.engine, model: stt.model };
        }
        // Raw audio is intentionally never persisted when discardRawAudio is true.

        const effectiveTranslationTarget =
          "translationTargetLanguage" in body
            ? normalizeTranslationLanguage(body.translationTargetLanguage)
            : normalizeTranslationLanguage(session.translationTargetLanguage);
        const explicitTranslationModel =
          "translationModel" in body || "summaryModel" in body
            ? (parseModelSelection(body.translationModel) ??
              parseModelSelection(body.summaryModel))
            : undefined;

        let addedSegment: MeetingSegment | null = null;
        let translationError: string | undefined;
        if (transcriptText) {
          let translatedText: string | null = null;
          let translatedLanguage: string | null = null;
          if (effectiveTranslationTarget && aiApi?.complete) {
            try {
              const translated = await translateSingleText({
                text: transcriptText,
                targetLanguage: effectiveTranslationTarget,
                meetingTitle: session.title,
                modelSelection: explicitTranslationModel,
              });
              if (translated) {
                translatedText = translated;
                translatedLanguage = effectiveTranslationTarget;
              }
            } catch (err) {
              translationError =
                err instanceof Error ? err.message : String(err);
            }
          }
          addedSegment = {
            id: makeId("seg"),
            startSec,
            endSec,
            source,
            speaker,
            text: transcriptText,
            ...(translatedText ? { translatedText, translatedLanguage } : {}),
            createdAt: new Date().toISOString(),
          };
          session.segments.push(addedSegment);
        }
        const updated: MeetingSession = {
          ...session,
          ...(effectiveTranslationTarget !==
          normalizeTranslationLanguage(session.translationTargetLanguage)
            ? { translationTargetLanguage: effectiveTranslationTarget }
            : {}),
          durationSec: Math.max(session.durationSec, endSec),
          updatedAt: new Date().toISOString(),
        };
        await upsertSession(updated);
        return Response.json({
          segment: addedSegment,
          session: updated,
          ...sttMeta,
          ...(translationError ? { translationError } : {}),
        });
      }

      const summarizeMatch = /^\/api\/sessions\/([^/]+)\/summarize$/.exec(
        pathname,
      );
      if (method === "POST" && summarizeMatch?.[1]) {
        const sessionId = decodeURIComponent(summarizeMatch[1]);
        const body = asRecord(await request.json().catch(() => ({})));
        const hasExplicitModel =
          "summaryModel" in body || ("providerId" in body && "model" in body);
        const explicitSummaryModel = hasExplicitModel
          ? (parseModelSelection(body.summaryModel) ??
            parseModelSelection({
              providerId: body.providerId,
              model: body.model,
              tier: body.tier,
            }))
          : undefined;
        const updated = await summarizeSession(sessionId, explicitSummaryModel);
        return Response.json({ session: updated });
      }

      const translateMatch = /^\/api\/sessions\/([^/]+)\/translate$/.exec(
        pathname,
      );
      if (method === "POST" && translateMatch?.[1]) {
        const sessionId = decodeURIComponent(translateMatch[1]);
        const body = asRecord(await request.json().catch(() => ({})));
        const hasExplicitModel =
          "translationModel" in body ||
          "summaryModel" in body ||
          ("providerId" in body && "model" in body);
        const explicitTranslationModel = hasExplicitModel
          ? (parseModelSelection(body.translationModel) ??
            parseModelSelection(body.summaryModel) ??
            parseModelSelection({
              providerId: body.providerId,
              model: body.model,
              tier: body.tier,
            }))
          : undefined;
        const result = await translateSession(sessionId, {
          targetLanguage: String(body.targetLanguage ?? ""),
          translationModel: explicitTranslationModel,
          includeSummary: body.includeSummary !== false,
        });
        return Response.json(result);
      }

      const exportMatch = /^\/api\/sessions\/([^/]+)\/export$/.exec(pathname);
      if (method === "POST" && exportMatch?.[1]) {
        const sessionId = decodeURIComponent(exportMatch[1]);
        const body = asRecord(await request.json().catch(() => ({})));
        const res = await exportSessionMarkdown(
          sessionId,
          typeof body.relativePath === "string" ? body.relativePath : undefined,
        );
        return Response.json(res);
      }

      const syncAghubMatch = /^\/api\/sessions\/([^/]+)\/sync-aghub$/.exec(
        pathname,
      );
      if (method === "POST" && syncAghubMatch?.[1]) {
        const sessionId = decodeURIComponent(syncAghubMatch[1]);
        const body = asRecord(await request.json().catch(() => ({})));
        const mode =
          body.mode === "proposal" || body.mode === "changeset"
            ? body.mode
            : undefined;
        const contextId =
          typeof body.contextId === "string" && body.contextId.trim()
            ? body.contextId.trim()
            : undefined;
        const hasExplicitModel = "summaryModel" in body;
        const summaryModel = hasExplicitModel
          ? parseModelSelection(body.summaryModel)
          : undefined;
        const res = await syncSessionToAghub(sessionId, {
          mode,
          contextId,
          summaryModel,
        });
        return Response.json(res);
      }

      return Response.json({ error: "not_found" }, { status: 404 });
    } catch (error) {
      return Response.json(
        {
          error: "meeting_transcribe_error",
          message: error instanceof Error ? error.message : String(error),
        },
        { status: 500 },
      );
    }
  };

  ctx.registerTool?.("meeting_list_sessions", toolListSessions);
  ctx.registerTool?.("meeting_get_transcript", toolGetTranscript);
  ctx.registerTool?.("meeting_summarize", toolSummarize);
  ctx.registerTool?.("meeting_translate", toolTranslate);
  ctx.registerTool?.("meeting_save_markdown", toolSaveMarkdown);
  ctx.registerTool?.("meeting_sync_aghub", toolSyncAghub);

  if (typeof ctx.registerHttpHandler === "function") {
    ctx.registerHttpHandler(handleHttp);
  } else {
    ctx.onFetch?.(handleHttp);
  }

  return {
    fetch: handleHttp,
    tools: {
      meeting_list_sessions: toolListSessions,
      meeting_get_transcript: toolGetTranscript,
      meeting_summarize: toolSummarize,
      meeting_translate: toolTranslate,
      meeting_save_markdown: toolSaveMarkdown,
      meeting_sync_aghub: toolSyncAghub,
    },
  };
}
