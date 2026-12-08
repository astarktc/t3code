import { useAtomValue } from "@effect/atom-react";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type { LimitPresentations } from "@t3tools/shared/usageLimits";
import { Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { msg, useGT, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentPresentations } from "../../state/presentation";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../ui/preview-card";
import { useSidebarMobile } from "../ui/sidebar";
import { barColor, LimitWindows } from "../usage/UsageLimits";
import { selectLimitPresentations } from "../usage/usageLimitPresentations";
import { showLimitsOnUsagePage, useUsageHiddenProviders } from "../usage/usagePagePreferences";
import { collectLimitRings, type LimitRing, type LimitRingArc } from "./SidebarLimitRings.logic";

const LIMITS_EXPANDED_KEY = "t3code:sidebar:limits-expanded";
const USAGE_LIMITS_LABEL = msg("Usage: Limits");

const SIZE = 36;
const CENTER = SIZE / 2;
const OUTER = { radius: 15.5, width: 3.5 } as const;
const INNER = { radius: 10.5, width: 2.5 } as const;

/** Subscription limits from the same accounts and environments Usage → Limits shows. */
export function SidebarLimitRings() {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const hiddenProviders = useUsageHiddenProviders();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const { isMobile, setOpenMobile } = useSidebarMobile();
  return (
    <LimitRings
      presentations={selectLimitPresentations(presentations, null, hiddenProviders)}
      now={now}
      onOpenUsage={() => {
        showLimitsOnUsagePage();
        if (isMobile) setOpenMobile(false);
      }}
    />
  );
}

export function LimitRings({
  presentations,
  now,
  onOpenUsage,
}: {
  readonly presentations: LimitPresentations;
  readonly now: number;
  readonly onOpenUsage: () => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useLocalStorage(LIMITS_EXPANDED_KEY, true, Schema.Boolean);
  const rings = collectLimitRings(presentations, now);
  if (rings.length === 0) return null;
  return (
    <div className="flex flex-col">
      <CollapsibleSectionHeader
        expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        data-testid="sidebar-limits-toggle"
      >
        {gt`Limits`}
      </CollapsibleSectionHeader>
      {expanded ? (
        <div className="flex flex-wrap gap-1 px-1">
          {rings.map((ring) => (
            <LimitRingLink key={ring.account.key} ring={ring} now={now} onOpenUsage={onOpenUsage} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function accountName(ring: LimitRing): string {
  const { account } = ring;
  return (
    account.displayName ?? providerClients.get(account.driver)?.label ?? String(account.driver)
  );
}

function arcColor(arc: LimitRingArc, accent: string): string {
  if (arc.tone === "destructive") return "var(--destructive)";
  if (arc.tone === "warning") return "var(--warning)";
  return accent;
}

function RingArc({
  arc,
  accent,
  radius,
  width,
}: {
  readonly arc: LimitRingArc;
  readonly accent: string;
  readonly radius: number;
  readonly width: number;
}) {
  const circumference = 2 * Math.PI * radius;
  const angle = (((arc.paceRemaining ?? 0) / 100) * 360 - 90) * (Math.PI / 180);
  const [near, far] = [radius - width / 2 - 1, radius + width / 2 + 1];
  return (
    <>
      <circle
        r={radius}
        cx={CENTER}
        cy={CENTER}
        fill="none"
        stroke="var(--color-muted)"
        strokeWidth={width}
      />
      {arc.remaining > 0 ? (
        <circle
          r={radius}
          cx={CENTER}
          cy={CENTER}
          fill="none"
          stroke={arcColor(arc, accent)}
          strokeWidth={width}
          strokeLinecap="round"
          strokeDasharray={`${(circumference * arc.remaining) / 100} ${circumference}`}
          transform={`rotate(-90 ${CENTER} ${CENTER})`}
        />
      ) : null}
      {arc.paceRemaining !== null ? (
        <line
          x1={CENTER + near * Math.cos(angle)}
          y1={CENTER + near * Math.sin(angle)}
          x2={CENTER + far * Math.cos(angle)}
          y2={CENTER + far * Math.sin(angle)}
          stroke="var(--foreground)"
          strokeWidth={1.5}
          strokeLinecap="round"
          opacity={0.6}
        />
      ) : null}
    </>
  );
}

function LimitRingLink({
  ring,
  now,
  onOpenUsage,
}: {
  readonly ring: LimitRing;
  readonly now: number;
  readonly onOpenUsage: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { account } = ring;
  const name = accountName(ring);
  const accent = normalizeProviderAccentColor(account.accentColor) ?? barColor(account.driver);
  const summary = [ring.outer, ring.inner]
    .flatMap((arc) => (arc ? [arc] : []))
    .map((arc) => gt`${{ label: arc.window.label }}: ${{ remaining: arc.remaining }}% left`);
  const where =
    account.environments.length > 0
      ? account.environments.map((environment) => environment.label).join(", ")
      : account.sourceLabel;
  return (
    <PreviewCard>
      <PreviewCardTrigger
        delay={250}
        closeDelay={120}
        render={<Link to="/usage" onClick={onOpenUsage} />}
        aria-label={[name, ...summary].join(", ")}
        data-limit-ring={account.driver}
        className="relative inline-flex shrink-0 items-center justify-center rounded-lg p-0.5 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-[popup-open]:bg-accent"
      >
        <svg
          aria-hidden
          width={SIZE}
          height={SIZE}
          viewBox={`0 0 ${SIZE} ${SIZE}`}
          className="shrink-0"
        >
          {ring.outer ? <RingArc arc={ring.outer} accent={accent} {...OUTER} /> : null}
          {ring.inner ? <RingArc arc={ring.inner} accent={accent} {...INNER} /> : null}
        </svg>
        <ProviderInstanceIcon
          driverKind={account.driver}
          displayName={name}
          badgeContent="none"
          className="absolute size-3.5"
          iconClassName="size-3.5"
        />
      </PreviewCardTrigger>
      <PreviewCardPopup className="w-80 max-w-[calc(100vw-2rem)]">
        <div className="flex flex-col gap-2.5 p-3 text-xs">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
              <ProviderInstanceIcon
                driverKind={account.driver}
                displayName={name}
                accentColor={account.accentColor}
                showBadge={Boolean(account.displayName)}
                indicatorBackground="var(--popover)"
                className="size-5"
                iconClassName="size-4 text-foreground/80"
              />
              <span className="truncate">{name}</span>
              {account.plan ? (
                <span className="ms-auto shrink-0 text-xs font-normal text-muted-foreground">
                  {account.plan}
                </span>
              ) : null}
            </span>
            {account.email ? (
              <RedactedSensitiveText
                value={account.email}
                ariaLabel={gt`Toggle account email visibility`}
                revealTooltip={gt`Click to reveal email`}
                hideTooltip={gt`Click to hide email`}
                className="w-fit"
              />
            ) : null}
          </div>
          <div className="border-t border-border/60 pt-2.5">
            <LimitWindows
              compact
              driver={account.driver}
              accentColor={account.accentColor}
              windows={account.limits.windows}
              now={now}
            />
          </div>
          {where ? (
            <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 border-t border-border/60 pt-2.5">
              <span className="text-muted-foreground">
                {account.environments.length > 0
                  ? gt`Signed in`
                  : gt({ context: "signed in through a source" })`Via`}
              </span>
              <span className="min-w-0 text-foreground">{where}</span>
            </div>
          ) : null}
          <Button
            size="xs"
            variant="link"
            className="self-start"
            render={<Link to="/usage" onClick={onOpenUsage} />}
          >
            {m(USAGE_LIMITS_LABEL)}
            <ChevronRightIcon aria-hidden />
          </Button>
        </div>
      </PreviewCardPopup>
    </PreviewCard>
  );
}
