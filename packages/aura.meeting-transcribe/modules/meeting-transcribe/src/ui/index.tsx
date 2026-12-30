import {
  type AuraClient,
  type AuraModelSelection,
  type AuraPermissionSettingsPane,
  type AuraPermissionStatusResult,
  createAuraClient,
} from "@aura/app-sdk";
import {
  AudioLines,
  Check,
  ChevronDown,
  Copy,
  Database,
  ExternalLink,
  FileDown,
  Headphones,
  Languages,
  Mic,
  Pause,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

const TRANSCRIBE_MODEL_STATE_KEY = "meeting_transcribe.transcribeModel";
const SUMMARY_MODEL_STATE_KEY = "meeting_transcribe.summaryModel";
const CAPTURE_MODE_STATE_KEY = "meeting_transcribe.captureMode";
const TRANSLATION_TARGET_STATE_KEY =
  "meeting_transcribe.translationTargetLanguage";
const TRANSCRIBE_PROVIDERS = [
  "openai",
  "google",
  "openai-compatible",
  "neurogate-cloud",
];

const TRANSLATION_LANGUAGES = [
  { value: "", label: "Translate: Off" },
  { value: "zh-Hant", label: "繁體中文" },
  { value: "zh-Hans", label: "简体中文" },
  { value: "en", label: "English" },
  { value: "ja", label: "日本語" },
  { value: "ko", label: "한국어" },
  { value: "es", label: "Español" },
  { value: "fr", label: "Français" },
  { value: "de", label: "Deutsch" },
  { value: "pt", label: "Português" },
  { value: "vi", label: "Tiếng Việt" },
  { value: "th", label: "ไทย" },
] as const;

const TRACKED_PERMISSIONS: readonly AuraPermissionSettingsPane[] = [
  "microphone",
  "system-audio",
  "screen-recording",
];

type MeetingAudioSource = "mic" | "system";
type MeetingCaptureMode = "mic_and_system" | "system_only" | "mic_only";
type TranslationDisplayMode = "bilingual" | "translated" | "original";

type MeetingSegment = {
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

type MeetingAghubSyncRecord = {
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

type AghubMountOption = {
  mountId: string;
  contextId: string;
  contextUri: string;
  mode: "ro" | "rw";
  isPrimary: boolean;
  title: string;
  slug: string;
};

type MeetingSession = {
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

function labelForLanguage(code: string | null | undefined): string {
  if (!code) return "";
  const found = TRANSLATION_LANGUAGES.find((item) => item.value === code);
  return found ? found.label : code;
}

function labelForPermission(permission: AuraPermissionSettingsPane): string {
  switch (permission) {
    case "microphone":
      return "Microphone";
    case "system-audio":
      return "System Audio";
    case "screen-recording":
      return "Screen Recording";
    case "accessibility":
      return "Accessibility";
    case "full-disk":
      return "Full Disk Access";
  }
}

function isCaptureMode(value: unknown): value is MeetingCaptureMode {
  return (
    value === "mic_and_system" ||
    value === "system_only" ||
    value === "mic_only"
  );
}

function formatClock(sec: number): string {
  const clamped = Math.max(0, Math.floor(sec));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

function pickMimeType(): string {
  if (typeof MediaRecorder === "undefined") return "audio/webm";
  for (const mime of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"]) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return "audio/webm";
}

function isValidModelSelection(value: unknown): value is AuraModelSelection {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { providerId?: unknown }).providerId === "string" &&
    (value as { providerId: string }).providerId.length > 0 &&
    typeof (value as { model?: unknown }).model === "string" &&
    (value as { model: string }).model.length > 0
  );
}

function isMediaPermissionError(cause: unknown): boolean {
  const errName =
    cause instanceof Error
      ? cause.name
      : typeof cause === "object" &&
          cause !== null &&
          "name" in cause &&
          typeof (cause as { name?: unknown }).name === "string"
        ? (cause as { name: string }).name
        : "";
  const message = cause instanceof Error ? cause.message : String(cause ?? "");
  return (
    errName === "NotAllowedError" ||
    errName === "PermissionDeniedError" ||
    /permission|denied|not allowed/i.test(message)
  );
}

function formatMediaPermissionError(cause: unknown): string {
  const errName =
    cause instanceof Error
      ? cause.name
      : typeof cause === "object" &&
          cause !== null &&
          "name" in cause &&
          typeof (cause as { name?: unknown }).name === "string"
        ? (cause as { name: string }).name
        : "";
  const message = cause instanceof Error ? cause.message : String(cause ?? "");
  if (isMediaPermissionError(cause)) {
    return "Microphone permission denied. On macOS, enable Microphone for Aura Workspace in System Settings → Privacy & Security → Microphone, then retry (or restart Aura after granting).";
  }
  if (errName === "NotFoundError" || errName === "DevicesNotFoundError") {
    return "No microphone device was found. Connect an audio input device and try again.";
  }
  return message || "Could not start recording.";
}

export function App() {
  const clientRef = useRef<AuraClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = createAuraClient();
  }
  const client = clientRef.current;

  const [sessions, setSessions] = useState<MeetingSession[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [captureMode, setCaptureMode] =
    useState<MeetingCaptureMode>("mic_and_system");
  const [translationTarget, setTranslationTarget] = useState<string>("");
  const [translationView, setTranslationView] =
    useState<TranslationDisplayMode>("bilingual");
  const [discardRawAudio, setDiscardRawAudio] = useState(true);
  const [titleDraft, setTitleDraft] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [elapsedSec, setElapsedSec] = useState(0);
  const [recordingSessionId, setRecordingSessionId] = useState<string | null>(
    null,
  );
  const [isPaused, setIsPaused] = useState(false);
  const [micActive, setMicActive] = useState(false);
  const [systemLoopbackActive, setSystemLoopbackActive] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeSettingsPane, setNoticeSettingsPane] =
    useState<AuraPermissionSettingsPane | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorSettingsPane, setErrorSettingsPane] =
    useState<AuraPermissionSettingsPane | null>(null);
  const [showPermissionsPanel, setShowPermissionsPanel] = useState(false);
  const [permissionStates, setPermissionStates] = useState<
    Partial<Record<AuraPermissionSettingsPane, AuraPermissionStatusResult>>
  >({});
  const [requestingPermission, setRequestingPermission] =
    useState<AuraPermissionSettingsPane | null>(null);

  const [transcribeModel, setTranscribeModel] =
    useState<AuraModelSelection | null>(null);
  const [transcribeModelLabel, setTranscribeModelLabel] = useState<
    string | null
  >(null);
  const [summaryModel, setSummaryModel] = useState<AuraModelSelection | null>(
    null,
  );
  const [summaryModelLabel, setSummaryModelLabel] = useState<string | null>(
    null,
  );
  const [aghubMounts, setAghubMounts] = useState<AghubMountOption[]>([]);

  const transcribeModelRef = useRef<AuraModelSelection | null>(null);
  transcribeModelRef.current = transcribeModel;
  const summaryModelRef = useRef<AuraModelSelection | null>(null);
  summaryModelRef.current = summaryModel;
  const translationTargetRef = useRef<string>("");
  translationTargetRef.current = translationTarget;

  const micStreamRef = useRef<MediaStream | null>(null);
  const sysStreamRef = useRef<MediaStream | null>(null);
  const micRecorderRef = useRef<MediaRecorder | null>(null);
  const sysRecorderRef = useRef<MediaRecorder | null>(null);
  const chunkTimerRef = useRef<number | null>(null);
  const clockTimerRef = useRef<number | null>(null);
  const elapsedRef = useRef(0);
  const pausedRef = useRef(false);

  const loadSessions = useCallback(async () => {
    try {
      const res = await client.backend.fetch("/api/sessions");
      const body = (await res.json().catch(() => ({}))) as {
        sessions?: MeetingSession[];
      };
      const list = Array.isArray(body.sessions) ? body.sessions : [];
      setSessions(list);
      setSelectedId((prev) => prev ?? list[0]?.id ?? null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [client]);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await client.backend.fetch("/api/aghub/status");
        if (!res.ok) return;
        const body = (await res.json().catch(() => ({}))) as {
          mounts?: AghubMountOption[];
        };
        if (!cancelled && Array.isArray(body.mounts)) {
          setAghubMounts(body.mounts);
        }
      } catch {
        // AgHub status check is best-effort.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client]);

  const refreshPermissions = useCallback(async () => {
    if (typeof client.ui.getPermissionStatus !== "function") return;
    const entries = await Promise.all(
      TRACKED_PERMISSIONS.map(async (permission) => {
        try {
          const info = await client.ui.getPermissionStatus({ permission });
          return [permission, info] as const;
        } catch {
          return null;
        }
      }),
    );
    const next: Partial<
      Record<AuraPermissionSettingsPane, AuraPermissionStatusResult>
    > = {};
    for (const entry of entries) {
      if (entry) next[entry[0]] = entry[1];
    }
    if (Object.keys(next).length > 0) {
      setPermissionStates(next);
    }
  }, [client]);

  useEffect(() => {
    void refreshPermissions();
    const onFocus = () => {
      void refreshPermissions();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshPermissions]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [
          savedTranscribe,
          savedSummary,
          savedCaptureMode,
          savedTranslationTarget,
          modelCatalog,
        ] = await Promise.all([
          client.state
            .get<unknown>(TRANSCRIBE_MODEL_STATE_KEY)
            .catch(() => null),
          client.state.get<unknown>(SUMMARY_MODEL_STATE_KEY).catch(() => null),
          client.state.get<unknown>(CAPTURE_MODE_STATE_KEY).catch(() => null),
          client.state
            .get<unknown>(TRANSLATION_TARGET_STATE_KEY)
            .catch(() => null),
          client.ai.listModels({ category: "all" }).catch(() => null),
        ]);
        if (cancelled) return;
        const findLabel = (sel: AuraModelSelection | null) => {
          if (!sel) return null;
          const match = modelCatalog?.models?.find(
            (m) => m.providerId === sel.providerId && m.model === sel.model,
          );
          return match?.label ?? sel.model;
        };
        if (isValidModelSelection(savedTranscribe)) {
          setTranscribeModel(savedTranscribe);
          setTranscribeModelLabel(findLabel(savedTranscribe));
        }
        if (isValidModelSelection(savedSummary)) {
          setSummaryModel(savedSummary);
          setSummaryModelLabel(findLabel(savedSummary));
        }
        if (isCaptureMode(savedCaptureMode)) {
          setCaptureMode(savedCaptureMode);
        }
        if (typeof savedTranslationTarget === "string") {
          setTranslationTarget(savedTranslationTarget);
        }
      } catch {
        // Non-fatal: model labels default to Aura defaults.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client]);

  const handleSelectTranscribeModel = useCallback(
    async (anchor?: {
      top: number;
      left: number;
      width: number;
      height: number;
    }) => {
      try {
        const result = await client.ai.selectModel({
          title: "Select Transcription Model",
          description:
            "Choose which model transcribes meeting audio (OpenAI, Gemini, Deepgram, or Neurogate Cloud).",
          value: transcribeModel,
          allowDefault: true,
          defaultLabel: "Follow Aura transcription default",
          includeThinking: false,
          ...(anchor ? { anchor } : {}),
          filter: { providers: TRANSCRIBE_PROVIDERS },
        });
        if (!result.confirmed) return;
        setTranscribeModel(result.selection);
        setTranscribeModelLabel(
          result.selection
            ? (result.model?.label ?? result.selection.model)
            : null,
        );
        if (result.selection) {
          await client.state
            .set(TRANSCRIBE_MODEL_STATE_KEY, result.selection)
            .catch(() => {});
          void client.ui
            .showToast({
              title: `Transcribe model: ${result.model?.label ?? result.selection.model}`,
              variant: "success",
            })
            .catch(() => {});
        } else {
          await client.state.delete(TRANSCRIBE_MODEL_STATE_KEY).catch(() => {});
          void client.ui
            .showToast({
              title: "Transcribe model reset to Aura default",
              variant: "default",
            })
            .catch(() => {});
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [client, transcribeModel],
  );

  const handleSelectSummaryModel = useCallback(
    async (anchor?: {
      top: number;
      left: number;
      width: number;
      height: number;
    }) => {
      try {
        const result = await client.ai.selectModel({
          title: "Select AI Summary Model",
          description:
            "Choose which model organizes meeting summaries, key decisions, and action items.",
          value: summaryModel,
          allowDefault: true,
          defaultLabel: "Follow Aura chat default",
          includeThinking: true,
          ...(anchor ? { anchor } : {}),
          filter: { category: "chat" },
        });
        if (!result.confirmed) return;
        setSummaryModel(result.selection);
        setSummaryModelLabel(
          result.selection
            ? (result.model?.label ?? result.selection.model)
            : null,
        );
        if (result.selection) {
          await client.state
            .set(SUMMARY_MODEL_STATE_KEY, result.selection)
            .catch(() => {});
          void client.ui
            .showToast({
              title: `AI Summary model: ${result.model?.label ?? result.selection.model}`,
              variant: "success",
            })
            .catch(() => {});
        } else {
          await client.state.delete(SUMMARY_MODEL_STATE_KEY).catch(() => {});
          void client.ui
            .showToast({
              title: "AI Summary model reset to Aura default",
              variant: "default",
            })
            .catch(() => {});
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [client, summaryModel],
  );

  const stopStreams = useCallback(() => {
    if (chunkTimerRef.current !== null) {
      window.clearInterval(chunkTimerRef.current);
      chunkTimerRef.current = null;
    }
    if (clockTimerRef.current !== null) {
      window.clearInterval(clockTimerRef.current);
      clockTimerRef.current = null;
    }
    for (const rec of [micRecorderRef.current, sysRecorderRef.current]) {
      if (rec && rec.state !== "inactive") {
        try {
          rec.stop();
        } catch {
          // Ignore teardown errors.
        }
      }
    }
    micRecorderRef.current = null;
    sysRecorderRef.current = null;
    for (const stream of [micStreamRef.current, sysStreamRef.current]) {
      if (stream) {
        for (const track of stream.getTracks()) track.stop();
      }
    }
    micStreamRef.current = null;
    sysStreamRef.current = null;
    setMicActive(false);
    setSystemLoopbackActive(false);
  }, []);

  useEffect(() => stopStreams, [stopStreams]);

  const uploadAudioChunk = useCallback(
    async (
      sessionId: string,
      blob: Blob,
      source: MeetingAudioSource,
      startSec: number,
      endSec: number,
    ) => {
      if (blob.size < 800) return;
      try {
        const audioBase64 = await blobToBase64(blob);
        const activeTranscribeModel = transcribeModelRef.current;
        const activeSummaryModel = summaryModelRef.current;
        const activeTranslationTarget = translationTargetRef.current.trim();
        const res = await client.backend.fetch(
          `/api/sessions/${encodeURIComponent(sessionId)}/chunks`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              audioBase64,
              mimeType: blob.type || "audio/webm",
              source,
              speaker: source === "system" ? "Meeting" : "You",
              startSec,
              endSec,
              ...(activeTranscribeModel
                ? { transcribeModel: activeTranscribeModel }
                : {}),
              ...(activeTranslationTarget
                ? {
                    translationTargetLanguage: activeTranslationTarget,
                    ...(activeSummaryModel
                      ? { translationModel: activeSummaryModel }
                      : {}),
                  }
                : {}),
            }),
          },
        );
        const body = (await res.json().catch(() => ({}))) as {
          session?: MeetingSession;
          message?: string;
          translationError?: string;
        };
        if (!res.ok) {
          if (body.message) {
            setError(body.message);
          }
          return;
        }
        const updatedSession = body.session;
        if (updatedSession) {
          setSessions((prev) =>
            prev.map((s) => (s.id === updatedSession.id ? updatedSession : s)),
          );
        }
        if (body.translationError) {
          setNotice(
            `Transcript saved, but live AI translation failed: ${body.translationError}`,
          );
          setNoticeSettingsPane(null);
        }
      } catch (cause) {
        setError(
          cause instanceof Error ? cause.message : "Audio chunk upload failed.",
        );
      }
    },
    [client],
  );

  const startRecorderCycle = useCallback(
    (
      stream: MediaStream,
      source: MeetingAudioSource,
      sessionId: string,
      ref: React.MutableRefObject<MediaRecorder | null>,
    ) => {
      const mimeType = pickMimeType();
      let chunkStart = elapsedRef.current;
      let parts: Blob[] = [];

      const launch = () => {
        if (!stream.active) return;
        chunkStart = elapsedRef.current;
        parts = [];
        const recorder = new MediaRecorder(stream, { mimeType });
        ref.current = recorder;
        recorder.ondataavailable = (ev) => {
          if (ev.data.size > 0) parts.push(ev.data);
        };
        recorder.onstop = () => {
          const captured = parts.splice(0);
          const endSec = elapsedRef.current;
          if (captured.length > 0) {
            void uploadAudioChunk(
              sessionId,
              new Blob(captured, { type: mimeType }),
              source,
              chunkStart,
              endSec,
            );
          }
        };
        recorder.start();
      };

      launch();
      return () => {
        const current = ref.current;
        if (current && current.state === "recording") {
          current.stop();
          if (!pausedRef.current && stream.active) {
            launch();
          }
        }
      };
    },
    [uploadAudioChunk],
  );

  const handleOpenPermissionSettings = useCallback(
    async (permission: AuraPermissionSettingsPane) => {
      try {
        const result = await client.ui.openPermissionSettings({ permission });
        if (!result.opened) {
          setNotice(
            `Could not open OS System Settings automatically. Please allow ${labelForPermission(permission)} for Aura Workspace in your system privacy settings.`,
          );
          setNoticeSettingsPane(null);
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [client],
  );

  const handleRequestPermission = useCallback(
    async (permission: AuraPermissionSettingsPane) => {
      setRequestingPermission(permission);
      setError(null);
      setErrorSettingsPane(null);
      try {
        if (typeof client.ui.requestPermission === "function") {
          const result = await client.ui.requestPermission({
            permission,
            openSettings: true,
          });
          setPermissionStates((prev) => ({ ...prev, [permission]: result }));
          const permLabel = labelForPermission(permission);
          if (result.status === "granted") {
            setNotice(`${permLabel} permission is granted.`);
            setNoticeSettingsPane(null);
          } else if (result.openedSettings && result.requiresRestart) {
            setNotice(
              `Opened OS System Settings for ${permLabel}. Enable Aura Workspace, then restart Aura to apply.`,
            );
            setNoticeSettingsPane(permission);
          } else if (result.openedSettings) {
            setNotice(
              `Opened OS System Settings for ${permLabel}. Enable Aura Workspace and return here to record.`,
            );
            setNoticeSettingsPane(permission);
          } else {
            setNotice(
              `Please enable ${permLabel} for Aura Workspace in OS System Settings.`,
            );
            setNoticeSettingsPane(permission);
          }
          return;
        }
        await handleOpenPermissionSettings(permission);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setRequestingPermission(null);
      }
    },
    [client, handleOpenPermissionSettings],
  );

  const handleCaptureModeChange = useCallback(
    (nextMode: MeetingCaptureMode) => {
      setCaptureMode(nextMode);
      void client.state.set(CAPTURE_MODE_STATE_KEY, nextMode).catch(() => {});
    },
    [client],
  );

  const handleTranslationTargetChange = useCallback(
    (nextLang: string) => {
      setTranslationTarget(nextLang);
      void client.state
        .set(TRANSLATION_TARGET_STATE_KEY, nextLang)
        .catch(() => {});
      if (recordingSessionId) {
        void client.backend
          .fetch(`/api/sessions/${encodeURIComponent(recordingSessionId)}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              translationTargetLanguage: nextLang || null,
            }),
          })
          .then(async (res) => {
            const body = (await res.json().catch(() => ({}))) as {
              session?: MeetingSession;
            };
            const updatedSession = body.session;
            if (updatedSession) {
              setSessions((prev) =>
                prev.map((s) =>
                  s.id === updatedSession.id ? updatedSession : s,
                ),
              );
            }
          })
          .catch(() => {});
      }
    },
    [client, recordingSessionId],
  );

  const startMeeting = useCallback(async () => {
    setError(null);
    setErrorSettingsPane(null);
    setNotice(null);
    setNoticeSettingsPane(null);
    const wantsMic = captureMode !== "system_only";
    const wantsSystem = captureMode !== "mic_only";

    try {
      let micStream: MediaStream | null = null;
      if (wantsMic) {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        micStreamRef.current = micStream;
        setMicActive(true);
      }

      let sysStream: MediaStream | null = null;
      if (wantsSystem) {
        if (!navigator.mediaDevices.getDisplayMedia) {
          if (captureMode === "system_only") {
            throw new Error(
              "System audio capture is not supported in this environment.",
            );
          }
          setNotice(
            "System audio capture is unavailable — continuing with Microphone only.",
          );
        } else {
          try {
            const display = await navigator.mediaDevices.getDisplayMedia({
              audio: true,
              video: true,
            });
            // Drop video tracks immediately — only keep system audio loopback.
            for (const vTrack of display.getVideoTracks()) vTrack.stop();
            if (display.getAudioTracks().length > 0) {
              sysStream = new MediaStream(display.getAudioTracks());
              sysStreamRef.current = sysStream;
              setSystemLoopbackActive(true);
            } else if (captureMode === "system_only") {
              stopStreams();
              setError(
                "System audio track was not captured. Grant System Audio / Screen Recording permission in OS System Settings (and restart Aura on macOS), then try again.",
              );
              setErrorSettingsPane("system-audio");
              setShowPermissionsPanel(true);
              void refreshPermissions();
              return;
            } else {
              setNotice(
                "System audio track was not shared — continuing with Microphone only.",
              );
              setNoticeSettingsPane("system-audio");
            }
          } catch {
            if (captureMode === "system_only") {
              stopStreams();
              setError(
                "System audio capture was denied or unavailable. Request System Audio / Screen Recording permission in OS System Settings (and restart Aura on macOS), then try again.",
              );
              setErrorSettingsPane("system-audio");
              setShowPermissionsPanel(true);
              void refreshPermissions();
              return;
            }
            setNotice(
              "System audio capture skipped — recording Microphone only (OS System Audio / Screen Recording permission needed for loopback).",
            );
            setNoticeSettingsPane("system-audio");
          }
        }
      }

      if (!micStream && !sysStream) {
        stopStreams();
        setError("No audio source is active. Select a valid capture mode.");
        return;
      }

      const effectiveCaptureMode: MeetingCaptureMode =
        micStream && sysStream
          ? "mic_and_system"
          : sysStream
            ? "system_only"
            : "mic_only";

      const res = await client.backend.fetch("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: titleDraft.trim() || undefined,
          captureMode: effectiveCaptureMode,
          discardRawAudio,
          translationTargetLanguage: translationTargetRef.current || null,
        }),
      });
      const body = (await res.json()) as { session: MeetingSession };
      const created = body.session;
      setSessions((prev) => [created, ...prev]);
      setSelectedId(created.id);
      setTitleDraft("");
      setRecordingSessionId(created.id);
      setIsPaused(false);
      pausedRef.current = false;
      elapsedRef.current = 0;
      setElapsedSec(0);

      const rotateMic = micStream
        ? startRecorderCycle(micStream, "mic", created.id, micRecorderRef)
        : null;
      const rotateSys = sysStream
        ? startRecorderCycle(sysStream, "system", created.id, sysRecorderRef)
        : null;

      clockTimerRef.current = window.setInterval(() => {
        if (!pausedRef.current) {
          elapsedRef.current += 1;
          setElapsedSec(elapsedRef.current);
        }
      }, 1000);

      chunkTimerRef.current = window.setInterval(() => {
        if (!pausedRef.current) {
          rotateMic?.();
          rotateSys?.();
        }
      }, 8000);
    } catch (cause) {
      stopStreams();
      const failedMic = wantsMic && isMediaPermissionError(cause);
      setError(
        wantsMic
          ? formatMediaPermissionError(cause)
          : cause instanceof Error
            ? cause.message
            : "Could not start system audio recording.",
      );
      setErrorSettingsPane(
        failedMic
          ? "microphone"
          : captureMode === "system_only"
            ? "system-audio"
            : null,
      );
      if (failedMic || captureMode === "system_only") {
        setShowPermissionsPanel(true);
        void refreshPermissions();
      }
    }
  }, [
    captureMode,
    client,
    discardRawAudio,
    refreshPermissions,
    startRecorderCycle,
    stopStreams,
    titleDraft,
  ]);

  const togglePause = useCallback(async () => {
    if (!recordingSessionId) return;
    const nextPaused = !isPaused;
    pausedRef.current = nextPaused;
    setIsPaused(nextPaused);
    for (const rec of [micRecorderRef.current, sysRecorderRef.current]) {
      if (!rec) continue;
      if (nextPaused && rec.state === "recording") rec.pause();
      if (!nextPaused && rec.state === "paused") rec.resume();
    }
    await client.backend.fetch(
      `/api/sessions/${encodeURIComponent(recordingSessionId)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          status: nextPaused ? "paused" : "recording",
          durationSec: elapsedRef.current,
        }),
      },
    );
  }, [client, isPaused, recordingSessionId]);

  const stopMeeting = useCallback(async () => {
    const activeId = recordingSessionId;
    stopStreams();
    setRecordingSessionId(null);
    setIsPaused(false);
    pausedRef.current = false;
    if (!activeId) return;
    const res = await client.backend.fetch(
      `/api/sessions/${encodeURIComponent(activeId)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          status: "completed",
          durationSec: elapsedRef.current,
        }),
      },
    );
    const body = (await res.json().catch(() => ({}))) as {
      session?: MeetingSession;
    };
    const stoppedSession = body.session;
    if (stoppedSession) {
      setSessions((prev) =>
        prev.map((s) => (s.id === stoppedSession.id ? stoppedSession : s)),
      );
    }
  }, [client, recordingSessionId, stopStreams]);

  // Support `meeting.start` command from Aura command palette.
  useEffect(() => {
    return client.ui.onCommand((event) => {
      if (event.commandId === "meeting.start" && !recordingSessionId) {
        void startMeeting();
      }
    });
  }, [client, recordingSessionId, startMeeting]);

  const selected = useMemo(
    () => sessions.find((s) => s.id === selectedId) ?? null,
    [sessions, selectedId],
  );

  const filteredSegments = useMemo(() => {
    if (!selected) return [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return selected.segments;
    return selected.segments.filter(
      (s) =>
        s.text.toLowerCase().includes(q) ||
        (s.translatedText ?? "").toLowerCase().includes(q) ||
        s.speaker.toLowerCase().includes(q),
    );
  }, [selected, searchQuery]);

  const hasSessionTranslations = useMemo(
    () =>
      Boolean(
        selected &&
          (selected.translatedSummaryMarkdown ||
            selected.segments.some((s) => Boolean(s.translatedText))),
      ),
    [selected],
  );

  const missingRequiredPermission = useMemo(() => {
    const micState = permissionStates.microphone;
    const screenState = permissionStates["screen-recording"];
    if (captureMode !== "system_only" && micState?.status === "not-granted") {
      return true;
    }
    if (captureMode !== "mic_only" && screenState?.status === "not-granted") {
      return true;
    }
    return false;
  }, [captureMode, permissionStates]);

  const handleTranslateSession = async () => {
    if (!selected) return;
    setError(null);
    setErrorSettingsPane(null);
    setNotice(null);
    setNoticeSettingsPane(null);

    let chosenLanguage = translationTarget.trim();
    if (!chosenLanguage) {
      const dialogRes = await client.ui.showDialog({
        title: "AI Translate Transcript",
        description:
          "Translate this meeting's transcript (and summary if present) into your target language using AI.",
        confirmLabel: "Translate",
        cancelLabel: "Cancel",
        size: "sm",
        fields: [
          {
            name: "targetLanguage",
            label: "Target Language",
            type: "select",
            value: selected.translationTargetLanguage || "zh-Hant",
            options: TRANSLATION_LANGUAGES.filter((l) => l.value !== "").map(
              (l) => ({
                value: l.value,
                label: l.label,
              }),
            ),
            colSpan: 2,
          },
        ],
      });
      if (!dialogRes.confirmed) return;
      chosenLanguage =
        typeof dialogRes.values.targetLanguage === "string"
          ? dialogRes.values.targetLanguage.trim()
          : "";
      if (!chosenLanguage) return;
      handleTranslationTargetChange(chosenLanguage);
    }

    setBusyAction("translate");
    try {
      const res = await client.backend.fetch(
        `/api/sessions/${encodeURIComponent(selected.id)}/translate`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            targetLanguage: chosenLanguage,
            translationModel: summaryModel ?? null,
          }),
        },
      );
      const body = (await res.json().catch(() => ({}))) as {
        session?: MeetingSession;
        translatedCount?: number;
        message?: string;
      };
      if (!res.ok) throw new Error(body.message ?? "AI translation failed.");
      const translatedSession = body.session;
      if (translatedSession) {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === translatedSession.id ? translatedSession : s,
          ),
        );
      }
      if (translationView === "original") {
        setTranslationView("bilingual");
      }
      const msg = `Translated ${body.translatedCount ?? 0} segment(s) into ${labelForLanguage(chosenLanguage)}.`;
      setNotice(msg);
      void client.ui
        .showToast({
          title: "AI Translation Complete",
          description: msg,
          variant: "success",
        })
        .catch(() => {});
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSummarize = async () => {
    if (!selected) return;
    setBusyAction("summarize");
    setError(null);
    try {
      const res = await client.backend.fetch(
        `/api/sessions/${encodeURIComponent(selected.id)}/summarize`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            summaryModel ? { summaryModel } : { summaryModel: null },
          ),
        },
      );
      const body = (await res.json()) as {
        session?: MeetingSession;
        message?: string;
      };
      if (!res.ok) throw new Error(body.message ?? "Summarization failed.");
      const summarizedSession = body.session;
      if (summarizedSession) {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === summarizedSession.id ? summarizedSession : s,
          ),
        );
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const handleExport = async () => {
    if (!selected) return;
    setBusyAction("export");
    setError(null);
    try {
      const res = await client.backend.fetch(
        `/api/sessions/${encodeURIComponent(selected.id)}/export`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        },
      );
      const body = (await res.json()) as {
        path?: string;
        session?: MeetingSession;
        message?: string;
      };
      if (!res.ok) throw new Error(body.message ?? "Export failed.");
      const exportedSession = body.session;
      if (exportedSession) {
        setSessions((prev) =>
          prev.map((s) => (s.id === exportedSession.id ? exportedSession : s)),
        );
      }
      if (body.path) {
        setNotice(`Saved transcript to ${body.path}`);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncAghub = async () => {
    if (!selected) return;
    setError(null);
    setNotice(null);

    let mounts = aghubMounts;
    if (mounts.length === 0) {
      try {
        const statusRes = await client.backend.fetch("/api/aghub/status");
        if (statusRes.ok) {
          const statusBody = (await statusRes.json().catch(() => ({}))) as {
            mounts?: AghubMountOption[];
          };
          if (Array.isArray(statusBody.mounts)) {
            mounts = statusBody.mounts;
            setAghubMounts(mounts);
          }
        }
      } catch {
        // Fall through to error message below.
      }
    }

    if (mounts.length === 0) {
      setError(
        "No AgHub Context is mounted in this Space. Mount or initialize an AgHub Context in the Context panel first.",
      );
      return;
    }

    const primaryMount = mounts.find((m) => m.isPrimary) ?? mounts[0];
    if (!primaryMount) return;

    const dialogRes = await client.ui.showDialog({
      title: "Sync Meeting to AgHub",
      description:
        "Extract Executive Summary, Key Decisions, Action Items, and Open Questions into this Space's mounted AgHub Context.",
      confirmLabel: "Sync to AgHub",
      cancelLabel: "Cancel",
      size: "md",
      fields: [
        {
          name: "contextId",
          label: "Target AgHub Context",
          type: "select",
          value: primaryMount.contextId,
          options: mounts.map((m) => ({
            value: m.contextId,
            label: `${m.title} (${m.mode === "rw" ? "Read/Write" : "Read-Only"})${m.isPrimary ? " · Primary" : ""}`,
          })),
          colSpan: 2,
        },
        {
          name: "mode",
          label: "Write Mode",
          type: "select",
          value: primaryMount.mode === "rw" ? "changeset" : "proposal",
          options: [
            {
              value: "changeset",
              label:
                "Direct Changeset (commit immediately to writable context)",
            },
            {
              value: "proposal",
              label:
                "Submit as Proposals (review in Context panel before applying)",
            },
          ],
          helpText:
            "Read-only mounts always submit as Proposals regardless of selection.",
          colSpan: 2,
        },
      ],
    });

    if (!dialogRes.confirmed) return;
    const chosenContextId =
      typeof dialogRes.values.contextId === "string" &&
      dialogRes.values.contextId
        ? dialogRes.values.contextId
        : primaryMount.contextId;
    const chosenMode =
      dialogRes.values.mode === "proposal" ? "proposal" : "changeset";

    setBusyAction("aghub");
    try {
      const res = await client.backend.fetch(
        `/api/sessions/${encodeURIComponent(selected.id)}/sync-aghub`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contextId: chosenContextId,
            mode: chosenMode,
            summaryModel: summaryModel ?? null,
          }),
        },
      );
      const body = (await res.json().catch(() => ({}))) as {
        sync?: MeetingAghubSyncRecord;
        session?: MeetingSession;
        message?: string;
      };
      if (!res.ok) {
        throw new Error(body.message ?? "AgHub sync failed.");
      }
      const syncedSession = body.session;
      if (syncedSession) {
        setSessions((prev) =>
          prev.map((s) => (s.id === syncedSession.id ? syncedSession : s)),
        );
      }
      if (body.sync) {
        const summaryLine =
          body.sync.mode === "proposal"
            ? `Submitted ${body.sync.proposalIds?.length ?? body.sync.resourceUris.length} proposal(s) to AgHub (${body.sync.contextTitle})`
            : `Synced to AgHub (${body.sync.contextTitle}): ${body.sync.counts.summary} summary, ${body.sync.counts.decisions} decision(s), ${body.sync.counts.openQuestions} open question(s)`;
        setNotice(summaryLine);
        void client.ui
          .showToast({
            title: "Synced to AgHub",
            description: summaryLine,
            variant: "success",
          })
          .catch(() => {});
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopy = async () => {
    if (!selected) return;
    const lines = selected.segments.flatMap((s) => {
      const header = `[${formatClock(s.startSec)}] ${s.speaker}:`;
      if (translationView === "translated" && s.translatedText) {
        return [`${header} ${s.translatedText}`];
      }
      if (translationView === "bilingual" && s.translatedText) {
        return [`${header} ${s.text}`, `  → ${s.translatedText}`];
      }
      return [`${header} ${s.text}`];
    });
    const full = [
      `# ${selected.title}`,
      selected.summaryMarkdown ? `\n${selected.summaryMarkdown}\n` : "",
      selected.translatedSummaryMarkdown && translationView !== "original"
        ? `\n${selected.translatedSummaryMarkdown}\n`
        : "",
      "## Transcript",
      ...lines,
    ].join("\n");
    await navigator.clipboard.writeText(full).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const handleDelete = async (id: string) => {
    await client.backend.fetch(`/api/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    setSessions((prev) => {
      const next = prev.filter((s) => s.id !== id);
      if (selectedId === id) setSelectedId(next[0]?.id ?? null);
      return next;
    });
  };

  return (
    <main
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100vh",
        background: "var(--aura-surface-base, #ffffff)",
        color: "var(--aura-text-primary, #111827)",
        fontFamily: "var(--aura-font-ui, system-ui, sans-serif)",
        fontSize: "13px",
      }}
    >
      {/* Top recorder toolbar */}
      <header
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "10px",
          padding: "12px 16px",
          borderBottom: "1px solid var(--aura-border-default, #e5e7eb)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <Mic size={16} />
          <strong style={{ fontSize: "14px" }}>Meeting Transcribe</strong>
          <span
            style={{
              fontSize: "11px",
              padding: "2px 8px",
              borderRadius: "999px",
              background: "var(--aura-surface-chip, #f3f4f6)",
              color: "var(--aura-text-muted, #6b7280)",
            }}
          >
            macOS-first
          </span>
        </div>

        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "8px",
          }}
        >
          <button
            type="button"
            title="Select transcription model"
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              void handleSelectTranscribeModel({
                top: rect.top,
                left: rect.left,
                width: rect.width,
                height: rect.height,
              });
            }}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "5px",
              height: "30px",
              maxWidth: "210px",
              padding: "0 9px",
              borderRadius: "8px",
              border: "1px solid var(--aura-border-control, #d1d5db)",
              background: "var(--aura-surface-base, #fff)",
              color: "inherit",
              fontSize: "12px",
              cursor: "pointer",
            }}
          >
            <AudioLines size={12} style={{ flexShrink: 0, opacity: 0.75 }} />
            <span
              style={{
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              STT: {transcribeModelLabel ?? "Default"}
            </span>
            <ChevronDown size={12} style={{ flexShrink: 0, opacity: 0.65 }} />
          </button>

          <button
            type="button"
            title="Select AI summary & translation model"
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              void handleSelectSummaryModel({
                top: rect.top,
                left: rect.left,
                width: rect.width,
                height: rect.height,
              });
            }}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "5px",
              height: "30px",
              maxWidth: "210px",
              padding: "0 9px",
              borderRadius: "8px",
              border: "1px solid var(--aura-border-control, #d1d5db)",
              background: "var(--aura-surface-base, #fff)",
              color: "inherit",
              fontSize: "12px",
              cursor: "pointer",
            }}
          >
            <Sparkles size={12} style={{ flexShrink: 0, opacity: 0.75 }} />
            <span
              style={{
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              AI: {summaryModelLabel ?? "Default"}
            </span>
            <ChevronDown size={12} style={{ flexShrink: 0, opacity: 0.65 }} />
          </button>

          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "4px",
              height: "30px",
              padding: "0 8px",
              borderRadius: "8px",
              border: "1px solid var(--aura-border-control, #d1d5db)",
              background: "var(--aura-surface-base, #fff)",
            }}
          >
            <Languages size={12} style={{ flexShrink: 0, opacity: 0.75 }} />
            <select
              value={translationTarget}
              onChange={(e) => handleTranslationTargetChange(e.target.value)}
              aria-label="AI translation target language"
              style={{
                border: "none",
                background: "transparent",
                color: "inherit",
                fontSize: "12px",
                outline: "none",
                cursor: "pointer",
              }}
            >
              {TRANSLATION_LANGUAGES.map((lang) => (
                <option key={lang.value || "off"} value={lang.value}>
                  {lang.value ? `Translate: ${lang.label}` : lang.label}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            title="Check or request OS audio & screen permissions in System Settings"
            onClick={() => {
              setShowPermissionsPanel((prev) => !prev);
              void refreshPermissions();
            }}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "5px",
              height: "30px",
              padding: "0 9px",
              borderRadius: "8px",
              border: missingRequiredPermission
                ? "1px solid var(--aura-warn-border, #f59e0b)"
                : "1px solid var(--aura-border-control, #d1d5db)",
              background: showPermissionsPanel
                ? "var(--aura-surface-active, #f3f4f6)"
                : missingRequiredPermission
                  ? "var(--aura-warn-surface, rgba(245, 158, 11, 0.1))"
                  : "var(--aura-surface-base, #fff)",
              color: missingRequiredPermission
                ? "var(--aura-warn-text, #b45309)"
                : "inherit",
              fontSize: "12px",
              cursor: "pointer",
            }}
          >
            {missingRequiredPermission ? (
              <ShieldAlert size={12} />
            ) : (
              <ShieldCheck size={12} />
            )}
            <span>Permissions</span>
          </button>

          {!recordingSessionId ? (
            <>
              <input
                type="text"
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                placeholder="Meeting title (optional)…"
                style={{
                  height: "30px",
                  padding: "0 10px",
                  borderRadius: "8px",
                  border: "1px solid var(--aura-border-control, #d1d5db)",
                  background: "var(--aura-surface-base, #fff)",
                  color: "inherit",
                  fontSize: "12.5px",
                }}
              />
              <select
                value={captureMode}
                onChange={(e) =>
                  handleCaptureModeChange(e.target.value as MeetingCaptureMode)
                }
                aria-label="Audio source"
                style={{
                  height: "30px",
                  padding: "0 8px",
                  borderRadius: "8px",
                  border: "1px solid var(--aura-border-control, #d1d5db)",
                  background: "var(--aura-surface-base, #fff)",
                  color: "inherit",
                  fontSize: "12px",
                }}
              >
                <option value="mic_and_system">
                  Mic + System Audio (macOS)
                </option>
                <option value="system_only">System Audio only</option>
                <option value="mic_only">Microphone only</option>
              </select>
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  fontSize: "11.5px",
                  color: "var(--aura-text-muted, #6b7280)",
                  cursor: "pointer",
                }}
              >
                <input
                  type="checkbox"
                  checked={discardRawAudio}
                  onChange={(e) => setDiscardRawAudio(e.target.checked)}
                />
                Discard raw audio
              </label>
              <button
                type="button"
                onClick={() => void startMeeting()}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  height: "30px",
                  padding: "0 12px",
                  borderRadius: "999px",
                  border: "none",
                  background: "#dc2626",
                  color: "#ffffff",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {captureMode === "system_only" ? (
                  <Headphones size={13} />
                ) : (
                  <Mic size={13} />
                )}
                Start recording
              </button>
            </>
          ) : (
            <>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  padding: "4px 10px",
                  borderRadius: "999px",
                  background: "rgba(220, 38, 38, 0.1)",
                  color: "#dc2626",
                  fontWeight: 600,
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                <span>{isPaused ? "PAUSED" : "REC"}</span>
                <span>{formatClock(elapsedSec)}</span>
                {micActive ? <Mic size={12} /> : null}
                {systemLoopbackActive ? <Headphones size={12} /> : null}
              </span>
              <button
                type="button"
                onClick={() => void togglePause()}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  height: "30px",
                  padding: "0 10px",
                  borderRadius: "8px",
                  border: "1px solid var(--aura-border-control, #d1d5db)",
                  background: "transparent",
                  color: "inherit",
                  cursor: "pointer",
                }}
              >
                {isPaused ? <Play size={13} /> : <Pause size={13} />}
                {isPaused ? "Resume" : "Pause"}
              </button>
              <button
                type="button"
                onClick={() => void stopMeeting()}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  height: "30px",
                  padding: "0 12px",
                  borderRadius: "999px",
                  border: "none",
                  background: "var(--aura-control-dark, #111827)",
                  color: "var(--aura-text-on-dark, #ffffff)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                <Square size={11} fill="currentColor" />
                Stop
              </button>
            </>
          )}
        </div>
      </header>

      {showPermissionsPanel ? (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "8px",
            padding: "10px 16px",
            borderBottom: "1px solid var(--aura-border-default, #e5e7eb)",
            background: "var(--aura-surface-chip, #f9fafb)",
            fontSize: "12px",
          }}
        >
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <ShieldCheck size={14} />
              <strong>OS Audio &amp; Recording Permissions</strong>
              <span style={{ color: "var(--aura-text-muted, #6b7280)" }}>
                Request access or open OS System Settings for packaged apps.
              </span>
            </div>
            <button
              type="button"
              onClick={() => void refreshPermissions()}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                height: "24px",
                padding: "0 8px",
                borderRadius: "6px",
                border: "1px solid var(--aura-border-control, #d1d5db)",
                background: "var(--aura-surface-base, #ffffff)",
                color: "inherit",
                fontSize: "11.5px",
                cursor: "pointer",
              }}
            >
              <RefreshCw size={11} />
              Refresh
            </button>
          </div>

          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "8px",
            }}
          >
            {TRACKED_PERMISSIONS.map((perm) => {
              const info = permissionStates[perm];
              const status = info?.status ?? "unknown";
              const isGranted = status === "granted";
              const statusLabel =
                status === "granted"
                  ? "Granted"
                  : status === "not-granted"
                    ? "Not granted"
                    : "OS Managed";
              return (
                <div
                  key={perm}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "10px",
                    flex: "1 1 240px",
                    padding: "8px 10px",
                    borderRadius: "8px",
                    border: "1px solid var(--aura-border-default, #e5e7eb)",
                    background: "var(--aura-surface-base, #ffffff)",
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }}>
                      {labelForPermission(perm)}
                    </div>
                    <div
                      style={{
                        fontSize: "11px",
                        color: isGranted
                          ? "var(--aura-accent-positive-fg, #15803d)"
                          : status === "not-granted"
                            ? "var(--aura-warn-text, #b45309)"
                            : "var(--aura-text-muted, #6b7280)",
                      }}
                    >
                      {statusLabel}
                      {info?.requiresRestart && !isGranted
                        ? " · Restart after enabling"
                        : ""}
                    </div>
                  </div>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "5px",
                      flexShrink: 0,
                    }}
                  >
                    {!isGranted ? (
                      <button
                        type="button"
                        disabled={requestingPermission !== null}
                        onClick={() => void handleRequestPermission(perm)}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "4px",
                          height: "24px",
                          padding: "0 8px",
                          borderRadius: "6px",
                          border:
                            "1px solid var(--aura-border-control, #d1d5db)",
                          background: "var(--aura-surface-active, #f3f4f6)",
                          color: "inherit",
                          fontSize: "11.5px",
                          fontWeight: 500,
                          cursor: "pointer",
                        }}
                      >
                        {requestingPermission === perm
                          ? "Requesting…"
                          : "Request"}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => void handleOpenPermissionSettings(perm)}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "4px",
                        height: "24px",
                        padding: "0 8px",
                        borderRadius: "6px",
                        border: "1px solid var(--aura-border-control, #d1d5db)",
                        background: "transparent",
                        color: "inherit",
                        fontSize: "11.5px",
                        cursor: "pointer",
                      }}
                    >
                      <ExternalLink size={11} />
                      Settings
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
            padding: "8px 16px",
            background: "rgba(220,38,38,0.08)",
            color: "#b91c1c",
            fontSize: "12px",
          }}
        >
          <span style={{ flex: "1 1 280px", lineHeight: 1.45 }}>{error}</span>
          {errorSettingsPane ? (
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <button
                type="button"
                disabled={requestingPermission !== null}
                onClick={() => void handleRequestPermission(errorSettingsPane)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  flexShrink: 0,
                  height: "26px",
                  padding: "0 10px",
                  borderRadius: "7px",
                  border: "1px solid rgba(185, 28, 28, 0.35)",
                  background: "#b91c1c",
                  color: "#ffffff",
                  fontSize: "12px",
                  fontWeight: 500,
                  cursor: "pointer",
                }}
              >
                <ShieldAlert size={12} />
                {requestingPermission === errorSettingsPane
                  ? "Requesting…"
                  : "Request Permission"}
              </button>
              <button
                type="button"
                onClick={() =>
                  void handleOpenPermissionSettings(errorSettingsPane)
                }
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  flexShrink: 0,
                  height: "26px",
                  padding: "0 10px",
                  borderRadius: "7px",
                  border: "1px solid rgba(185, 28, 28, 0.35)",
                  background: "var(--aura-surface-base, #ffffff)",
                  color: "#b91c1c",
                  fontSize: "12px",
                  fontWeight: 500,
                  cursor: "pointer",
                }}
              >
                <ExternalLink size={12} />
                Open System Settings
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
      {notice ? (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
            padding: "8px 16px",
            background: "var(--aura-surface-chip, #f3f4f6)",
            color: "var(--aura-text-secondary, #374151)",
            fontSize: "12px",
          }}
        >
          <span style={{ flex: "1 1 280px", lineHeight: 1.45 }}>{notice}</span>
          {noticeSettingsPane ? (
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <button
                type="button"
                disabled={requestingPermission !== null}
                onClick={() => void handleRequestPermission(noticeSettingsPane)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  flexShrink: 0,
                  height: "26px",
                  padding: "0 10px",
                  borderRadius: "7px",
                  border: "1px solid var(--aura-border-control, #d1d5db)",
                  background: "var(--aura-surface-active, #e5e7eb)",
                  color: "inherit",
                  fontSize: "12px",
                  fontWeight: 500,
                  cursor: "pointer",
                }}
              >
                <ShieldCheck size={12} />
                Request Permission
              </button>
              <button
                type="button"
                onClick={() =>
                  void handleOpenPermissionSettings(noticeSettingsPane)
                }
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  flexShrink: 0,
                  height: "26px",
                  padding: "0 10px",
                  borderRadius: "7px",
                  border: "1px solid var(--aura-border-control, #d1d5db)",
                  background: "var(--aura-surface-base, #ffffff)",
                  color: "inherit",
                  fontSize: "12px",
                  fontWeight: 500,
                  cursor: "pointer",
                }}
              >
                <ExternalLink size={12} />
                Open System Settings
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
        {/* Left sessions list */}
        <aside
          style={{
            width: "220px",
            borderRight: "1px solid var(--aura-border-default, #e5e7eb)",
            overflowY: "auto",
            padding: "8px",
          }}
        >
          <div
            style={{
              fontSize: "11px",
              fontWeight: 600,
              textTransform: "uppercase",
              color: "var(--aura-text-muted, #6b7280)",
              padding: "4px 6px 8px",
            }}
          >
            Meetings ({sessions.length})
          </div>
          {sessions.length === 0 ? (
            <p
              style={{
                fontSize: "12px",
                color: "var(--aura-text-muted, #6b7280)",
                padding: "8px 6px",
              }}
            >
              Start a recording to capture live meeting transcripts.
            </p>
          ) : (
            sessions.map((s) => (
              <div
                key={s.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "6px",
                  padding: "4px 6px",
                  borderRadius: "8px",
                  background:
                    s.id === selectedId
                      ? "var(--aura-surface-active, #f3f4f6)"
                      : "transparent",
                }}
              >
                <button
                  type="button"
                  onClick={() => setSelectedId(s.id)}
                  style={{
                    minWidth: 0,
                    flex: 1,
                    border: "none",
                    background: "transparent",
                    color: "inherit",
                    textAlign: "left",
                    padding: "4px 2px",
                    cursor: "pointer",
                  }}
                >
                  <div
                    style={{
                      fontWeight: 500,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {s.title}
                  </div>
                  <div
                    style={{
                      fontSize: "11px",
                      color: "var(--aura-text-muted, #6b7280)",
                    }}
                  >
                    {formatClock(s.durationSec)} · {s.segments.length} lines
                  </div>
                </button>
                <button
                  type="button"
                  aria-label={`Delete ${s.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleDelete(s.id);
                  }}
                  style={{
                    border: "none",
                    background: "transparent",
                    color: "var(--aura-text-muted, #6b7280)",
                    cursor: "pointer",
                    padding: "4px",
                  }}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))
          )}
        </aside>

        {/* Main transcript + summary pane */}
        <section
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            minWidth: 0,
          }}
        >
          {selected ? (
            <>
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                  padding: "10px 16px",
                  borderBottom: "1px solid var(--aura-border-default, #e5e7eb)",
                }}
              >
                <div
                  style={{ display: "flex", alignItems: "center", gap: "8px" }}
                >
                  <strong>{selected.title}</strong>
                  <span
                    style={{
                      fontSize: "11px",
                      color: "var(--aura-text-muted, #6b7280)",
                    }}
                  >
                    {selected.segments.length} segments ·{" "}
                    {formatClock(selected.durationSec)}
                    {selected.captureMode === "system_only"
                      ? " · System Audio"
                      : selected.captureMode === "mic_only"
                        ? " · Mic"
                        : " · Mic + System"}
                  </span>
                  {selected.translationTargetLanguage ? (
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "4px",
                        fontSize: "11px",
                        padding: "2px 8px",
                        borderRadius: "999px",
                        background:
                          "var(--aura-accent-select-bg, rgba(37, 99, 235, 0.1))",
                        color: "var(--aura-accent-select-fg, #2563eb)",
                      }}
                    >
                      <Languages size={11} />
                      {labelForLanguage(selected.translationTargetLanguage)}
                    </span>
                  ) : null}
                  {selected.aghubSync ? (
                    <span
                      title={`Last synced ${selected.aghubSync.syncedAt} (${selected.aghubSync.mode})`}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "4px",
                        fontSize: "11px",
                        padding: "2px 8px",
                        borderRadius: "999px",
                        background: "var(--aura-surface-chip, #f3f4f6)",
                        color: "var(--aura-text-secondary, #374151)",
                      }}
                    >
                      <Database size={11} />
                      AgHub:{" "}
                      {selected.aghubSync.mode === "proposal"
                        ? "Proposed"
                        : "Synced"}{" "}
                      ({selected.aghubSync.contextTitle})
                    </span>
                  ) : null}
                </div>

                <div
                  style={{ display: "flex", alignItems: "center", gap: "6px" }}
                >
                  <div style={{ position: "relative" }}>
                    <Search
                      size={12}
                      style={{
                        position: "absolute",
                        left: "8px",
                        top: "50%",
                        transform: "translateY(-50%)",
                        opacity: 0.6,
                      }}
                    />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search transcript…"
                      style={{
                        height: "28px",
                        paddingLeft: "26px",
                        paddingRight: "8px",
                        borderRadius: "7px",
                        border: "1px solid var(--aura-border-control, #d1d5db)",
                        background: "transparent",
                        color: "inherit",
                        fontSize: "12px",
                      }}
                    />
                  </div>
                  {hasSessionTranslations ? (
                    <fieldset
                      aria-label="Transcript translation display mode"
                      style={{
                        display: "inline-flex",
                        margin: 0,
                        padding: 0,
                        borderRadius: "7px",
                        border: "1px solid var(--aura-border-control, #d1d5db)",
                        overflow: "hidden",
                        height: "28px",
                      }}
                    >
                      {(
                        [
                          ["bilingual", "Bilingual"],
                          ["translated", "Translated"],
                          ["original", "Original"],
                        ] as const
                      ).map(([mode, label]) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => setTranslationView(mode)}
                          style={{
                            border: "none",
                            padding: "0 8px",
                            fontSize: "11.5px",
                            cursor: "pointer",
                            background:
                              translationView === mode
                                ? "var(--aura-surface-active, #e5e7eb)"
                                : "transparent",
                            color: "inherit",
                            fontWeight: translationView === mode ? 600 : 400,
                          }}
                        >
                          {label}
                        </button>
                      ))}
                    </fieldset>
                  ) : null}
                  <button
                    type="button"
                    disabled={
                      busyAction !== null ||
                      (selected.segments.length === 0 &&
                        !selected.summaryMarkdown)
                    }
                    onClick={() => void handleTranslateSession()}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                      height: "28px",
                      padding: "0 10px",
                      borderRadius: "7px",
                      border: "1px solid var(--aura-border-control, #d1d5db)",
                      background: "transparent",
                      color: "inherit",
                      cursor: "pointer",
                      fontSize: "12px",
                    }}
                  >
                    <Languages size={12} />
                    {busyAction === "translate"
                      ? "Translating…"
                      : "AI Translate"}
                  </button>
                  <button
                    type="button"
                    disabled={
                      busyAction !== null || selected.segments.length === 0
                    }
                    onClick={() => void handleSummarize()}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                      height: "28px",
                      padding: "0 10px",
                      borderRadius: "7px",
                      border: "1px solid var(--aura-border-control, #d1d5db)",
                      background: "transparent",
                      color: "inherit",
                      cursor: "pointer",
                      fontSize: "12px",
                    }}
                  >
                    <Sparkles size={12} />
                    {busyAction === "summarize" ? "Summarizing…" : "AI Summary"}
                  </button>
                  <button
                    type="button"
                    disabled={
                      busyAction !== null ||
                      (selected.segments.length === 0 &&
                        !selected.summaryMarkdown)
                    }
                    onClick={() => void handleSyncAghub()}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                      height: "28px",
                      padding: "0 10px",
                      borderRadius: "7px",
                      border: "1px solid var(--aura-border-control, #d1d5db)",
                      background: "transparent",
                      color: "inherit",
                      cursor: "pointer",
                      fontSize: "12px",
                    }}
                  >
                    <Database size={12} />
                    {busyAction === "aghub" ? "Syncing…" : "Sync to AgHub"}
                  </button>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleExport()}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                      height: "28px",
                      padding: "0 10px",
                      borderRadius: "7px",
                      border: "1px solid var(--aura-border-control, #d1d5db)",
                      background: "transparent",
                      color: "inherit",
                      cursor: "pointer",
                      fontSize: "12px",
                    }}
                  >
                    <FileDown size={12} />
                    {busyAction === "export" ? "Saving…" : "Save to Space"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleCopy()}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                      height: "28px",
                      padding: "0 10px",
                      borderRadius: "7px",
                      border: "1px solid var(--aura-border-control, #d1d5db)",
                      background: "transparent",
                      color: "inherit",
                      cursor: "pointer",
                      fontSize: "12px",
                    }}
                  >
                    {copied ? <Check size={12} /> : <Copy size={12} />}
                    {copied ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>

              <div style={{ flex: 1, overflowY: "auto", padding: "14px 16px" }}>
                {selected.summaryMarkdown ||
                selected.translatedSummaryMarkdown ? (
                  <div
                    style={{
                      marginBottom: "14px",
                      padding: "12px 14px",
                      borderRadius: "10px",
                      background: "var(--aura-surface-chip, #f9fafb)",
                      border: "1px solid var(--aura-border-default, #e5e7eb)",
                      whiteSpace: "pre-wrap",
                      lineHeight: 1.55,
                    }}
                  >
                    {translationView !== "translated" &&
                    selected.summaryMarkdown
                      ? selected.summaryMarkdown
                      : null}
                    {translationView === "translated" &&
                    !selected.translatedSummaryMarkdown &&
                    selected.summaryMarkdown
                      ? selected.summaryMarkdown
                      : null}
                    {selected.translatedSummaryMarkdown &&
                    translationView !== "original" ? (
                      <div
                        style={{
                          marginTop:
                            translationView === "bilingual" &&
                            selected.summaryMarkdown
                              ? "10px"
                              : 0,
                          paddingTop:
                            translationView === "bilingual" &&
                            selected.summaryMarkdown
                              ? "10px"
                              : 0,
                          borderTop:
                            translationView === "bilingual" &&
                            selected.summaryMarkdown
                              ? "1px solid var(--aura-border-default, #e5e7eb)"
                              : "none",
                          color: "var(--aura-accent-select-fg, #1d4ed8)",
                        }}
                      >
                        {selected.translatedSummaryMarkdown}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {filteredSegments.length === 0 ? (
                  <p style={{ color: "var(--aura-text-muted, #6b7280)" }}>
                    {recordingSessionId === selected.id
                      ? "Listening… transcribed segments will appear here every few seconds."
                      : "No transcript segments match."}
                  </p>
                ) : (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: "8px",
                    }}
                  >
                    {filteredSegments.map((seg) => (
                      <div
                        key={seg.id}
                        style={{
                          display: "flex",
                          gap: "10px",
                          padding: "8px 10px",
                          borderRadius: "8px",
                          border:
                            "1px solid var(--aura-border-default, #f3f4f6)",
                        }}
                      >
                        <span
                          style={{
                            fontFamily: "monospace",
                            fontSize: "11.5px",
                            color: "var(--aura-text-muted, #6b7280)",
                            flexShrink: 0,
                          }}
                        >
                          {formatClock(seg.startSec)}
                        </span>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div>
                            <span
                              style={{
                                fontWeight: 600,
                                fontSize: "12px",
                                marginRight: "6px",
                                color:
                                  seg.source === "system"
                                    ? "#2563eb"
                                    : "var(--aura-text-strong, #111827)",
                              }}
                            >
                              {seg.speaker} (
                              {seg.source === "system" ? "System" : "Mic"})
                            </span>
                            <span style={{ lineHeight: 1.5 }}>
                              {translationView === "translated" &&
                              seg.translatedText
                                ? seg.translatedText
                                : seg.text}
                            </span>
                          </div>
                          {translationView === "bilingual" &&
                          seg.translatedText ? (
                            <div
                              style={{
                                marginTop: "4px",
                                paddingLeft: "8px",
                                borderLeft:
                                  "2px solid var(--aura-accent-select-fg, #2563eb)",
                                color: "var(--aura-accent-select-fg, #1d4ed8)",
                                lineHeight: 1.5,
                              }}
                            >
                              {seg.translatedText}
                            </div>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          ) : (
            <div
              style={{
                flex: 1,
                display: "grid",
                placeItems: "center",
                color: "var(--aura-text-muted, #6b7280)",
                padding: "24px",
                textAlign: "center",
              }}
            >
              <div>
                <p style={{ fontWeight: 600, marginBottom: "4px" }}>
                  Ready to transcribe your meeting
                </p>
                <p style={{ fontSize: "12px" }}>
                  Capture Microphone, System Audio only, or both, enable live or
                  batch AI translation, generate AI action items, and save
                  Markdown notes directly into your Space.
                </p>
              </div>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}

const rootEl =
  typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
