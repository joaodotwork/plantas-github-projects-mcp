import { vi } from "vitest";
import type { CreateDeviceAuthFn, DeviceVerification } from "./device-flow.js";

/**
 * Fake of createOAuthDeviceAuth: each created auth announces a device code
 * and then waits until the test settles it (authorize / expire).
 */
export function fakeDeviceAuth() {
  const flows: Array<{
    code: string;
    authorize: (token: string) => void;
    fail: (error: Error) => void;
  }> = [];
  let failStart: Error | null = null;
  let hangStart = false;

  const createAuth: CreateDeviceAuthFn = (options) => async () => {
    if (hangStart) return new Promise(() => {});
    if (failStart) throw failStart;
    const n = flows.length + 1;
    const verification: DeviceVerification = {
      device_code: `device-${n}`,
      user_code: `CODE-000${n}`,
      verification_uri: "https://github.com/login/device",
      expires_in: 900,
      interval: 5,
    };
    await options.onVerification(verification);
    return new Promise<{ token: string }>((resolve, reject) => {
      flows.push({
        code: verification.user_code,
        authorize: (token) => resolve({ token }),
        fail: reject,
      });
    });
  };

  return {
    createAuth: vi.fn(createAuth),
    flows,
    failNextStart(error: Error) {
      failStart = error;
    },
    clearStartFailure() {
      failStart = null;
    },
    hangStart() {
      hangStart = true;
    },
  };
}


/** A graphql-endpoint Response as GitHub would send it. */
export function viewerResponse(login: string, scopes: string | null): Response {
  return new Response(JSON.stringify({ data: { viewer: { login } } }), {
    status: 200,
    headers: {
      "content-type": "application/json",
      ...(scopes === null ? {} : { "x-oauth-scopes": scopes }),
    },
  });
}

export function unauthorizedResponse(): Response {
  return new Response(JSON.stringify({ message: "Bad credentials" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });
}

/** The bearer token a fake fetch was called with. */
export function tokenOf(init: RequestInit | undefined): string {
  const header = (init?.headers as Record<string, string>).authorization;
  return header.replace(/^bearer /, "");
}
