/* ===== IMPORTS ===== */
import "@supabase/functions-js/edge-runtime.d.ts";
import { createSupabaseContext, withSupabase } from "@supabase/server";
import { buildFailureMessage, buildRepairMessage } from "./discord.ts";
import {
  buildRoadmapIssue,
  isRemoval,
  isWithinReplayWindow,
  parseWebhookPayload,
  planReconcile,
  readIssueData,
  verifySignature,
} from "./linear.ts";
import {
  getRoadmapRows,
  removeRoadmapIssue,
  syncRoadmapIssue,
} from "./queries.ts";
import type {
  Client,
  Context,
  Database,
  DiscordMessage,
  PublicIssuesResponse,
  ReconcileConfig,
  ReconcileCounts,
  RoadmapConfig,
  RoadmapIssue,
} from "./types.ts";

/* ===== TYPES ===== */

// a function that generates the response of a single route. it is given the request itself, rather than a parsed body, since the
// signature of a delivery covers the bytes which arrived
type RouteHandler = (req: Request, ctx: Context) => Promise<Response>;

/* ===== FUNCTIONS ===== */

// FUNCTION 1: errorResponse - function that generates the response of a failed request
// PRECONDITIONS (4 parameters):
// 1.) status: the http status code of the response
// 2.) code: a machine readable string which describes the failure
// 3.) message: a human readable description of the failure
// 4.) headers: an optional set of additional response headers
// POSTCONDITIONS (1 possible outcome):
// a json response is returned, whose shape matches the error responses that `withSupabase` generates
const errorResponse = (
  status: number,
  code: string,
  message: string,
  headers?: HeadersInit,
): Response => {
  return Response.json({ message, code }, { status, headers });
};

// FUNCTION 2: readRoadmapConfig - function that reads the configuration of the ingest from the environment
// PRECONDITIONS: NONE
// POSTCONDITIONS (2 possible outcomes):
// if each variable is set, the configuration is returned
// otherwise, null is returned
const readRoadmapConfig = (): RoadmapConfig | null => {
  const webhookSecret = Deno.env.get("LINEAR_WEBHOOK_SECRET");
  const publicLabelId = Deno.env.get("LINEAR_PUBLIC_LABEL_ID");

  if (!webhookSecret || !publicLabelId) {
    return null;
  }

  return { webhookSecret, publicLabelId };
};

// FUNCTION 3: acknowledge - function that generates the response of a delivery which did not fail
// PRECONDITIONS (1 parameter):
// 1.) ingested: whether the delivery changed the roadmap
// POSTCONDITIONS (1 possible outcome):
// a 200 response is returned, which is what stops linear retrying the delivery
// NOTE: deliberately doing nothing is as much of a success as writing is, so both cases are a 200, and only the body differs
const acknowledge = (ingested: boolean): Response => {
  return Response.json({ ingested });
};

