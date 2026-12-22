/* ===== IMPORTS ===== */
import type { DiscordMessage, ReconcileCounts } from "./types.ts";

/* ===== CONSTANTS ===== */

// the color of each embed, which discord takes as a decimal integer. a repair is a warning rather than a success, since it means
// the webhook missed something
const REPAIR_COLOR = 0xfee75c;
const FAILURE_COLOR = 0xed4245;

/* ===== FUNCTIONS ===== */

// FUNCTION 1: buildRepairMessage - function that generates the body of the `Execute Webhook` call which announces a repair
// PRECONDITIONS (1 parameter):
// 1.) counts: how many rows the reconcile changed
// POSTCONDITIONS (1 possible outcome):
// the body of the call is returned, as a single embed which carries each count
export const buildRepairMessage = (counts: ReconcileCounts): DiscordMessage => {
  return {
    allowed_mentions: { parse: [] },
    embeds: [{
      title: "Roadmap repaired",
      description:
        "The roadmap had drifted from Linear, and now matches it. If this keeps happening, check that the Linear webhook is still enabled.",
      color: REPAIR_COLOR,
      fields: [
        { name: "Added", value: String(counts.added), inline: true },
        { name: "Updated", value: String(counts.updated), inline: true },
        { name: "Removed", value: String(counts.removed), inline: true },
      ],
    }],
  };
};

// FUNCTION 2: buildFailureMessage - function that generates the body of the `Execute Webhook` call which announces a failed run
// PRECONDITIONS (1 parameter):
// 1.) reason: a human readable description of the failure
// POSTCONDITIONS (1 possible outcome):
// the body of the call is returned, as a single embed which carries the reason
export const buildFailureMessage = (reason: string): DiscordMessage => {
  return {
    allowed_mentions: { parse: [] },
    embeds: [{
      title: "Roadmap reconcile failed",
      description: `${reason} The logs of the \`roadmap\` function say more.`,
      color: FAILURE_COLOR,
      fields: [],
    }],
  };
};
