/* ===== IMPORTS ===== */
import { assertEquals } from "@std/assert";
import { afterAll, beforeAll, describe, it } from "@std/testing/bdd";
import roadmap from "../../roadmap/index.ts";
import type { DiscordMessage, RoadmapRow } from "../../roadmap/types.ts";

/* ===== CONSTANTS ===== */

// `withSupabase` builds the admin client of every context eagerly, so a secret key has to be set. this function then writes
// through that client, so it is the one every write below actually fails against. the platform injects both key sets at runtime
const PUBLISHABLE_KEY = "sb_publishable_test_key";
const SECRET_KEY = "sb_secret_test_key";

// each delivery is answered without a database, so the url of the client points at a port which refuses connections. a delivery
// which reaches a query therefore fails, which is exactly what the 500 case needs
const UNREACHABLE_URL = "http://127.0.0.1:1";

const ROADMAP_ENV = {
  LINEAR_WEBHOOK_SECRET: "lin_wh_test_secret",
  LINEAR_PUBLIC_LABEL_ID: "1a91c7a8-4a37-4d61-9c1e-2f5a6b7c8d90",
};

// the delivery each test starts from. only the fields the function reads are declared
const DELIVERY = {
  action: "update",
  type: "Issue",
  webhookTimestamp: Date.now(),
  data: {
    id: "c0ffee00-1111-4222-8333-444455556666",
    identifier: "SMB-23",
    title: "Linear Webhook Ingestion",
    createdAt: "2026-08-14T23:18:25.601Z",
    updatedAt: "2026-08-16T21:57:25.366Z",
    completedAt: null,
    archivedAt: null,
    state: { name: "In Progress", type: "started" },
    project: { name: "Streamline User Requests" },
    labels: [{ id: ROADMAP_ENV.LINEAR_PUBLIC_LABEL_ID }],
  },
};

// what the reconcile reads on top of that, and the issue of the delivery as the graphql api answers with it
const RECONCILE_ENV = {
  LINEAR_READ_API_KEY: "lin_api_test_key",
  DISCORD_ROADMAP_WEBHOOK_URL: "https://discord.com/api/webhooks/1234/test",
};
const { labels: _labels, archivedAt: _archivedAt, ...NODE } = DELIVERY.data;

// the row which already mirrors that issue
const ROW: RoadmapRow = {
  linear_id: NODE.id,
  identifier: NODE.identifier,
  title: NODE.title,
  state_name: NODE.state.name,
  state_type: NODE.state.type,
  project_name: NODE.project.name,
  created_at: "2026-08-14T23:18:25.601+00:00",
  updated_at: "2026-08-16T21:57:25.366+00:00",
  completed_at: null,
};

/* ===== TYPES ===== */

// the services a reconcile talks to, as a test wants them to behave. each page of linear is a body, or a status to fail with
type World = {
  rows?: RoadmapRow[];
  pages?: (unknown | number)[];
  failingWrite?: string;
  failDiscord?: boolean;
};

// what a reconcile did to that world
type Outcome = {
  response: Response;
  calls: { name: string; args: Record<string, unknown> }[];
  cursors: unknown[];
  messages: DiscordMessage[];
};

/* ===== FUNCTIONS ===== */

// FUNCTION 1: sign - function that signs a body the way linear signs a delivery
// PRECONDITIONS (1 parameter):
// 1.) body: the body to sign
// POSTCONDITIONS (1 possible outcome):
// the hex encoded HMAC-SHA256 over the body is returned, which is what the `Linear-Signature` header carries
const sign = async (body: string): Promise<string> => {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(ROADMAP_ENV.LINEAR_WEBHOOK_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(body));

  return Array.from(new Uint8Array(signature))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
};

// FUNCTION 2: deliver - function that sends a signed delivery to the webhook route
// PRECONDITIONS (2 parameters):
// 1.) body: the delivery, which is signed as it is sent, unless a signature is given
// 2.) init: the path, method, and signature of the request, each of which defaults to the one a real delivery carries
// POSTCONDITIONS (1 possible outcome):
// the response of the function is returned
const deliver = async (
  body: unknown,
  init: {
    path?: string;
    method?: string;
    signature?: string | null;
  } = {},
): Promise<Response> => {
  const { path = "/roadmap/webhook", method = "POST" } = init;
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const signature = init.signature === undefined
    ? await sign(raw)
    : init.signature;

  const headers = new Headers();
  if (signature !== null) {
    headers.set("Linear-Signature", signature);
  }

  return await roadmap.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      body: method === "GET" ? null : raw,
    }),
  );
};

