import type { SupabaseClient } from "@supabase/supabase-js";

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface ApiOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH";
  body?: unknown;
  headers?: Record<string, string>;
  token?: string;
  signal?: AbortSignal;
}

export type ApiRequest = <T>(path: string, options?: ApiOptions) => Promise<T>;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function createApiRequest(
  getClient: () => SupabaseClient | null,
  getEpoch: () => number,
  getOwner: () => string | null = () => null,
): ApiRequest {
  return async <T>(path: string, options: ApiOptions = {}): Promise<T> => {
    const epoch = getEpoch();
    const checkSession = (): void => {
      if (getEpoch() !== epoch)
        throw new DOMException("Session changed.", "AbortError");
    };
    let token = options.token;
    if (!token) {
      const client = getClient();
      if (!client)
        throw new ApiError("Please sign in to access your workspace.", 401);
      const { data, error } = await client.auth.getSession();
      if (error || !data.session)
        throw new ApiError(
          "Please sign in again to access your workspace.",
          401,
        );
      const owner = getOwner();
      if (owner && data.session.user.id !== owner)
        throw new DOMException("Session changed.", "AbortError");
      token = data.session.access_token;
    }
    checkSession();
    let response: Response;
    try {
      response = await fetch(path, {
        method: options.method ?? "GET",
        cache: "no-store",
        signal: options.signal,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(options.body !== undefined
            ? { "Content-Type": "application/json" }
            : {}),
          ...options.headers,
        },
        ...(options.body !== undefined
          ? { body: JSON.stringify(options.body) }
          : {}),
      });
    } catch (error) {
      checkSession();
      if (error instanceof Error && error.name === "AbortError") throw error;
      throw new Error(
        "Could not reach Nonchalant. Check that the backend is running, then try again.",
      );
    }
    checkSession();
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new Error(
        "The backend returned an unexpected response. Please try again.",
      );
    }
    checkSession();
    if (!response.ok) {
      const detail = record(data)
        ? typeof data.message === "string"
          ? data.message
          : typeof data.error === "string"
            ? data.error
            : ""
        : "";
      throw new ApiError(
        detail.slice(0, 600) ||
          (response.status === 401
            ? "Your session has expired. Please sign in again."
            : response.status === 403
              ? "Your account does not have access to this operation."
              : `The request could not be completed (${response.status}).`),
        response.status,
      );
    }
    return data as T;
  };
}
