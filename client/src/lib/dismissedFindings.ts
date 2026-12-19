import { useCallback, useEffect, useState } from 'react';
import { DISMISS_ALL_SUBJECT, MACHINE_FINDING_TYPES, type DismissedFinding, type StatisticsFindingType } from '../../../shared/statistics';
import { dismissFinding, fetchDismissedFindings, restoreFinding } from './api';

/** Names a finding independently of its counts, so a dismissal outlasts new alerts. */
export interface FindingIdentity {
  type: StatisticsFindingType;
  /** The scenario, machine key or network; empty for findings about the whole page. */
  subject: string;
}

export interface FindingDismissals {
  /** Null until loaded, so dismissed findings do not flash up first. */
  dismissed: DismissedFinding[] | null;
  /** Hides a finding for some days, or for good with null. Rejects when it could not be saved. */
  dismiss: (finding: FindingIdentity, days: number | null) => Promise<void>;
  restore: (entries: DismissedFinding[]) => Promise<void>;
}

const isSame = (a: DismissedFinding, b: DismissedFinding) => a.instance === b.instance && a.type === b.type && a.subject === b.subject;

const appliesTo = (entry: DismissedFinding, instance: string, now: number) => (entry.instance === 'all' || entry.instance === instance)
  && (entry.expiresAt === null || Date.parse(entry.expiresAt) > now);

/** The dismissals that hide a finding while `instance` (or `all`) is selected. */
export function dismissalsOf(finding: FindingIdentity, dismissed: DismissedFinding[], instance: string, now: number): DismissedFinding[] {
  return dismissed.filter((entry) => entry.type === finding.type
    && (entry.subject === finding.subject || entry.subject === DISMISS_ALL_SUBJECT) && appliesTo(entry, instance, now));
}

/** Every dismissal of a finding type that applies while `instance` is selected, whether made one by one or for all at once. */
export function dismissalsOfType(type: StatisticsFindingType, dismissed: DismissedFinding[], instance: string, now: number): DismissedFinding[] {
  return dismissed.filter((entry) => entry.type === type && appliesTo(entry, instance, now));
}

/** The signed-in user's dismissed findings. New ones apply to `instance`, or everywhere with `all`. */
export function useDismissedFindings(instance: string): FindingDismissals {
  const [dismissed, setDismissed] = useState<DismissedFinding[] | null>(null);
  useEffect(() => {
    let active = true;
    // Showing too many findings is better than hiding them all, so a failed load counts as none dismissed.
    void fetchDismissedFindings().catch(() => [])
      .then((entries) => { if (active) setDismissed(entries); });
    return () => { active = false; };
  }, []);
  const dismiss = useCallback(async ({ type, subject }: FindingIdentity, days: number | null) => {
    // A machine belongs to one instance, so its findings are the same in every view.
    const entry = await dismissFinding({ instance: MACHINE_FINDING_TYPES.includes(type) ? 'all' : instance, type, subject, days });
    setDismissed((current) => [entry, ...(current ?? []).filter((other) => !isSame(other, entry))]);
  }, [instance]);
  const restore = useCallback(async (entries: DismissedFinding[]) => {
    await Promise.all(entries.map(async (entry) => {
      await restoreFinding(entry);
      setDismissed((current) => (current ?? []).filter((other) => !isSame(other, entry)));
    }));
  }, []);
  return { dismissed, dismiss, restore };
}
