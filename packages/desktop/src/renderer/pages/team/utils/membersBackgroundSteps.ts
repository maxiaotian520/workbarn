import { useEffect, useMemo, useState } from 'react';
import type { TMessage } from '@/common/chat/chatLib';
import type { BackgroundStep } from '@/renderer/components/layout/Navigation/BackgroundActivity/activityStore';
import {
  BACKGROUND_STOPPED_EVENT,
  backgroundStepsOf,
  listRunningSteps,
  readStoppedAt,
} from '@/renderer/pages/conversation/platforms/acp/useBackgroundSteps';

type Member = { slotId: string; conversationId: string; name: string };

/** Sub-agents and background commands the members' agents still run, each named after its member. */
export const membersBackgroundSteps = (members: Member[], feeds: Record<string, TMessage[]>): BackgroundStep[] =>
  members.flatMap((member) =>
    backgroundStepsOf(
      listRunningSteps(feeds[member.conversationId] ?? [], readStoppedAt(member.conversationId)),
      true
    ).map((step) => ({
      ...step,
      key: `${member.slotId}:${step.key}`,
      title: `${member.name} · ${step.title}`,
    }))
  );

/**
 * The background work of every member except the one whose send box is shown (that send box lists its own), so the
 * group chat is not shown as finished, and keeps its stop button, while any of it runs.
 */
export function useMembersBackgroundSteps(
  members: Member[],
  exceptSlotId: string | undefined,
  feeds: Record<string, TMessage[]>
): BackgroundStep[] {
  const [stops, setStops] = useState(0);
  useEffect(() => {
    const onStopped = (): void => setStops((value) => value + 1);
    window.addEventListener(BACKGROUND_STOPPED_EVENT, onStopped);
    return () => window.removeEventListener(BACKGROUND_STOPPED_EVENT, onStopped);
  }, []);
  return useMemo(() => {
    void stops; // the stop times are read again after a stop
    return membersBackgroundSteps(
      members.filter((member) => member.slotId !== exceptSlotId),
      feeds
    );
  }, [exceptSlotId, feeds, members, stops]);
}
