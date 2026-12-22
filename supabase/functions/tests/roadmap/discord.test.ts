/* ===== IMPORTS ===== */
import { assertEquals, assertStringIncludes } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import {
  buildFailureMessage,
  buildRepairMessage,
} from "../../roadmap/discord.ts";

/* ===== TESTS ===== */

describe("buildRepairMessage", () => {
  it("carries each count", () => {
    const [embed] = buildRepairMessage({ added: 3, updated: 2, removed: 1 })
      .embeds;

    assertEquals(embed.fields, [
      { name: "Added", value: "3", inline: true },
      { name: "Updated", value: "2", inline: true },
      { name: "Removed", value: "1", inline: true },
    ]);
  });
});

describe("buildFailureMessage", () => {
  it("carries the reason", () => {
    const [embed] = buildFailureMessage("Linear is down.").embeds;

    assertStringIncludes(embed.description, "Linear is down.");
  });

  it("is told apart from a repair by its color", () => {
    const [failure] = buildFailureMessage("Linear is down.").embeds;
    const [repair] = buildRepairMessage({ added: 1, updated: 0, removed: 0 })
      .embeds;

    assertEquals(failure.color === repair.color, false);
  });
});