// FUNCTION 4: handleWebhook - function that generates the response of the webhook route
// PRECONDITIONS (2 parameters):
// 1.) req: the delivery, whose raw body is what the signature covers
// 2.) ctx: the context of the request, which carries the clients each query runs through
// POSTCONDITIONS (5 possible outcomes):
// if the ingest is not configured, a 500 response is returned
// if the delivery is unsigned, or signed with another secret, a 401 response is returned
// if the delivery is older than the replay window, a 401 response is returned
// if the body is not json, or carries no issue this function can read, a 400 response is returned
// otherwise, the issue is written onto the roadmap or taken off it, and a 200 response is returned
const handleWebhook: RouteHandler = async (req, ctx) => {
  // unlike the discord webhook of the requests function, neither value is optional: an ingest with no secret would have to accept
  // unverified writes, and one with no label id could not tell a public issue from a private one
  const config = readRoadmapConfig();
  if (!config) {
    console.error("the roadmap configuration is incomplete");
    return errorResponse(500, "INTERNAL_ERROR", INTERNAL_MESSAGE);
  }

  // NOTE: the body is read as text rather than through `req.json()`, which the other functions use: the signature covers the
  // bytes which arrived, and re-stringifying a parsed object will not reproduce them
  const raw = await req.text();
  const signed = await verifySignature(
    raw,
    req.headers.get("Linear-Signature"),
    config.webhookSecret,
  );
  if (!signed) {
    return errorResponse(
      401,
      "INVALID_SIGNATURE",
      "Request must carry a `Linear-Signature` header which matches its body.",
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return errorResponse(
      400,
      "INVALID_BODY",
      "Request body must be valid json.",
    );
  }

  const payload = parseWebhookPayload(body);
  if (!payload) {
    return errorResponse(
      400,
      "INVALID_PAYLOAD",
      "Request body must be a linear webhook delivery.",
    );
  }

  // a signed body stays valid forever, so without this a captured "this issue is public" delivery could be replayed to resurrect
  // the row of an issue which has since been made private. the `updated_at` guard of the sync procedure does not cover that case,
  // since it only fires when the row still exists
  if (!isWithinReplayWindow(payload.webhookTimestamp, Date.now())) {
    return errorResponse(
      401,
      "EXPIRED_DELIVERY",
      "Request is older than the replay window.",
    );
  }

  // the webhook is subscribed to issues alone, so anything else is a subscription we did not ask for rather than a failure. this
  // is checked before the resource is held to the shape of an issue, since a delivery of another type owes us nothing
  if (payload.type !== ISSUE_RESOURCE_TYPE) {
    return acknowledge(false);
  }

  const { id, updatedAt } = payload.data;
  if (!id) {
    return errorResponse(400, "INCOMPLETE_ISSUE", INCOMPLETE_ISSUE_MESSAGE);
  }

  // a removal is decided from the payload rather than from the action, and it runs whether or not a row exists: a delete which
  // matches nothing is the answer for an issue that was never public in the first place
  if (isRemoval(payload, config.publicLabelId)) {
    await removeRoadmapIssue(ctx.supabaseAdmin, id, updatedAt);
    return acknowledge(true);
  }

  const issue = buildRoadmapIssue(payload.data);
  if (!issue) {
    return errorResponse(400, "INCOMPLETE_ISSUE", INCOMPLETE_ISSUE_MESSAGE);
  }

  await syncRoadmapIssue(ctx.supabaseAdmin, issue);
  return acknowledge(true);
};

// FUNCTION 5: readReconcileConfig - function that reads the configuration of the reconcile from the environment
// PRECONDITIONS: NONE
// POSTCONDITIONS (2 possible outcomes):
// if each variable is set, the configuration is returned
// otherwise, null is returned
// NOTE: the key is not the one the requests function files issues with, so that neither can do the job of the other
const readReconcileConfig = (): ReconcileConfig | null => {
  const apiKey = Deno.env.get("LINEAR_READ_API_KEY");
  const publicLabelId = Deno.env.get("LINEAR_PUBLIC_LABEL_ID");

  if (!apiKey || !publicLabelId) {
    return null;
  }

  return { apiKey, publicLabelId };
};

// FUNCTION 6: fetchPublicIssues - function that grabs every public issue of the tracker
// PRECONDITIONS (1 parameter):
// 1.) config: the configuration of the reconcile
// POSTCONDITIONS (2 possible outcomes):
// if every page was read, and each issue on it can be held by the roadmap, the issues are returned
// otherwise, the failure is logged, and null is returned
// NOTE: this is all or nothing on purpose. an issue missing from the result is an issue whose row gets deleted, so a partial
// result is worse than none
export const fetchPublicIssues = async (
  config: ReconcileConfig,
): Promise<RoadmapIssue[] | null> => {
  const issues: RoadmapIssue[] = [];
  let after: string | null = null;

  try {
    do {
      const response = await fetch(LINEAR_API_URL, {
        method: "POST",
        headers: {
          // NOTE: a linear api key is sent as-is, without the `Bearer` prefix
          "Authorization": config.apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query: PUBLIC_ISSUES_QUERY,
          variables: {
            labelId: config.publicLabelId,
            filter: { labels: { some: { id: { eq: config.publicLabelId } } } },
            after,
          },
        }),
        signal: AbortSignal.timeout(LINEAR_TIMEOUT),
      });

      if (!response.ok) {
        // the body is logged too, since a key without the `read` scope is only told apart from a broken query by what it says
        console.error(
          "linear rejected the query:",
          response.status,
          await response.text(),
        );
        return null;
      }

      // NOTE: linear answers a failed query with a 200 and an `errors` array, so the status of the response settles nothing
      const { data, errors } = await response.json() as PublicIssuesResponse;
      if (errors?.length) {
        console.error("linear rejected the query:", errors);
        return null;
      }

      // a label which does not exist matches no issue, which would otherwise read as "nothing is public" and empty the roadmap
      if (data?.issueLabel?.id !== config.publicLabelId) {
        console.error("the public label does not exist in linear");
        return null;
      }

      if (!data.issues) {
        console.error("linear answered without any issues");
        return null;
      }

      for (const node of data.issues.nodes) {
        const issue = buildRoadmapIssue(readIssueData(node));
        if (!issue) {
          console.error("linear answered with an incomplete issue:", node);
          return null;
        }
        issues.push(issue);
      }

      const { hasNextPage, endCursor } = data.issues.pageInfo;
      if (hasNextPage && !endCursor) {
        console.error("linear answered with a page which cannot be followed");
        return null;
      }
      after = hasNextPage ? endCursor : null;
    } while (after);

    return issues;
  } catch (error) {
    console.error("linear is unreachable:", error);
    return null;
  }
};