// FUNCTION 3: pageOf - function that generates a page of public issues, the way linear answers with one
// PRECONDITIONS (2 parameters):
// 1.) nodes: the issues on the page
// 2.) endCursor: the cursor of the next page, or null when this is the last one
// POSTCONDITIONS (1 possible outcome):
// the body of the response is returned
const pageOf = (nodes: unknown[], endCursor: string | null = null) => ({
  data: {
    issueLabel: { id: ROADMAP_ENV.LINEAR_PUBLIC_LABEL_ID },
    issues: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } },
  },
});

// FUNCTION 4: runReconcile - function that sends a request to the reconcile route, with every service it talks to stubbed
// PRECONDITIONS (2 parameters):
// 1.) world: how each service behaves
// 2.) apikey: the key the request carries, or null to omit it
// POSTCONDITIONS (1 possible outcome):
// the response is returned, beside every write, every cursor linear was asked for, and every message posted to discord
const runReconcile = async (
  world: World,
  apikey: string | null = SECRET_KEY,
): Promise<Outcome> => {
  const { rows = [], pages = [pageOf([])] } = world;
  const outcome: Omit<Outcome, "response"> = {
    calls: [],
    cursors: [],
    messages: [],
  };

  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.hostname === "api.linear.app") {
      const { variables } = await request.json();
      const page = pages[outcome.cursors.length];
      outcome.cursors.push(variables.after);
      return typeof page === "number"
        ? new Response("rejected", { status: page })
        : Response.json(page);
    }

    if (url.hostname === "discord.com") {
      outcome.messages.push(await request.json());
      return new Response(null, { status: world.failDiscord ? 500 : 204 });
    }

    if (url.pathname === "/rest/v1/roadmap_issue") {
      const after = url.searchParams.get("linear_id")?.replace("gt.", "") ?? "";
      const page = rows
        .filter((row) => row.linear_id > after)
        .sort((a, b) => a.linear_id < b.linear_id ? -1 : 1)
        .slice(0, 2);
      return Response.json(page);
    }

    const name = url.pathname.replace("/rest/v1/rpc/", "");
    outcome.calls.push({ name, args: await request.json() });
    return world.failingWrite === name
      ? Response.json({ message: "refused" }, { status: 400 })
      : new Response(null, { status: 204 });
  };

  try {
    const response = await roadmap.fetch(
      new Request("http://localhost/roadmap/reconcile", {
        method: "POST",
        headers: apikey === null ? {} : { apikey },
      }),
    );
    return { response, ...outcome };
  } finally {
    globalThis.fetch = original;
  }
};

/* ===== TESTS ===== */

