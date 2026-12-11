"use client";

import type {
  AiSettingsDTO,
  CloudProviderId,
  ConversationDetailDTO,
  ConversationDTO,
  DocumentDetailDTO,
  DocumentDTO,
  LlmProviderId,
  RagSettingsDTO,
  SaveProviderKeyRequest,
  TestProviderKeyRequest,
  UpdateConversationRequest,
  UpdateMeRequest,
  UpdateRagSettingsRequest,
  UserDTO,
} from "@docschat/shared";
import { QueryClient, useMutation, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { api, isApiError } from "./api";
import { hasActiveTurn } from "./chat-store";
import { documentNeedsPolling, isInFlight } from "./format";

export const queryKeys = {
  me: ["me"] as const,
  documents: ["documents"] as const,
  document: (id: string) => ["document", id] as const,
  conversations: ["conversations"] as const,
  conversation: (id: string) => ["conversation", id] as const,
  systemStatus: ["system-status"] as const,
  aiSettings: ["ai-settings"] as const,
  ragSettings: ["rag-settings"] as const,
};

export function makeQueryClient(): QueryClient {
  const client: QueryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        retry: (failureCount, error) =>
          isApiError(error) && (error.code === "network" || error.status >= 500) && failureCount < 2,
      },
      mutations: { retry: false },
    },
  });
  // A 401 from any query means the session ended: re-check /me so the guard can redirect.
  client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "error") return;
    const err = event.action.error;
    if (isApiError(err) && err.status === 401 && event.query.queryKey[0] !== "me") {
      void client.invalidateQueries({ queryKey: queryKeys.me });
    }
  });
  return client;
}

/* ---------------------------------------------------------------------------------------------- */

export function useMe() {
  return useQuery({
    queryKey: queryKeys.me,
    queryFn: ({ signal }) => api.auth.me(signal),
    retry: (failureCount, error) => isApiError(error) && error.code === "network" && failureCount < 2,
    staleTime: 5 * 60_000,
  });
}

export function useDocuments(enabled = true) {
  return useQuery({
    queryKey: queryKeys.documents,
    queryFn: ({ signal }) => api.documents.list(signal),
    enabled,
    refetchInterval: (query) => (query.state.data?.some(documentNeedsPolling) ? 1500 : false),
  });
}

export function useDocument(id: string | null) {
  return useQuery({
    queryKey: queryKeys.document(id ?? ""),
    queryFn: ({ signal }) => api.documents.get(id ?? "", signal),
    enabled: !!id,
    refetchInterval: (query) => {
      const doc = query.state.data;
      return doc && (doc.versions.some(isInFlight) || documentNeedsPolling(doc)) ? 1500 : false;
    },
  });
}

export function useConversations(enabled = true) {
  return useQuery({
    queryKey: queryKeys.conversations,
    queryFn: ({ signal }) => api.conversations.list(signal),
    enabled,
  });
}

export function useConversation(id: string) {
  return useQuery({
    queryKey: queryKeys.conversation(id),
    queryFn: ({ signal }) => api.conversations.get(id, signal),
    // Another tab (or a reload mid-answer) may show a reply that is still being written.
    refetchInterval: (query) =>
      !hasActiveTurn(id) && query.state.data?.messages.some((m) => m.status === "streaming") ? 2000 : false,
  });
}

export function useSystemStatus(options: { poll?: boolean } = {}) {
  return useQuery({
    queryKey: queryKeys.systemStatus,
    queryFn: ({ signal }) => api.system.status(signal),
    staleTime: 30_000,
    refetchInterval: options.poll ? 15_000 : false,
  });
}

export function useAiSettings() {
  return useQuery({
    queryKey: queryKeys.aiSettings,
    queryFn: ({ signal }) => api.settings.ai(signal),
  });
}

export function useRagSettings() {
  return useQuery({
    queryKey: queryKeys.ragSettings,
    queryFn: ({ signal }) => api.settings.rag(signal),
  });
}

/* ---------------------------------------------------------------------------------------------- */

async function optimistic<T>(client: QueryClient, key: QueryKey, update: (old: T | undefined) => T | undefined) {
  await client.cancelQueries({ queryKey: key });
  const previous = client.getQueryData<T>(key);
  client.setQueryData<T>(key, (old) => update(old));
  return () => client.setQueryData<T>(key, previous);
}

export function useUpdateMe() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateMeRequest) => api.auth.updateMe(body),
    onMutate: (body) => optimistic<UserDTO>(client, queryKeys.me, (old) => (old ? { ...old, ...body } : old)),
    onError: (_err, _body, rollback) => rollback?.(),
    onSuccess: (user) => {
      client.setQueryData(queryKeys.me, user);
      void client.invalidateQueries({ queryKey: queryKeys.systemStatus });
    },
  });
}

export function useDeleteDocument() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.documents.remove(id),
    onMutate: (id) =>
      optimistic<DocumentDTO[]>(client, queryKeys.documents, (old) => old?.filter((d) => d.id !== id)),
    onError: (_err, _id, rollback) => rollback?.(),
    onSettled: (_data, _err, id) => {
      client.removeQueries({ queryKey: queryKeys.document(id) });
      void client.invalidateQueries({ queryKey: queryKeys.documents });
      // Answers that cited the document were redacted server-side.
      void client.invalidateQueries({ queryKey: ["conversation"] });
    },
  });
}

