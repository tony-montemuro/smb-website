/* ===== IMPORTS ===== */
import type { Client, RoadmapIssue, RoadmapRow } from "./types.ts";

/* ===== FUNCTIONS ===== */

// FUNCTION 1: syncRoadmapIssue - function that writes the issue a delivery carries onto the roadmap
// PRECONDITIONS (2 parameters):
// 1.) client: the supabase client which the query runs through
// 2.) issue: the row the delivery carries
// POSTCONDITIONS (2 possible outcomes):
// if the query is successful, the row is written, unless the roadmap already holds a newer copy of the same issue
// otherwise, this function throws an error, which should be handled by the caller function
export const syncRoadmapIssue = async (
  client: Client,
  issue: RoadmapIssue,
): Promise<void> => {
  const { error } = await client.rpc("sync_roadmap_issue", issue);

  // error handling
  if (error) {
    throw error;
  }
};

// FUNCTION 2: removeRoadmapIssue - function that takes an issue off the roadmap
// PRECONDITIONS (3 parameters):
// 1.) client: the supabase client which the query runs through
// 2.) linearId: the id linear gives the issue
// 3.) updatedAt: when the delivery says the issue last changed, or null when it carries no usable timestamp
// POSTCONDITIONS (2 possible outcomes):
// if the query is successful, the row is deleted, unless the roadmap holds a copy which changed after the delivery was sent
// otherwise, this function throws an error, which should be handled by the caller function
export const removeRoadmapIssue = async (
  client: Client,
  linearId: string,
  updatedAt: string | null,
): Promise<void> => {
  const { error } = await client.rpc("remove_roadmap_issue", {
    p_linear_id: linearId,
    p_updated_at: updatedAt,
  });

  // error handling
  if (error) {
    throw error;
  }
};

// FUNCTION 3: getRoadmapRows - function that grabs every row of the roadmap
// PRECONDITIONS (1 parameter):
// 1.) client: the supabase client which the query runs through
// POSTCONDITIONS (2 possible outcomes):
// if every query is successful, the rows are returned
// otherwise, this function throws an error, which should be handled by the caller function
// NOTE: the api caps the rows of a single response, so the table is read a page at a time. each page starts after the last id of
// the one before it, rather than at an offset, since a row deleted partway through would shift every offset past it. the read
// ends on an empty page, rather than on a short one, so it does not depend on what the cap is
export const getRoadmapRows = async (client: Client): Promise<RoadmapRow[]> => {
  const rows: RoadmapRow[] = [];

  while (true) {
    let query = client
      .from("roadmap_issue")
      .select(
        "linear_id, identifier, title, state_name, state_type, project_name, created_at, updated_at, completed_at",
      )
      .order("linear_id");

    const last = rows.at(-1);
    if (last) {
      query = query.gt("linear_id", last.linear_id);
    }

    const { data: page, error } = await query;

    // error handling
    if (error) {
      throw error;
    }

    if (page.length === 0) {
      return rows;
    }
    rows.push(...page);
  }
};
