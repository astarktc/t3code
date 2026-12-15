import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../../test/render";
import { IssueFieldEmpty } from "./IssueFieldEmpty";

describe("IssueFieldEmpty (QM-564)", () => {
  it("says Unavailable for a field the tracker could not read, and None otherwise", async () => {
    await using screen = await render(
      <div>
        <p data-testid="unread">
          <IssueFieldEmpty detail={{ unavailableFields: ["labels"] }} field="labels">
            None
          </IssueFieldEmpty>
        </p>
        <p data-testid="empty">
          <IssueFieldEmpty detail={{ unavailableFields: ["labels"] }} field="assignees">
            None
          </IssueFieldEmpty>
        </p>
        <p data-testid="older">
          <IssueFieldEmpty detail={{}} field="labels">
            None
          </IssueFieldEmpty>
        </p>
      </div>,
      { router: false },
    );
    await expect.element(screen.getByTestId("unread")).toHaveTextContent("Unavailable");
    await expect.element(screen.getByTestId("empty")).toHaveTextContent("None");
    await expect.element(screen.getByTestId("older")).toHaveTextContent("None");
  });
});