export function useDeleteVersion() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ documentId, versionId }: { documentId: string; versionId: string }) =>
      api.documents.removeVersion(documentId, versionId),
    onSettled: (_data, _err, { documentId }) => {
      void client.invalidateQueries({ queryKey: queryKeys.document(documentId) });
      void client.invalidateQueries({ queryKey: queryKeys.documents });
      void client.invalidateQueries({ queryKey: ["conversation"] });
    },
  });
}

export function useRetryVersion() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ documentId, versionId }: { documentId: string; versionId: string }) =>
      api.documents.retryVersion(documentId, versionId),
    onSuccess: (doc) => {
      client.setQueryData<DocumentDTO[]>(queryKeys.documents, (old) => old?.map((d) => (d.id === doc.id ? doc : d)));
      void client.invalidateQueries({ queryKey: queryKeys.documents });
      void client.invalidateQueries({ queryKey: queryKeys.document(doc.id) });
    },
  });
}

/** Splits a document's current version again with the user's current search settings. */
export function useReprocessDocument() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.documents.reprocess(id),
    onSuccess: (doc) => {
      // The new version is queued: show it straight away so progress polling starts.
      client.setQueryData<DocumentDTO[]>(queryKeys.documents, (old) => old?.map((d) => (d.id === doc.id ? doc : d)));
      client.setQueryData<DocumentDetailDTO>(queryKeys.document(doc.id), (old) => (old ? { ...old, ...doc } : old));
    },
    // Also after a failure: a conflict means the document changed somewhere else.
    onSettled: (_doc, _err, id) => {
      void client.invalidateQueries({ queryKey: queryKeys.documents });
      void client.invalidateQueries({ queryKey: queryKeys.document(id) });
    },
  });
}

export function useUpdateConversation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: UpdateConversationRequest }) => api.conversations.update(id, body),
    onMutate: async ({ id, body }) => {
      const rollbackList = await optimistic<ConversationDTO[]>(client, queryKeys.conversations, (old) =>
        old?.map((c) => (c.id === id ? { ...c, ...body } : c)),
      );
      const rollbackDetail = await optimistic<ConversationDetailDTO>(client, queryKeys.conversation(id), (old) =>
        old ? { ...old, conversation: { ...old.conversation, ...body } } : old,
      );
      return () => {
        rollbackList();
        rollbackDetail();
      };
    },
    onError: (_err, _vars, rollback) => rollback?.(),
    onSuccess: (conversation) => {
      client.setQueryData<ConversationDTO[]>(queryKeys.conversations, (old) =>
        old?.map((c) => (c.id === conversation.id ? conversation : c)),
      );
      client.setQueryData<ConversationDetailDTO>(queryKeys.conversation(conversation.id), (old) =>
        old ? { ...old, conversation } : old,
      );
    },
  });
}

export function useDeleteConversation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.conversations.remove(id),
    onMutate: (id) =>
      optimistic<ConversationDTO[]>(client, queryKeys.conversations, (old) => old?.filter((c) => c.id !== id)),
    onError: (_err, _id, rollback) => rollback?.(),
    onSuccess: (_data, id) => client.removeQueries({ queryKey: queryKeys.conversation(id) }),
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.conversations }),
  });
}

export function useSaveProviderKey() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ provider, body }: { provider: CloudProviderId; body: SaveProviderKeyRequest }) =>
      api.settings.saveKey(provider, body),
    onSuccess: (saved) => {
      client.setQueryData<AiSettingsDTO>(queryKeys.aiSettings, (old) =>
        old ? { ...old, providers: old.providers.map((p) => (p.provider === saved.provider ? saved : p)) } : old,
      );
      void client.invalidateQueries({ queryKey: queryKeys.aiSettings });
      void client.invalidateQueries({ queryKey: queryKeys.systemStatus });
    },
  });
}

export function useTestProviderKey() {
  return useMutation({
    mutationFn: ({ provider, body }: { provider: CloudProviderId; body: TestProviderKeyRequest }) =>
      api.settings.testKey(provider, body),
  });
}

export function useRemoveProviderKey() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (provider: CloudProviderId) => api.settings.removeKey(provider),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: queryKeys.aiSettings });
      void client.invalidateQueries({ queryKey: queryKeys.systemStatus });
    },
  });
}

export function useSetProviderOrder() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (order: LlmProviderId[]) => api.settings.setOrder({ order }),
    onMutate: (order) =>
      optimistic<AiSettingsDTO>(client, queryKeys.aiSettings, (old) => (old ? { ...old, order } : old)),
    onError: (_err, _order, rollback) => rollback?.(),
    onSuccess: (settings) => {
      client.setQueryData(queryKeys.aiSettings, settings);
      void client.invalidateQueries({ queryKey: queryKeys.systemStatus });
    },
  });
}

export function useSaveRagSettings() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateRagSettingsRequest) => api.settings.saveRag(body),
    // A refetch that started before the save must not land after it and bring the old values back.
    onMutate: () => client.cancelQueries({ queryKey: queryKeys.ragSettings }),
    onSuccess: (settings) => client.setQueryData(queryKeys.ragSettings, settings),
  });
}

export function useResetRagSettings() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api.settings.resetRag(),
    onSuccess: () => {
      // The defaults are already known, so show them at once; the refetch confirms them.
      client.setQueryData<RagSettingsDTO>(queryKeys.ragSettings, (old) =>
        old ? { ...old, values: { ...old.defaults }, customized: false } : old,
      );
      void client.invalidateQueries({ queryKey: queryKeys.ragSettings });
    },
  });
}

export function useSetActiveLocalModel() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (model: string) => api.system.setActiveModel({ model }),
    onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.systemStatus }),
  });
}
