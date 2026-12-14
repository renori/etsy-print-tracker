import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./client";

/** Standard list/create/update/delete hooks for a flat REST resource at `path`. */
export function makeResourceHooks<T extends { id: string }>(key: string, path: string, alsoInvalidate: string[] = []) {
  const refresh = (qc: ReturnType<typeof useQueryClient>) => {
    qc.invalidateQueries({ queryKey: [key] });
    for (const k of alsoInvalidate) qc.invalidateQueries({ queryKey: [k] });
  };
  function useList(opts: { refetchInterval?: number } = {}) {
    return useQuery({ queryKey: [key], queryFn: () => api.get<T[]>(path), refetchInterval: opts.refetchInterval });
  }

  function useCreate() {
    const qc = useQueryClient();
    return useMutation({
      mutationFn: (data: Partial<T>) => api.post<T>(path, data),
      onSuccess: () => refresh(qc),
    });
  }

  function useUpdate() {
    const qc = useQueryClient();
    return useMutation({
      mutationFn: ({ id, data }: { id: string; data: Partial<T> }) => api.put<T>(`${path}/${id}`, data),
      onSuccess: () => refresh(qc),
    });
  }

  function useDelete() {
    const qc = useQueryClient();
    return useMutation({
      mutationFn: (id: string) => api.del(`${path}/${id}`),
      onSuccess: () => refresh(qc),
    });
  }

  return { useList, useCreate, useUpdate, useDelete };
}
