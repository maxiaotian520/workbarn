import type { WorkspaceRef } from '@getpaseo/plugin/client';
import { FlatList } from '@getpaseo/plugin/client/ui';
import { useMemo, useState } from 'react';
import { View } from 'react-native';
import type { Account, Home } from '../shared/home';
import type { Page } from './page';
import { BELOW, Card, Chip, Entry, Heading, Note, Top, type Colors } from './parts';
import { Talk } from './Talk';
import { words } from './words';

type ListProps = {
  colors: Colors;
  rows: readonly WorkspaceRef[];
  home: Home;
  active: WorkspaceRef | null;
  onOpen(ref: WorkspaceRef): void;
};

/** A few conversations inside a longer page. */
export function TalkList({ colors, rows, home, active, onOpen }: ListProps) {
  return (
    <View style={{ borderRadius: 14, borderWidth: 1, borderColor: colors.border, overflow: 'hidden' }}>
      {rows.map((ref) => (
        <Talk
          key={ref.key}
          colors={colors}
          workspace={ref}
          home={home}
          active={active?.key === ref.key}
          onOpen={onOpen}
        />
      ))}
    </View>
  );
}

type Props = ListProps & {
  page: Extract<Page, { at: 'place' }>;
  /** Set when this place is a mail or chat account. */
  account?: Account;
  back?: () => void;
  onNew?: () => void;
};
type Filter = 'all' | 'unread' | 'awaiting';

/** What is in one account, app, project or group. An account starts with the conversation about all of it. */
export function PlaceList({ colors, page, back, rows, home, account, active, onOpen, onNew }: Props) {
  const [filter, setFilter] = useState<Filter>('all');
  const total = rows.find((ref) => ref.id === account?.workspace);
  const items = useMemo(
    () => rows.filter((ref) => ref !== total && (filter === 'all' || home.rows[ref.id]?.[filter])),
    [rows, total, filter, home]
  );
  const some = (which: 'unread' | 'awaiting') => rows.some((ref) => home.rows[ref.id]?.[which]);
  const chips: [Filter, string][] = [['all', words.all]];
  if (some('unread')) chips.push(['unread', words.onlyUnread]);
  if (some('awaiting')) chips.push(['awaiting', words.onlyAwaiting]);
  return (
    <View style={{ flex: 1 }}>
      <Top
        colors={colors}
        title={page.title}
        hint={page.hint}
        onBack={back}
        action={onNew && { label: words.newTalk, onPress: onNew }}
      />
      <FlatList
        style={{ flex: 1 }}
        data={items as WorkspaceRef[]}
        keyExtractor={(ref) => ref.key}
        contentContainerStyle={{ paddingBottom: BELOW }}
        initialNumToRender={14}
        renderItem={({ item }) => (
          <Talk colors={colors} workspace={item} home={home} active={active?.key === item.key} onOpen={onOpen} />
        )}
        ListHeaderComponent={
          account ? (
            <View style={{ padding: 12, gap: 10 }}>
              <Card colors={colors}>
                {[
                  total ? (
                    <Entry
                      key='total'
                      colors={colors}
                      icon='Star'
                      title={words.total}
                      hint={words.totalHint}
                      onPress={() => onOpen(total)}
                    />
                  ) : null,
                ]}
              </Card>
              <Heading colors={colors}>{words.current}</Heading>
              {chips.length > 1 ? (
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  {chips.map(([id, label]) => (
                    <Chip key={id} colors={colors} label={label} active={filter === id} onPress={() => setFilter(id)} />
                  ))}
                </View>
              ) : null}
            </View>
          ) : null
        }
        ListEmptyComponent={<Note colors={colors}>{words.empty}</Note>}
      />
    </View>
  );
}
