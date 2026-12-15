/**
 * The work-picture fields of a listed work item (QM-564): what a dashboard needs beyond upstream's
 * summary, read from the same page, never item by item. A value Plane did not answer, or answered
 * in a shape this reader does not know, is left out rather than guessed.
 */
import type { IssueSummary } from "@t3tools/contracts/issue";
import {
  IssueCalendarDate,
  IssuePriority,
  IssueStateGroup,
  type IssueParentRef,
  type IssueUnavailableField,
} from "@t3tools/contracts/fork/issueWork";
import * as Schema from "effect/Schema";

import type { PlaneListedWorkItem, PlaneParentRef } from "./PlaneApi.ts";

type WorkPicture = Pick<
  IssueSummary,
  "itemId" | "parent" | "priority" | "stateGroup" | "startDate" | "targetDate" | "unavailableFields"
>;

const isPriority = Schema.is(IssuePriority);
const isStateGroup = Schema.is(IssueStateGroup);
const isCalendarDate = Schema.is(IssueCalendarDate);

/** The project id of a parent in another project, when the item names one. */
export function foreignParentProject(item: PlaneListedWorkItem): string | null {
  const parent = item.parent;
  if (typeof parent !== "object" || parent === null) return null;
  const projectId = parent.project_id?.trim();
  return projectId && projectId !== item.project ? projectId : null;
}

function parentOf(
  parent: PlaneParentRef | string | null,
  identifierOf: (projectId: string) => string | undefined,
): IssueParentRef | null {
  if (typeof parent === "string") {
    const itemId = parent.trim();
    return itemId ? { itemId, key: null } : null;
  }
  const itemId = parent?.id?.trim();
  if (parent === null || !itemId) return null;
  const identifier =
    parent.project_id == null ? undefined : identifierOf(parent.project_id.trim())?.trim();
  return {
    itemId,
    key: identifier && parent.sequence_id != null ? `${identifier}-${parent.sequence_id}` : null,
  };
}

function dateOf(value: string | null | undefined) {
  if (value === undefined) return {};
  if (value === null) return { date: null };
  return isCalendarDate(value) ? { date: value } : {};
}

const unresolved = (value: unknown) =>
  typeof value === "string" || value === null || value === undefined;

export function workPictureOf(
  item: PlaneListedWorkItem,
  identifierOf: (projectId: string) => string | undefined,
): WorkPicture {
  const unavailable: IssueUnavailableField[] = [];
  if (typeof item.state !== "object" || item.state === null) unavailable.push("state");
  if (item.labels == null || item.labels.some(unresolved)) unavailable.push("labels");
  if (item.assignees == null || item.assignees.some(unresolved)) unavailable.push("assignees");
  if (item.created_by === undefined || typeof item.created_by === "string") {
    unavailable.push("author");
  }
  const group = typeof item.state === "object" ? item.state?.group : undefined;
  const start = dateOf(item.start_date);
  const target = dateOf(item.target_date);
  return {
    itemId: item.id,
    ...(item.parent === undefined ? {} : { parent: parentOf(item.parent, identifierOf) }),
    ...(isPriority(item.priority) ? { priority: item.priority } : {}),
    ...(isStateGroup(group) ? { stateGroup: group } : {}),
    ...("date" in start ? { startDate: start.date } : {}),
    ...("date" in target ? { targetDate: target.date } : {}),
    ...(unavailable.length === 0 ? {} : { unavailableFields: unavailable }),
  };
}