describe("roadmap", () => {
  beforeAll(() => {
    Deno.env.set("SUPABASE_URL", UNREACHABLE_URL);
    Deno.env.set("SUPABASE_PUBLISHABLE_KEY", PUBLISHABLE_KEY);
    Deno.env.set("SUPABASE_SECRET_KEY", SECRET_KEY);
    for (const [name, value] of Object.entries(ROADMAP_ENV)) {
      Deno.env.set(name, value);
    }
  });

  afterAll(() => {
    Deno.env.delete("SUPABASE_URL");
    Deno.env.delete("SUPABASE_PUBLISHABLE_KEY");
    Deno.env.delete("SUPABASE_SECRET_KEY");
    for (const name of Object.keys(ROADMAP_ENV)) {
      Deno.env.delete(name);
    }
  });

  it("rejects an unknown route", async () => {
    const response = await deliver(DELIVERY, { path: "/roadmap/issues" });

    assertEquals(response.status, 404);
    assertEquals((await response.json()).code, "NOT_FOUND");
  });

  it("rejects the route requested with the wrong method", async () => {
    const response = await deliver(DELIVERY, { method: "GET" });

    assertEquals(response.status, 405);
    assertEquals(response.headers.get("Allow"), "POST");
  });

  it("rejects a delivery which carries no signature", async () => {
    const response = await deliver(DELIVERY, { signature: null });

    assertEquals(response.status, 401);
    assertEquals((await response.json()).code, "INVALID_SIGNATURE");
  });

  it("rejects a delivery whose signature is malformed", async () => {
    const response = await deliver(DELIVERY, { signature: "not-a-signature" });

    assertEquals(response.status, 401);
    assertEquals((await response.json()).code, "INVALID_SIGNATURE");
  });

  it("rejects a delivery whose body was changed after it was signed", async () => {
    const signature = await sign(JSON.stringify(DELIVERY));
    const response = await deliver(
      { ...DELIVERY, data: { ...DELIVERY.data, title: "Something Else" } },
      { signature },
    );

    assertEquals(response.status, 401);
    assertEquals((await response.json()).code, "INVALID_SIGNATURE");
  });

  it("rejects a signed body which is not json", async () => {
    const response = await deliver("not json");

    assertEquals(response.status, 400);
    assertEquals((await response.json()).code, "INVALID_BODY");
  });

  it("rejects a signed body which is not a delivery", async () => {
    const response = await deliver({ hello: "world" });

    assertEquals(response.status, 400);
    assertEquals((await response.json()).code, "INVALID_PAYLOAD");
  });

  it("rejects a delivery older than the replay window", async () => {
    const response = await deliver({
      ...DELIVERY,
      webhookTimestamp: Date.now() - 13 * 60 * 60 * 1000,
    });

    assertEquals(response.status, 401);
    assertEquals((await response.json()).code, "EXPIRED_DELIVERY");
  });

  // NOTE: the database is unreachable here, so a 200 also proves that nothing was written
  it("ignores a delivery of a resource type it does not sync", async () => {
    const response = await deliver({
      ...DELIVERY,
      type: "Comment",
      data: { id: "9e1e3f52-0e6b-4a2c-9f47-8b5d1c0a2e34" },
    });

    assertEquals(response.status, 200);
    assertEquals(await response.json(), { ingested: false });
  });

  it("rejects an issue which is missing a field the roadmap requires", async () => {
    const { title: _title, ...incomplete } = DELIVERY.data;
    const response = await deliver({ ...DELIVERY, data: incomplete });

    assertEquals(response.status, 400);
    assertEquals((await response.json()).code, "INCOMPLETE_ISSUE");
  });

  // NOTE: a 500 is the answer on purpose, since it is what puts the delivery back on the retry schedule of linear
  it("reports a failed write, rather than swallowing it", async () => {
    const response = await deliver(DELIVERY);

    assertEquals(response.status, 500);
    assertEquals(await response.json(), {
      message: "Unable to ingest the delivery.",
      code: "INTERNAL_ERROR",
    });
  });

  it("reports a failed removal, rather than swallowing it", async () => {
    const response = await deliver({ ...DELIVERY, action: "remove" });

    assertEquals(response.status, 500);
    assertEquals((await response.json()).code, "INTERNAL_ERROR");
  });

  // NOTE: the configuration is read before the signature is verified, so an incomplete one answers even a valid delivery with a
  // 500. an ingest with no secret would have to accept unverified writes, so refusing is the only safe answer
  it("refuses a delivery when either secret is unset", async () => {
    for (const name of Object.keys(ROADMAP_ENV)) {
      Deno.env.delete(name);
      const response = await deliver(DELIVERY);
      Deno.env.set(name, ROADMAP_ENV[name as keyof typeof ROADMAP_ENV]);

      assertEquals(response.status, 500);
      assertEquals((await response.json()).code, "INTERNAL_ERROR");
    }
  });
});

