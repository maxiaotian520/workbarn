import type { PluginTheme } from '@getpaseo/plugin';
import { usePaseo, useProjects, useRpc, useWorkspace, useWorkspaces, type WorkspaceRef } from '@getpaseo/plugin/client';
import { ScrollView } from '@getpaseo/plugin/client/ui';
import { useQuery } from '@tanstack/react-query';
import { useMemo, type ReactNode } from 'react';
import { View } from 'react-native';
import { homeRpc, type Home } from '../shared/home';
import { titleOf, type Page } from './page';
import { Badge, BELOW, Card, Entry, Heading, Note, Top, type Colors } from './parts';
import { PlaceList, TalkList } from './PlaceList';
import { FOLDERS, groupKey, isProject, lastSaid, placeOf } from './places';
import { words } from './words';

const NO_ROWS: readonly WorkspaceRef[] = [];
const NOTHING: Home = { groupsDir: '', accounts: [], apps: [], rows: {} };
const SERVICE_ICON: Record<string, string> = {
  Outlook: 'Mail',
  Gmail: 'Mail',
  Teams: 'Users',
  WhatsApp: 'MessageCircle',
};
const WANTS_ME = new Set(['needs_input', 'failed']);

const joined = (parts: (string | false | undefined)[]) => parts.filter(Boolean).join(' · ');

type Props = {
  theme: PluginTheme;
  page: Page;
  go(page: Page): void;
  /** Missing on a page of its own: Paseo's bar over it has the way back and the title. */
  back?: () => void;
  active: WorkspaceRef | null;
  onOpen(ref: WorkspaceRef): void;
};

