import React, { useState } from 'react';
import { Button, Message, Modal, Tooltip, Typography } from '@arco-design/web-react';
import { Peoples } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import { useSWRConfig } from 'swr';
import { ipcBridge } from '@/common';
import type { TChatConversation } from '@/common/config/storage';
import { useAuth } from '@renderer/hooks/context/AuthContext';
import { buildTranscriptHint } from '@renderer/hooks/editResend/editedTurns';
import { messageText } from '@renderer/hooks/editResend/useEditResend';
import type { TeamMemberDraft } from '@renderer/pages/team/components/memberPicker/TeamMemberDraftList';
import { linkConversationTeam } from '@renderer/pages/team/groupChat/conversationTeam';
import { JOINED_CONVERSATION_INTRO, saveTeamHandoff } from '@renderer/pages/team/groupChat/teamHandoff';
import ProjectMemberPicker from './ProjectMemberPicker';
import { createProjectTeam, toProjectMembers } from './projectTeam';

/** The agent answering the conversation now starts as the Leader, so the team carries on where it left off. */
const currentMember = (conversation: TChatConversation): TeamMemberDraft[] =>
  conversation.assistant?.id
    ? [
        {
          selectionId: 'current-' + conversation.assistant.id,
          assistant: {
            id: conversation.assistant.id,
            name: conversation.assistant.name,
            backend: conversation.assistant.backend,
          },
        },
      ]
    : [];

/**
 * "Add members" for an existing conversation. The members join this conversation: it reopens in place as a group
 * chat (members on top, pick who answers, group chat switch). Behind it the backend keeps a team in the same folder,
 * because it cannot add agents to an existing conversation; the link is stored on the conversation itself.
 */
export default function ConversationTeamButton({
  conversation,
  current,
  partIds,
  context,
  labeled,
  onJoined,
}: {
  /** The conversation the page is about (its root after an agent switch); the team is linked to it. */
  conversation: TChatConversation;
  /** The conversation answering now (the newest part after an agent switch); its agent starts as the Leader. */
  current?: TChatConversation;
  /** Every part of the conversation, root first, so members get the whole history. */
  partIds?: string[];
  /**
   * Hidden instructions every member receives before the conversation so far, the first time it is addressed
   * (e.g. the working rules of an improvement conversation, which the single agent got with its first message).
   */
  context?: string;
  /** A small button with its name, for a row of named tools; the default is the icon alone, as in the chat header. */
  labeled?: boolean;
  /** Called once the members joined (the page reloads its conversation to show the group chat). */
  onJoined?: (teamId: string) => void;
}): React.ReactElement {
  const { t } = useTranslation();
  const { mutate } = useSWRConfig();
  const { user } = useAuth();
  const [visible, setVisible] = useState(false);
  const [members, setMembers] = useState<TeamMemberDraft[]>([]);
  const [leaderSelectionId, setLeaderSelectionId] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const open = (): void => {
    const initial = currentMember(current?.assistant?.id ? current : conversation);
    setMembers(initial);
    setLeaderSelectionId(initial[0]?.selectionId);
    setVisible(true);
  };
  const start = async (): Promise<void> => {
    setBusy(true);
    try {
      const ids = partIds && partIds.length > 0 ? partIds : [conversation.id];
      const pages = await Promise.all(
        ids.map((id) => ipcBridge.database.getConversationMessages.invoke({ conversation_id: id, limit: 200 }))
      );
      // Oldest first across every part, whatever order the pages come in; the hint keeps the newest turns if too long.
      const ordered = pages.flatMap((page) => page.items).toSorted((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));
      const turns = ordered.flatMap((row) => {
        const text = messageText(row);
        return text ? [{ role: row.position === 'right' ? ('user' as const) : ('assistant' as const), text }] : [];
      });
      const userId = user?.id ?? 'system_default_user';
      const team = await createProjectTeam({
        userId,
        name: conversation.name,
        workspace: conversation.extra?.workspace ?? '',
        members: toProjectMembers(members, leaderSelectionId),
      });
      await ipcBridge.team.ensureSession.invoke({ team_id: team.id });
      // No kickoff turn: each member gets the conversation so far the first time the user addresses it.
      const transcript = buildTranscriptHint(turns, 16000, JOINED_CONVERSATION_INTRO);
      saveTeamHandoff(
        team.id,
        context
          ? `${context}

${transcript}`
          : transcript
      );
      await mutate(`teams/${userId}`);
      // The members join this conversation: it stays here, in this tab and this sidebar row, now with teammates.
      // The group chat's send box belongs to the Leader's new conversation; it takes over the draft typed here.
      const draftParts = current?.id && !ids.includes(current.id) ? [...ids, current.id] : ids;
      await linkConversationTeam(conversation, team.id, draftParts);
      await mutate(`conversation/${conversation.id}`);
      setVisible(false);
      onJoined?.(team.id);
    } catch (error) {
      Message.error(t('update.workbarn.projectTeamFailed', { error: (error as Error).message }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {labeled ? (
        <Button
          size='small'
          icon={<Peoples theme='outline' size='12' />}
          data-testid='conversation-add-members'
          onClick={open}
        >
          {t('update.workbarn.conversationAddMembers')}
        </Button>
      ) : (
        <Tooltip content={t('update.workbarn.conversationAddMembers')}>
          <Button
            type='text'
            size='small'
            icon={<Peoples theme='outline' size='16' fill='currentColor' />}
            aria-label={t('update.workbarn.conversationAddMembers')}
            data-testid='conversation-add-members'
            onClick={open}
          />
        </Tooltip>
      )}
      <Modal
        title={t('update.workbarn.conversationAddMembers')}
        visible={visible}
        onCancel={() => setVisible(false)}
        onOk={() => void start()}
        okText={t('update.workbarn.conversationStartTeam')}
        cancelText={t('common.cancel')}
        okButtonProps={{ disabled: members.length < 2 }}
        confirmLoading={busy}
        style={{ width: 600, maxWidth: 'calc(100vw - 32px)' }}
        unmountOnExit
      >
        <Typography.Paragraph type='secondary'>{t('update.workbarn.conversationTeamHint')}</Typography.Paragraph>
        <ProjectMemberPicker
          members={members}
          leaderSelectionId={leaderSelectionId}
          onChange={(next, leader) => {
            setMembers(next);
            setLeaderSelectionId(leader);
          }}
        />
      </Modal>
    </>
  );
}
