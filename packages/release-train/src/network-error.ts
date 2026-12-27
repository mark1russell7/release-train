import { RateStop } from "./meter.ts";

/**
 * The error of a request that got no complete answer. The `fetch` of Node.js throws only "fetch failed" and puts the reason in `cause`.
 * So the text of this error names the method, the path and that reason.
 */

/** This function gives the fields of an error that name its reason. */
const fields = (error: unknown): { message: string; code: string | null; cause: unknown } => {
  if (typeof error !== "object" || error === null) return { message: String(error), code: null, cause: undefined };
  const { message, code, cause } = error as { message?: unknown; code?: unknown; cause?: unknown };
  return { message: typeof message === "string" ? message : "", code: typeof code === "string" && code !== "" ? code : null, cause };
};

/**
 * This function gives the message of a network error with its reason, for example `fetch failed (ECONNRESET)`. The reason is the
 * first code in the chain of causes, for example `ECONNRESET`. A chain with no code gives the message of its last cause.
 */
export function networkReason(error: unknown): string {
  const first = fields(error);
  let reason = first.code;
  let last = "";
  // An error can name itself as its cause, so the search has a limit.
  for (let cause = first.cause, depth = 0; reason === null && cause !== undefined && cause !== null && depth < 8; depth++) {
    const next = fields(cause);
    reason = next.code;
    if (next.message !== "") last = next.message;
    cause = next.cause;
  }
  const text = first.message === "" ? "no answer" : first.message;
  const why = reason ?? last;
  return why === "" || text.includes(why) ? text : `${text} (${why})`;
}

/** This function gives the path of a URL with its query, or the text when it is a path already. */
const pathOf = (url: string): string => {
  if (!URL.canParse(url)) return url;
  const { pathname, search } = new URL(url);
  return `${pathname}${search}`;
};

/** This error is a request that got no complete answer. Its text has the method, the path, the count of tries and the reason. */
export class NetworkError extends Error {
  readonly method: string;
  readonly path: string;
  constructor(method: string, url: string, cause: unknown, tries = 1) {
    const path = pathOf(url);
    super(`${method} ${path}${tries > 1 ? ` after ${tries} tries` : ""}: ${networkReason(cause)}`, { cause });
    this.name = "NetworkError";
    this.method = method;
    this.path = path;
  }
}

/**
 * This function starts a request, or the read of its body, and names it in a network error. A stop of the guard of the run
 * (`RateStop`) is not a network error, so it stays as it is.
 */
export async function namedRequest<T>(method: string, url: string, start: () => Promise<T>): Promise<T> {
  try {
    return await start();
  } catch (error) {
    if (error instanceof RateStop || error instanceof NetworkError) throw error;
    throw new NetworkError(method, url, error);
  }
}
