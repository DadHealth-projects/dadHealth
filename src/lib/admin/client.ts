"use client";

export const ADMIN_AUTH_REJECTED_EVENT = "dadhealth:admin-auth-rejected";

let sessionGeneration = 0;

export function advanceAdminSessionGeneration(): void {
  sessionGeneration += 1;
}

export async function adminFetch(
  path: string,
  options: RequestInit = {},
): Promise<Response> {
  const generation = sessionGeneration;
  const headers = new Headers(options.headers);

  if (
    !(options.body instanceof FormData) &&
    !headers.has("Content-Type")
  ) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(path, {
    ...options,
    headers,
    credentials: "include",
  });

  if (response.status === 403) {
    const body = await response.clone().json().catch(() => null);

    if (
      body?.error === "Forbidden" &&
      generation === sessionGeneration
    ) {
      window.dispatchEvent(
        new Event(ADMIN_AUTH_REJECTED_EVENT),
      );
    }
  }

  return response;
}
