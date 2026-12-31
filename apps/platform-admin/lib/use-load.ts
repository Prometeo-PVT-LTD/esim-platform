"use client";

import { useCallback, useEffect, useState } from "react";
import { api, ApiError, MESSAGES } from "./api";

export type Loaded<T> =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly data: T }
  | { readonly status: "error"; readonly message: string };

async function fetchState<T>(path: string): Promise<Loaded<T> | null> {
  try {
    return { status: "ready", data: await api<T>(path) };
  } catch (error) {
    // An ended session has already gone to sign-in.
    if (error instanceof ApiError && error.status === 401) return null;
    return {
      status: "error",
      message: error instanceof Error ? error.message : MESSAGES.unexpected,
    };
  }
}

/** GETs `path` when the component appears; reload() fetches it again after a change. */
export function useLoad<T>(path: string) {
  const [state, setState] = useState<Loaded<T>>({ status: "loading" });

  useEffect(() => {
    let current = true;
    void fetchState<T>(path).then((next) => {
      if (current && next) setState(next);
    });
    return () => {
      current = false;
    };
  }, [path]);

  const reload = useCallback(async () => {
    const next = await fetchState<T>(path);
    if (next) setState(next);
  }, [path]);

  return { state, reload };
}
