/* ===== IMPORTS ===== */
import type { SupabaseContext } from "@supabase/server";

/* ===== LINEAR ===== */

// the configuration of the ingest, each value held as a secret rather than committed. neither is optional: a webhook with no
// secret would have to accept unverified writes, and one with no label id could not tell a public issue from a private one
export type RoadmapConfig = {
  webhookSecret: string;
  publicLabelId: string;
};

// the issue a delivery carries, normalized out of the raw json. every field is nullable, since a payload is arbitrary json until
// it has been read, and the caller decides which absences it can tolerate
export type IssueData = {
  id: string | null;
  identifier: string | null;
  title: string | null;
  stateName: string | null;
  stateType: string | null;
  projectName: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
  archivedAt: string | null;
  labelIds: string[];
};

// a webhook delivery, normalized. `webhookTimestamp` is epoch milliseconds, and it is what the replay window is measured against
export type WebhookPayload = {
  action: string;
  type: string;
  webhookTimestamp: number;
  data: IssueData;
};

// the configuration of the reconcile. it is kept apart from that of the ingest, since the ingest never calls linear, and should
// not stop working because the key which does is missing
export type ReconcileConfig = {
  apiKey: string;
  publicLabelId: string;
};

// a page of the public issues of the tracker. every field is optional, since linear can answer a failed query with a 200, and
// reports the failure in `errors`. the issues themselves are arbitrary json until they have been read
export type PublicIssuesResponse = {
  data?: {
    issueLabel?: { id: string } | null;
    issues?: {
      nodes: unknown[];
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  } | null;
  errors?: { message: string }[];
};

/* ===== RECONCILE ===== */

// what it takes to make the roadmap agree with linear
export type ReconcilePlan = {
  added: RoadmapIssue[];
  updated: RoadmapIssue[];
  removed: RoadmapRow[];
};

// how many rows a reconcile changed, in each of the ways it can change one
export type ReconcileCounts = {
  added: number;
  updated: number;
  removed: number;
};

/* ===== DISCORD ===== */

// the body of an `Execute Webhook` call. only the fields a notification sets are declared
export type DiscordMessage = {
  allowed_mentions: { parse: string[] };
  embeds: {
    title: string;
    description: string;
    color: number;
    fields: { name: string; value: string; inline: boolean }[];
  }[];
};

/* ===== DATABASE ===== */

// the arguments of `sync_roadmap_issue`, which are the row it writes. the names are the prefixed parameters of the procedure,
// since an unprefixed name collides with the column of the same name inside its `ON CONFLICT` clause
export type RoadmapIssue = {
  p_linear_id: string;
  p_identifier: string;
  p_title: string;
  p_state_name: string;
  p_state_type: string;
  p_project_name: string | null;
  p_created_at: string;
  p_updated_at: string;
  p_completed_at: string | null;
};

// a row of the roadmap
export type RoadmapRow = {
  linear_id: string;
  identifier: string;
  title: string;
  state_name: string;
  state_type: string;
  project_name: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

// the tables and procedures which this function uses. only what is in use is declared, since the full schema is generated code
// which the function has no need for
export type Database = {
  public: {
    Tables: {
      roadmap_issue: {
        Row: RoadmapRow;
        Insert: never;
        Update: never;
        Relationships: [];
      };
    };
    Views: Record<never, never>;
    Functions: {
      sync_roadmap_issue: {
        Args: RoadmapIssue;
        Returns: undefined;
      };
      remove_roadmap_issue: {
        Args: { p_linear_id: string; p_updated_at: string | null };
        Returns: undefined;
      };
    };
    Enums: Record<never, never>;
    CompositeTypes: Record<never, never>;
  };
};

// the context of a request, which carries both the caller scoped client and the admin client the ingest writes through
export type Context = SupabaseContext<Database>;

// the client which every query runs through. the ingest is given the admin one, since the caller is linear rather than a user,
// and the writes have to bypass row level security
export type Client = Context["supabaseAdmin"];
