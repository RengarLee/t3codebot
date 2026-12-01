import { expect, it, vi } from "vite-plus/test";
import { fetchBotMemory, configureBotHttpFetch } from "@t3tools/bot/web/apiClient";
import { fetchBotHttp } from "./botHttpAuthorization";

const endpoints = new Map([
  ["a", "https://a.test/"],
  ["b", "https://b.test/"],
]);

vi.mock("../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentPresentations: {
      presentationsAtom: Atom.make(
        new Map([
          ["a", {}],
          ["b", {}],
        ]),
      ),
    },
  };
});
vi.mock("../../state/session", () => ({
  readPreparedConnection: (id: string) => ({
    environmentId: id,
    httpBaseUrl: endpoints.get(id),
    httpAuthorization:
      id === "a"
        ? null
        : {
            _tag: "Dpop",
            directConnection: { connectionId: id, httpBaseUrl: endpoints.get(id) },
          },
  }),
}));
vi.mock("../../connection/runtime", async () => {
  const [{ Atom }, Effect, Layer, { RemoteEnvironmentAuthorization }, { ManagedRelay }] =
    await Promise.all([
      import("effect/reactivity"),
      import("effect/Effect"),
      import("effect/Layer"),
      import("@t3tools/client-runtime/authorization"),
      import("@t3tools/client-runtime/relay"),
    ]);
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.mergeAll(
        Layer.mock(RemoteEnvironmentAuthorization)({
          authorizeDirectDpopHttp: (connection, rejected) =>
            Effect.succeed({
              _tag: "Dpop",
              expiresAtEpochMs: 4102444800000,
              accessToken: rejected ? "renewed" : connection.connectionId,
            }),
        }),
        Layer.mock(ManagedRelay.ManagedRelayDpopSigner)({
          createProof: ({ method, url, accessToken }) =>
            Effect.succeed(`${method} ${url} ${accessToken}`),
        }),
      ),
    ),
  };
});

it("uses only the selected server's credentials and renews a rejected proof on that server", async () => {
  const requests: {
    url: string;
    credentials: RequestCredentials | undefined;
    auth: string | null;
    proof: string | null;
  }[] = [];
  using fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization");
    requests.push({
      url: String(input),
      credentials: init?.credentials,
      auth,
      proof: headers.get("dpop"),
    });
    return auth === "DPoP b"
      ? new Response(null, { status: 401 })
      : Response.json({ facts: [], notes: [], bans: [], domains: [] });
  });
  configureBotHttpFetch(fetchBotHttp);
  await fetchBotMemory({ httpBaseUrl: endpoints.get("a") });
  await fetchBotMemory({ httpBaseUrl: endpoints.get("b") });
  expect(requests).toEqual([
    { url: "https://a.test/api/bots/memory", credentials: "include", auth: null, proof: null },
    {
      url: "https://b.test/api/bots/memory",
      credentials: "omit",
      auth: "DPoP b",
      proof: "GET https://b.test/api/bots/memory b",
    },
    {
      url: "https://b.test/api/bots/memory",
      credentials: "omit",
      auth: "DPoP renewed",
      proof: "GET https://b.test/api/bots/memory renewed",
    },
  ]);
  await expect(fetchBotMemory({ httpBaseUrl: "https://unavailable.test" })).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(3);
});
