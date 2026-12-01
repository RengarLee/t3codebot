import { RemoteEnvironmentAuthorization } from "@t3tools/client-runtime/authorization";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import { HttpMethod } from "effect/http";
import { AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { readPreparedConnection } from "../../state/session";

const trimBase = (url: string) => url.replace(/\/+$/, "");

function connectionForBase(baseUrl: string) {
  const base = trimBase(baseUrl);
  let match: PreparedConnection | null = null;
  for (const environmentId of appAtomRegistry
    .get(environmentPresentations.presentationsAtom)
    .keys()) {
    const prepared = readPreparedConnection(environmentId);
    if (prepared === null || trimBase(prepared.httpBaseUrl) !== base) continue;
    if (match !== null) throw new Error("Multiple environments use this Bot endpoint.");
    match = prepared;
  }
  if (match === null) throw new Error("The Bot environment is disconnected.");
  return match;
}

export async function fetchBotHttp(
  baseUrl: string | null,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url = input instanceof Request ? input.url : input.toString();
  if (!url.startsWith(`${trimBase(baseUrl ?? window.location.origin)}/`)) {
    throw new Error("The Bot request targets another environment.");
  }
  const prepared = baseUrl === null ? null : connectionForBase(baseUrl);
  const authorization = prepared?.httpAuthorization;
  if (!prepared || !authorization) return fetch(input, { ...init, credentials: "include" });

  const headers = new Headers(init?.headers);
  const send = () => fetch(input, { ...init, headers, credentials: "omit", redirect: "error" });
  if (authorization._tag === "Bearer") {
    headers.set("Authorization", `Bearer ${authorization.token}`);
    return send();
  }

  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  if (!HttpMethod.isHttpMethod(method)) throw new Error("Unsupported Bot request method.");
  const sign = Effect.fn("botHttp.sign")(function* (rejectedAccessToken?: string) {
    const remote = yield* RemoteEnvironmentAuthorization;
    const token = authorization.directConnection
      ? yield* remote.authorizeDirectDpopHttp(authorization.directConnection, rejectedAccessToken)
      : (yield* remote.authorizeDpopHttp({
          expectedEnvironmentId: prepared.environmentId,
          ...(rejectedAccessToken === undefined ? {} : { rejectedAccessToken }),
        })).httpAuthorization;
    const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
    const proof = yield* signer.createProof({
      method,
      url,
      accessToken: token.accessToken,
    });
    headers.set("Authorization", `DPoP ${token.accessToken}`);
    headers.set("DPoP", proof);
    return token.accessToken;
  });
  const context = await Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime),
  );
  const authorize = (rejected?: string) =>
    Effect.runPromise(Effect.provide(sign(rejected), context), {
      signal: init?.signal ?? undefined,
    });
  const token = await authorize();
  const response = await send();
  if (response.status !== 401) return response;
  await authorize(token);
  return send();
}
