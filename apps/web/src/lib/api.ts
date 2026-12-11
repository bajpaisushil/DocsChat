import type {
  AiSettingsDTO,
  ApiErrorBody,
  ApiErrorCode,
  BrowserAnswerRequest,
  BrowserAnswerResponse,
  BrowserPromptDTO,
  CloudProviderId,
  CompleteUploadResponse,
  ConversationDetailDTO,
  ConversationDTO,
  CreateConversationRequest,
  CreateUploadRequest,
  CreateUploadResponse,
  DeleteAccountRequest,
  DocumentDetailDTO,
  DocumentDTO,
  LocalLlmDTO,
  LoginRequest,
  MatchDocumentRequest,
  MatchDocumentResponse,
  ProviderKeyDTO,
  RagSettingsDTO,
  SaveProviderKeyRequest,
  SetActiveLocalModelRequest,
  SignupRequest,
  SystemStatusDTO,
  TestProviderKeyRequest,
  TestProviderKeyResponse,
  UpdateAiOrderRequest,
  UpdateConversationRequest,
  UpdateMeRequest,
  UpdateRagSettingsRequest,
  UserDTO,
} from "@docschat/shared";

/** Error codes the API can send, plus the ones the browser produces itself. */
export type ClientErrorCode = ApiErrorCode | "all_providers_failed" | "network" | "aborted" | "unknown";

/** Every failed call surfaces as an ApiError with a message that is safe and friendly to show. */
export class ApiError extends Error {
  override readonly name = "ApiError";

  constructor(
    readonly status: number,
    readonly code: ClientErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export function isApiError(err: unknown): err is ApiError {
  return err instanceof ApiError;
}

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof ApiError && err.code === "aborted")
  );
}

const FRIENDLY_MESSAGES: Partial<Record<ClientErrorCode, string>> = {
  network: "We couldn't reach DocsChat. Check your connection and try again.",
  unauthorized: "Your session has ended. Please sign in again.",
  forbidden: "You don't have permission to do that.",
  not_found: "We couldn't find that. It may have been deleted.",
  rate_limited: "You're going a little fast. Wait a moment and try again.",
  payload_too_large: "That file is too large to upload.",
  unsupported_file_type: "That file type isn't supported. Try PDF, Word, text, CSV or Excel.",
  unavailable: "DocsChat is temporarily unavailable. Please try again in a minute.",
  internal: "Something went wrong on our side. Please try again.",
  all_providers_failed: "No AI model could answer just now. Please try again in a moment.",
  unknown: "Something went wrong. Please try again.",
};

const STATUS_CODES: Record<number, ClientErrorCode> = {
  400: "bad_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "payload_too_large",
  415: "unsupported_file_type",
  429: "rate_limited",
  502: "unavailable",
  503: "unavailable",
  504: "unavailable",
};

export function isApiErrorBody(value: unknown): value is ApiErrorBody {
  if (typeof value !== "object" || value === null || !("error" in value)) return false;
  const error: unknown = value.error;
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    "message" in error &&
    typeof error.message === "string"
  );
}

/** A plain-language message for any thrown value. */
export function errorMessage(err: unknown, fallback = "Something went wrong. Please try again."): string {
  if (err instanceof ApiError) return err.message || FRIENDLY_MESSAGES[err.code] || fallback;
  return fallback;
}

/** Turn a non-2xx response into an ApiError (reads the `{ error }` body when there is one). */
export async function toApiError(res: Response): Promise<ApiError> {
  const fallbackCode: ClientErrorCode = STATUS_CODES[res.status] ?? (res.status >= 500 ? "internal" : "unknown");
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // not JSON (e.g. a proxy error page) — fall through to the status-based message
  }
  if (isApiErrorBody(body)) {
    const code = body.error.code;
    const message = body.error.message.trim() || FRIENDLY_MESSAGES[code] || FRIENDLY_MESSAGES.unknown || "";
    return new ApiError(res.status, code, message, body.error.details);
  }
  return new ApiError(res.status, fallbackCode, FRIENDLY_MESSAGES[fallbackCode] ?? "Something went wrong.");
}

export function networkError(err: unknown): ApiError {
  if (err instanceof DOMException && err.name === "AbortError") {
    return new ApiError(0, "aborted", "Cancelled.");
  }
  return new ApiError(0, "network", FRIENDLY_MESSAGES.network ?? "Network error.");
}

interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
}

/** Typed same-origin JSON request. Resolves with the parsed body (undefined for 204). */
export async function request<T>(path: string, { method = "GET", body, signal }: RequestOptions = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
      cache: "no-store",
    });
  } catch (err) {
    throw networkError(err);
  }
  if (!res.ok) throw await toApiError(res);
  if (res.status === 204 || res.headers.get("content-length") === "0") return undefined as T;
  const text = await res.text();
  if (!text) return undefined as T;
  try {
    const data: unknown = JSON.parse(text);
    return data as T;
  } catch {
    throw new ApiError(res.status, "unknown", "The server sent a response we couldn't read.");
  }
}

const enc = encodeURIComponent;