// FUNCTION 7: reconcile - function that makes the roadmap agree with linear
// PRECONDITIONS (2 parameters):
// 1.) client: the supabase client which each query runs through
// 2.) config: the configuration of the reconcile
// POSTCONDITIONS (3 possible outcomes):
// if the public issues could not be read, nothing is written, and null is returned
// if a query fails, this function throws an error, which should be handled by the caller function. a failed write is only thrown
// once every other write has been attempted
// otherwise, the roadmap is repaired, and the number of rows which had to change is returned
// NOTE: the webhook can write while this runs, and the order of the steps is what keeps the two from fighting. the rows are read
// before the issues, so a row the webhook adds in between is never mistaken for one to remove, and each removal carries the
// timestamp of the row as it was read, so one which has changed since survives
const reconcile = async (
  client: Client,
  config: ReconcileConfig,
): Promise<ReconcileCounts | null> => {
  const rows = await getRoadmapRows(client);
  const issues = await fetchPublicIssues(config);
  if (!issues) {
    return null;
  }

  const { added, updated, removed } = planReconcile(rows, issues);

  // the removals go first, and no write can stop the ones after it: an issue which could not be written is merely missing, while
  // one which could not be removed is still public
  const writes = [
    ...removed.map((row) => () =>
      removeRoadmapIssue(client, row.linear_id, row.updated_at)
    ),
    ...[...added, ...updated].map((issue) => () =>
      syncRoadmapIssue(client, issue)
    ),
  ];

  let failures = 0;
  for (const write of writes) {
    try {
      await write();
    } catch (error) {
      console.error("a write of the reconcile failed:", error);
      failures++;
    }
  }
  if (failures > 0) {
    throw new Error(`${failures} of ${writes.length} writes failed`);
  }

  return {
    added: added.length,
    updated: updated.length,
    removed: removed.length,
  };
};

// FUNCTION 8: notifyDiscord - function that announces the outcome of a reconcile through an incoming webhook
// PRECONDITIONS (1 parameter):
// 1.) message: the body of the `Execute Webhook` call
// POSTCONDITIONS (3 possible outcomes):
// if no webhook is configured, nothing happens, since a destination is what makes notifications wanted at all
// if the message was accepted, nothing happens
// otherwise, the failure is logged
// NOTE: this never rejects, since a failed notification should not change the outcome it describes. unlike the notification of the
// requests function, it is awaited rather than left to the background: the caller is a cron job, which has nothing to wait for
const notifyDiscord = async (message: DiscordMessage): Promise<void> => {
  const webhookUrl = Deno.env.get("DISCORD_ROADMAP_WEBHOOK_URL");
  if (!webhookUrl) {
    return;
  }

  try {
    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(NOTIFICATION_TIMEOUT),
    });

    if (!response.ok) {
      console.error("discord rejected the notification:", response.status);
    }
  } catch (error) {
    console.error("discord is unreachable:", error);
  }
};

// FUNCTION 9: failReconcile - function that announces a failed reconcile, and generates its response
// PRECONDITIONS (3 parameters):
// 1.) status: the http status code of the response
// 2.) code: a machine readable string which describes the failure
// 3.) message: a human readable description of the failure
// POSTCONDITIONS (1 possible outcome):
// the failure is announced on discord, and the response is returned
const failReconcile = async (
  status: number,
  code: string,
  message: string,
): Promise<Response> => {
  await notifyDiscord(buildFailureMessage(message));
  return errorResponse(status, code, message);
};

