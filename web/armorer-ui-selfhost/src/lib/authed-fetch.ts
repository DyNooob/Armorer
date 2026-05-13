import { clearPersistedUiToken, isSyntheticUiToken, refreshUiTokenFromBootstrap } from "@/lib/ui-token";

const UI_TOKEN_HEADER = "X-ARMORER-UI-TOKEN";

type AuthorizedFetchOptions = {
  token: string;
  onTokenChange?: (token: string) => void;
};

async function isInvalidTokenResponse(response: Response): Promise<boolean> {
  if (response.status !== 401) return false;
  try {
    const data = await response.clone().json();
    return String(data?.detail || data?.message || "").trim() === "Invalid API token.";
  } catch {
    return false;
  }
}

function buildHeaders(headers: HeadersInit | undefined, token: string): Headers {
  const nextHeaders = new Headers(headers || {});
  if (token.trim() && !isSyntheticUiToken(token.trim())) {
    nextHeaders.set(UI_TOKEN_HEADER, token.trim());
  } else {
    nextHeaders.delete(UI_TOKEN_HEADER);
  }
  return nextHeaders;
}

export async function authorizedFetch(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  options: AuthorizedFetchOptions,
): Promise<Response> {
  const run = async (token: string) =>
    fetch(input, {
      ...init,
      headers: buildHeaders(init?.headers, token),
    });

  const currentToken = String(options.token || "").trim();
  let response = await run(currentToken);
  if (!(await isInvalidTokenResponse(response))) {
    return response;
  }

  clearPersistedUiToken();
  const refreshedToken = await refreshUiTokenFromBootstrap();
  options.onTokenChange?.(refreshedToken);
  if (!refreshedToken) {
    return response;
  }

  response = await run(refreshedToken);
  return response;
}