/** The first screen: a few modules. Each leads to its accounts, apps or projects, and those to their conversations. */
export function Modules({ theme, page, go, back, active, onOpen }: Props) {
  const { colors } = theme;
  const read = useRpc(homeRpc);
  const answer = useQuery({ queryKey: ['workbarn-home'], queryFn: () => read({}), refetchInterval: 20_000 });
  const data = answer.data ?? NOTHING;

  const groups = useWorkspaces({
    where: (row) => !row.archivingAt && !row.background,
    orderBy: (a, b) => lastSaid(b, data) - lastSaid(a, data),
    groupBy: (row) => ({ key: placeOf(row, data.groupsDir), title: row.projectDisplayName ?? row.name }),
  });
  const waiting = useWorkspaces({ where: (row) => WANTS_ME.has(row.indicator) && !row.archivingAt });
  const running = useWorkspaces({ where: (row) => row.indicator === 'running' && !row.archivingAt });
  const rowsOf = useMemo(() => new Map(groups.map((group) => [group.key, group.items])), [groups]);
  const count = (key: string) => rowsOf.get(key)?.length ?? 0;
  const projects = groups.filter((group) => isProject(group.key));

  // Paseo's own project behind the open list, for a new conversation in it: that of the newest one, or the empty group's.
  const rows = (page.at === 'place' && rowsOf.get(page.key)) || NO_ROWS;
  const newest = useWorkspace(rows[0] ?? '');
  const [empty] = useProjects({
    where: ({ rootPath, displayName }) =>
      page.at === 'place' &&
      placeOf({ directory: rootPath, projectRootPath: rootPath, projectDisplayName: displayName }, data.groupsDir) ===
        page.key,
  });
  const project = newest?.project ?? empty;
  const paseo = usePaseo();

  if (!answer.data) return <Note colors={colors}>{answer.isError ? words.failed : words.loading}</Note>;

  const enter = (key: string, title: string, hint?: string) => () =>
    go({ at: 'place', key, title, hint, from: page.at === 'home' || page.at === 'place' ? undefined : page.at });

  if (page.at === 'home') {
    const unread = data.accounts.reduce((sum, account) => sum + account.unread, 0);
    const awaiting = data.accounts.reduce((sum, account) => sum + account.awaiting, 0);
    const busy = [...waiting, ...running];
    return (
      <Body>
        <Card colors={colors}>
          {[
            <Entry
              key='messages'
              large
              colors={colors}
              icon='Mail'
              title={words.messages}
              hint={joined([
                words.accounts(data.accounts.length),
                unread > 0 && words.unread(unread),
                awaiting > 0 && words.awaiting(awaiting),
              ])}
              badge={<Badge colors={colors} value={unread + awaiting} />}
              onPress={() => go({ at: 'messages' })}
            />,
            <Entry
              key='apps'
              large
              colors={colors}
              icon='LayoutGrid'
              title={words.apps}
              hint={words.appCount(data.apps.length)}
              onPress={() => go({ at: 'apps' })}
            />,
            <Entry
              key='projects'
              large
              colors={colors}
              icon='Folder'
              title={words.projects}
              hint={words.projectCount(projects.length)}
              onPress={() => go({ at: 'projects' })}
            />,
            <Entry
              key='chats'
              large
              colors={colors}
              icon='MessagesSquare'
              title={words.chats}
              hint={words.talks(count(groupKey(FOLDERS.chats)))}
              onPress={enter(groupKey(FOLDERS.chats), words.chats)}
            />,
            <Entry
              key='fleet'
              large
              colors={colors}
              icon='Monitor'
              title={words.fleet}
              hint={words.talks(count(groupKey(FOLDERS.fleet)))}
              onPress={enter(groupKey(FOLDERS.fleet), words.fleet)}
            />,
          ]}
        </Card>
        {busy.length ? (
          <>
            <Heading colors={colors}>
              {joined([
                waiting.length > 0 && `${words.waiting} ${waiting.length}`,
                running.length > 0 && `${words.running} ${running.length}`,
              ])}
            </Heading>
            <TalkList colors={colors} rows={busy} home={data} active={active} onOpen={onOpen} />
          </>
        ) : null}
      </Body>
    );
  }

  if (page.at === 'messages') {
    const assistant = groupKey(FOLDERS.assistant);
    return (
      <Under colors={colors} page={page} back={back}>
        <Card colors={colors}>
          {data.accounts.map((account) => {
            const key = groupKey(account.folder);
            // The account's own row is not one of its messages.
            const letters = count(key) - (account.workspace ? 1 : 0);
            return (
              <Entry
                key={key}
                colors={colors}
                icon={SERVICE_ICON[account.service] ?? 'Mail'}
                title={account.service}
                hint={account.failed ? words.signIn : account.email}
                hintColor={account.failed ? colors.statusDanger : undefined}
                badge={<Badge colors={colors} value={account.unread + account.awaiting} />}
                onPress={enter(key, account.service, joined([account.email, words.letters(Math.max(0, letters))]))}
              />
            );
          })}
        </Card>
        <Card colors={colors}>
          {[
            count(assistant) ? (
              <Entry
                key='assistant'
                colors={colors}
                icon='Sparkles'
                title={words.assistant}
                hint={words.talks(count(assistant))}
                onPress={enter(assistant, words.assistant)}
              />
            ) : null,
          ]}
        </Card>
      </Under>
    );
  }

  if (page.at === 'apps') {
    return (
      <Under colors={colors} page={page} back={back}>
        <Card colors={colors}>
          {data.apps.map((app) => {
            const key = groupKey(app.folder);
            return (
              <Entry
                key={key}
                colors={colors}
                icon='AppWindow'
                title={app.name}
                hint={words.talks(count(key))}
                onPress={enter(key, app.name)}
              />
            );
          })}
        </Card>
      </Under>
    );
  }

  if (page.at === 'projects') {
    return (
      <Under colors={colors} page={page} back={back}>
        <Card colors={colors}>
          {projects.map((group) => (
            <Entry
              key={group.key}
              colors={colors}
              icon='Folder'
              title={group.title ?? ''}
              hint={words.talks(group.items.length)}
              onPress={enter(group.key, group.title ?? '')}
            />
          ))}
        </Card>
      </Under>
    );
  }

  return (
    <PlaceList
      key={page.key}
      colors={colors}
      page={page}
      back={back}
      rows={rows}
      home={data}
      account={data.accounts.find((account) => groupKey(account.folder) === page.key)}
      active={active}
      onOpen={onOpen}
      onNew={project && (() => paseo.projects.ref(project).open())}
    />
  );
}

function Body({ children }: { children: ReactNode }) {
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 12, paddingBottom: BELOW }}>
      {children}
    </ScrollView>
  );
}

function Under({
  colors,
  page,
  back,
  children,
}: {
  colors: Colors;
  page: Page;
  back?: () => void;
  children: ReactNode;
}) {
  return (
    <View style={{ flex: 1 }}>
      <Top colors={colors} title={titleOf(page)} onBack={back} />
      <Body>{children}</Body>
    </View>
  );
}