export const api = {
  auth: {
    me: (signal?: AbortSignal) => request<UserDTO>("/api/auth/me", { signal }),
    signup: (body: SignupRequest) => request<UserDTO>("/api/auth/signup", { method: "POST", body }),
    login: (body: LoginRequest) => request<UserDTO>("/api/auth/login", { method: "POST", body }),
    logout: () => request<void>("/api/auth/logout", { method: "POST" }),
    updateMe: (body: UpdateMeRequest) => request<UserDTO>("/api/auth/me", { method: "PATCH", body }),
    deleteAccount: (body: DeleteAccountRequest) => request<void>("/api/auth/me", { method: "DELETE", body }),
  },
  documents: {
    list: (signal?: AbortSignal) => request<DocumentDTO[]>("/api/documents", { signal }),
    get: (id: string, signal?: AbortSignal) => request<DocumentDetailDTO>(`/api/documents/${enc(id)}`, { signal }),
    match: (body: MatchDocumentRequest, signal?: AbortSignal) =>
      request<MatchDocumentResponse>("/api/documents/match", { method: "POST", body, signal }),
    remove: (id: string) => request<void>(`/api/documents/${enc(id)}`, { method: "DELETE" }),
    /** Splits the current version's file again with the user's current search settings, as a new version. */
    reprocess: (id: string) => request<DocumentDTO>(`/api/documents/${enc(id)}/reprocess`, { method: "POST" }),
    removeVersion: (id: string, versionId: string) =>
      request<void>(`/api/documents/${enc(id)}/versions/${enc(versionId)}`, { method: "DELETE" }),
    retryVersion: (id: string, versionId: string) =>
      request<DocumentDTO>(`/api/documents/${enc(id)}/versions/${enc(versionId)}/retry`, { method: "POST" }),
    fileUrl: (id: string, versionId: string, page?: number | null) =>
      `/api/documents/${enc(id)}/versions/${enc(versionId)}/file${page ? `#page=${page}` : ""}`,
  },
  uploads: {
    create: (body: CreateUploadRequest, signal?: AbortSignal) =>
      request<CreateUploadResponse>("/api/uploads", { method: "POST", body, signal }),
    complete: (uploadId: string, signal?: AbortSignal) =>
      request<CompleteUploadResponse>(`/api/uploads/${enc(uploadId)}/complete`, { method: "POST", signal }),
    abort: (uploadId: string) => request<void>(`/api/uploads/${enc(uploadId)}`, { method: "DELETE" }),
    partUrl: (uploadId: string, partNo: number) => `/api/uploads/${enc(uploadId)}/parts/${partNo}`,
  },
  conversations: {
    list: (signal?: AbortSignal) => request<ConversationDTO[]>("/api/conversations", { signal }),
    get: (id: string, signal?: AbortSignal) =>
      request<ConversationDetailDTO>(`/api/conversations/${enc(id)}`, { signal }),
    create: (body: CreateConversationRequest) =>
      request<ConversationDTO>("/api/conversations", { method: "POST", body }),
    update: (id: string, body: UpdateConversationRequest) =>
      request<ConversationDTO>(`/api/conversations/${enc(id)}`, { method: "PATCH", body }),
    remove: (id: string) => request<void>(`/api/conversations/${enc(id)}`, { method: "DELETE" }),
    messagesUrl: (id: string) => `/api/conversations/${enc(id)}/messages`,
    /** What the model in the user's browser needs to write a passages-only answer itself. */
    browserPrompt: (id: string, messageId: string, signal?: AbortSignal) =>
      request<BrowserPromptDTO>(`/api/conversations/${enc(id)}/messages/${enc(messageId)}/browser-prompt`, { signal }),
    /** Hands that answer to the server, which checks it before it replaces the passages. */
    browserAnswer: (id: string, messageId: string, body: BrowserAnswerRequest) =>
      request<BrowserAnswerResponse>(`/api/conversations/${enc(id)}/messages/${enc(messageId)}/browser-answer`, {
        method: "POST",
        body,
      }),
  },
  system: {
    status: (signal?: AbortSignal) => request<SystemStatusDTO>("/api/system/status", { signal }),
    setActiveModel: (body: SetActiveLocalModelRequest) =>
      request<LocalLlmDTO>("/api/system/local-model/active", { method: "POST", body }),
    pullUrl: "/api/system/local-model/pull",
  },
  settings: {
    ai: (signal?: AbortSignal) => request<AiSettingsDTO>("/api/settings/ai", { signal }),
    saveKey: (provider: CloudProviderId, body: SaveProviderKeyRequest) =>
      request<ProviderKeyDTO>(`/api/settings/ai/providers/${provider}`, { method: "PUT", body }),
    testKey: (provider: CloudProviderId, body: TestProviderKeyRequest) =>
      request<TestProviderKeyResponse>(`/api/settings/ai/providers/${provider}/test`, { method: "POST", body }),
    removeKey: (provider: CloudProviderId) =>
      request<void>(`/api/settings/ai/providers/${provider}`, { method: "DELETE" }),
    setOrder: (body: UpdateAiOrderRequest) =>
      request<AiSettingsDTO>("/api/settings/ai/order", { method: "PUT", body }),
    rag: (signal?: AbortSignal) => request<RagSettingsDTO>("/api/settings/rag", { signal }),
    saveRag: (body: UpdateRagSettingsRequest) =>
      request<RagSettingsDTO>("/api/settings/rag", { method: "PUT", body }),
    resetRag: () => request<void>("/api/settings/rag", { method: "DELETE" }),
  },
};
