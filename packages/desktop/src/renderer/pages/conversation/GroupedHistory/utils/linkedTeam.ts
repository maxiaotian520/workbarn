/** The team that gives a conversation its teammates, stored on it by 「添加成员」 (see `CONVERSATION_TEAM_KEY`). */
export const linkedTeamIdOf = (conversation: { extra?: unknown }): string | undefined => {
  const value = (conversation.extra as { workbarn_team_id?: unknown } | undefined)?.workbarn_team_id;
  return typeof value === 'string' && value ? value : undefined;
};