// FUNCTION 10: handleReconcile - function that generates the response of the reconcile route
// PRECONDITIONS (2 parameters):
// 1.) req: the request, which has to carry the secret key of the project
// 2.) ctx: the context of the request, which carries the clients each query runs through
// POSTCONDITIONS (5 possible outcomes):
// if the request does not carry the secret key, a 401 response is returned
// if the reconcile is not configured, a 500 response is returned
// if the public issues could not be read out of linear, a 502 response is returned
// if a query fails, a 500 response is returned
// otherwise, the roadmap is repaired, and a 200 response with the number of rows which had to change is returned
const handleReconcile: RouteHandler = async (req, ctx) => {
  // the function accepts every caller, since the webhook has no supabase credential to offer, so this route checks for itself. a
  // caller turned away here is not announced, since anyone at all can be one
  const { error: authError } = await createSupabaseContext(req, {
    auth: "secret",
  });
  if (authError) {
    return errorResponse(authError.status, authError.code, authError.message);
  }

  const config = readReconcileConfig();
  if (!config) {
    console.error("the reconcile configuration is incomplete");
    return await failReconcile(
      500,
      "INTERNAL_ERROR",
      "The reconcile is not configured.",
    );
  }

  try {
    const counts = await reconcile(ctx.supabaseAdmin, config);
    if (!counts) {
      return await failReconcile(
        502,
        "LINEAR_UNAVAILABLE",
        "Unable to read the public issues out of Linear.",
      );
    }

    console.log("the roadmap was reconciled:", counts);
    if (counts.added + counts.updated + counts.removed > 0) {
      await notifyDiscord(buildRepairMessage(counts));
    }

    return Response.json(counts);
  } catch (error) {
    console.error("the reconcile failed:", error);
    return await failReconcile(
      500,
      "INTERNAL_ERROR",
      "Unable to read or write the roadmap.",
    );
  }
};

/* ===== CONSTANTS ===== */

// the description of a failure whose detail belongs in the logs rather than in the answer
const INTERNAL_MESSAGE = "Unable to ingest the delivery.";

// the description of a delivery which carries an issue the roadmap cannot hold
const INCOMPLETE_ISSUE_MESSAGE =
  "Request body must carry an issue with an id, an identifier, a title, a state, and its timestamps.";

// the resource type this function syncs. the webhook is scoped to it, so every other type is answered without being read
const ISSUE_RESOURCE_TYPE = "Issue";

// the tracker, how long it gets to answer each page, and the query which reads one. the label is read beside the issues, since a
// filter on a label which does not exist matches nothing, rather than failing. archived issues are left out by default
const LINEAR_API_URL = "https://api.linear.app/graphql";
const LINEAR_TIMEOUT = 10000;
const PUBLIC_ISSUES_QUERY = `
  query PublicIssues($labelId: String!, $filter: IssueFilter!, $after: String) {
    issueLabel(id: $labelId) {
      id
    }
    issues(filter: $filter, first: 250, after: $after) {
      nodes {
        id
        identifier
        title
        state {
          name
          type
        }
        project {
          name
        }
        createdAt
        updatedAt
        completedAt
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;

// how long discord gets to accept a notification
const NOTIFICATION_TIMEOUT = 5000;

// the routes served by the function. NOTE: the platform strips the `/functions/v1` prefix before a request arrives
const ROUTES: { pattern: URLPattern; handle: RouteHandler }[] = [
  {
    pattern: new URLPattern({ pathname: "/roadmap/webhook" }),
    handle: handleWebhook,
  },
  {
    pattern: new URLPattern({ pathname: "/roadmap/reconcile" }),
    handle: handleReconcile,
  },
];

/* ===== EDGE FUNCTION ===== */

// The roadmap function mirrors the issues of the tracker which are explicitly marked public into a table the site reads. Its
// main caller is linear rather than a person, and it authenticates with a signature over the body rather than with any supabase
// credential, so `verify_jwt` is off for this function and the auth mode is `none`. It writes through the admin client, since
// there is no user, and the writes have to bypass row level security. The reconcile route repairs what the webhook missed, and is
// called by a cron job, or by hand. It asks for the secret key of the project itself, since the function as a whole cannot.
export default {
  fetch: withSupabase<Database>({ auth: "none" }, async (req, ctx) => {
    const pathname = new URL(req.url).pathname;
    const route = ROUTES.find(({ pattern }) => pattern.test({ pathname }));

    // routing
    if (!route) {
      return errorResponse(404, "NOT_FOUND", `No route matches ${pathname}.`);
    }
    if (req.method !== "POST") {
      return errorResponse(
        405,
        "METHOD_NOT_ALLOWED",
        "Each roadmap route expects a POST request.",
        { Allow: "POST" },
      );
    }

    // handling. NOTE: a failed write is answered with a 500 on purpose, since that is what puts the delivery back on the retry
    // schedule of linear. the detail is logged, rather than returned, since it describes our own schema
    try {
      return await route.handle(req, ctx);
    } catch (error) {
      console.error(`${pathname} failed:`, error);
      return errorResponse(500, "INTERNAL_ERROR", INTERNAL_MESSAGE);
    }
  }),
};