describe("roadmap reconcile", () => {
  const env = {
    SUPABASE_URL: UNREACHABLE_URL,
    SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: SECRET_KEY,
    ...ROADMAP_ENV,
    ...RECONCILE_ENV,
  };

  beforeAll(() => {
    for (const [name, value] of Object.entries(env)) {
      Deno.env.set(name, value);
    }
  });

  afterAll(() => {
    for (const name of Object.keys(env)) {
      Deno.env.delete(name);
    }
  });

  it("turns away a caller without the secret key, and announces nothing", async () => {
    for (const apikey of [null, PUBLISHABLE_KEY, "sb_secret_wrong_key"]) {
      const { response, calls, cursors, messages } = await runReconcile(
        { rows: [ROW] },
        apikey,
      );

      assertEquals(response.status, 401);
      assertEquals([calls, cursors, messages], [[], [], []]);
    }
  });

  it("writes every public issue onto an empty roadmap", async () => {
    const { response, calls, messages } = await runReconcile({
      pages: [pageOf([NODE])],
    });

    assertEquals(response.status, 200);
    assertEquals(await response.json(), { added: 1, updated: 0, removed: 0 });
    assertEquals(calls.map(({ name }) => name), ["sync_roadmap_issue"]);
    assertEquals(calls[0].args.p_linear_id, NODE.id);
    assertEquals(messages[0].embeds[0].title, "Roadmap repaired");
  });

  it("changes nothing, and announces nothing, when the roadmap agrees", async () => {
    const { response, calls, messages } = await runReconcile({
      rows: [ROW],
      pages: [pageOf([NODE])],
    });

    assertEquals(await response.json(), { added: 0, updated: 0, removed: 0 });
    assertEquals([calls, messages], [[], []]);
  });

  it("removes a row as it was read, so a newer one survives", async () => {
    const { response, calls } = await runReconcile({ rows: [ROW] });

    assertEquals(await response.json(), { added: 0, updated: 0, removed: 1 });
    assertEquals(calls, [{
      name: "remove_roadmap_issue",
      args: { p_linear_id: ROW.linear_id, p_updated_at: ROW.updated_at },
    }]);
  });

  // NOTE: the stub answers with two rows at a time, so three rows take more than one page of the table as well
  it("reads every page of both the roadmap and linear", async () => {
    const ids = ["a", "b", "c"].map((digit) => digit + NODE.id.slice(1));
    const { response, calls, cursors } = await runReconcile({
      rows: ids.map((id) => ({ ...ROW, linear_id: id })),
      pages: [
        pageOf([{ ...NODE, id: ids[0] }, { ...NODE, id: ids[1] }], "next"),
        pageOf([{ ...NODE, id: ids[2] }]),
      ],
    });

    assertEquals(await response.json(), { added: 0, updated: 0, removed: 0 });
    assertEquals(cursors, [null, "next"]);
    assertEquals(calls, []);
  });

  it("writes nothing when linear cannot be read in full", async () => {
    const { title: _title, ...incomplete } = NODE;
    const failures: unknown[][] = [
      [500],
      [pageOf([NODE], "next"), 500],
      [{ errors: [{ message: "Entity not found: IssueLabel" }] }],
      [{ data: { ...pageOf([]).data, issueLabel: null } }],
      [{ data: null }],
      [pageOf([incomplete])],
    ];

    for (const pages of failures) {
      const { response, calls, messages } = await runReconcile({
        rows: [ROW],
        pages,
      });

      assertEquals(response.status, 502);
      assertEquals((await response.json()).code, "LINEAR_UNAVAILABLE");
      assertEquals(calls, []);
      assertEquals(messages[0].embeds[0].title, "Roadmap reconcile failed");
    }
  });

  it("reports a failed write, without letting it stop the others", async () => {
    const { response, calls, messages } = await runReconcile({
      rows: [{ ...ROW, linear_id: "a" + ROW.linear_id.slice(1) }],
      pages: [pageOf([NODE, { ...NODE, id: "b" + NODE.id.slice(1) }])],
      failingWrite: "sync_roadmap_issue",
    });

    assertEquals(calls.map(({ name }) => name), [
      "remove_roadmap_issue",
      "sync_roadmap_issue",
      "sync_roadmap_issue",
    ]);
    assertEquals(response.status, 500);
    assertEquals((await response.json()).code, "INTERNAL_ERROR");
    assertEquals(messages.length, 1);
  });

  it("does not let a failed notification change the outcome", async () => {
    const { response } = await runReconcile({ rows: [ROW], failDiscord: true });

    assertEquals(response.status, 200);
  });

  it("does not announce anything when no webhook is configured", async () => {
    Deno.env.delete("DISCORD_ROADMAP_WEBHOOK_URL");
    const { response, messages } = await runReconcile({ rows: [ROW] });
    Deno.env.set(
      "DISCORD_ROADMAP_WEBHOOK_URL",
      RECONCILE_ENV.DISCORD_ROADMAP_WEBHOOK_URL,
    );

    assertEquals(response.status, 200);
    assertEquals(messages, []);
  });

  // NOTE: the ingest never calls linear, so it has to keep working without the key. a 500 here would be a failed write, so the
  // delivery is of a type which is acknowledged without one
  it("fails without an api key, and leaves the webhook alone", async () => {
    Deno.env.delete("LINEAR_READ_API_KEY");
    const { response, cursors } = await runReconcile({ rows: [ROW] });
    const delivery = await deliver({ ...DELIVERY, type: "Comment" });
    Deno.env.set("LINEAR_READ_API_KEY", RECONCILE_ENV.LINEAR_READ_API_KEY);

    assertEquals(response.status, 500);
    assertEquals(cursors, []);
    assertEquals(delivery.status, 200);
  });
});
