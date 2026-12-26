import type { WorkspaceIndicator } from '@getpaseo/plugin';
import { useWorkspace, type WorkspaceRef } from '@getpaseo/plugin/client';
import { memo } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { Home } from '../shared/home';
import type { Colors } from './parts';
import { lastSaid, when, withoutMarks } from './places';
import { words } from './words';

type Props = { colors: Colors; workspace: WorkspaceRef; home: Home; active: boolean; onOpen(ref: WorkspaceRef): void };

const signOf = (colors: Colors, indicator: WorkspaceIndicator) =>
  ({
    needs_input: { color: colors.statusWarning, label: words.waiting },
    failed: { color: colors.statusDanger, label: '出错了' },
    running: { color: colors.accent, label: words.running },
    waiting: { color: colors.accent, label: '等后台任务' },
    attention: { color: colors.statusSuccess, label: '有新结果' },
    done: null,
  })[indicator];

/** One conversation, mail or chat. */
export const Talk = memo(function Talk({ colors, workspace, home, active, onOpen }: Props) {
  const row = useWorkspace(workspace);
  if (!row) return null;
  const known = home.rows[row.id];
  const title = known?.from || withoutMarks(row.title ?? row.name);
  const sign = signOf(colors, row.indicator);
  const strong = Boolean(known?.unread) || row.indicator === 'attention' || row.indicator === 'needs_input';
  return (
    <Pressable
      accessibilityRole='button'
      onPress={() => onOpen(workspace)}
      style={({ pressed }) => ({
        flexDirection: 'row',
        gap: 10,
        minHeight: 56,
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: pressed || active ? colors.surface2 : 'transparent',
      })}
    >
      <View
        style={{
          width: 8,
          height: 8,
          alignSelf: 'center',
          borderRadius: 4,
          backgroundColor: known?.unread ? colors.accent : (sign?.color ?? 'transparent'),
        }}
      />
      <View style={{ flex: 1, minWidth: 0, gap: 3, justifyContent: 'center' }}>
        <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 8 }}>
          <Text
            numberOfLines={known?.subject ? 1 : 2}
            style={{
              flex: 1,
              color: colors.foreground,
              fontSize: 15,
              lineHeight: 21,
              fontWeight: strong ? '700' : '500',
            }}
          >
            {title}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{when(lastSaid(row, home))}</Text>
        </View>
        {known?.subject ? (
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 13 }}>
            {known.subject}
          </Text>
        ) : null}
        {known?.awaiting || sign ? (
          <Text
            style={{ color: known?.awaiting ? colors.statusWarning : sign?.color, fontSize: 12, fontWeight: '600' }}
          >
            {known?.awaiting ? words.onlyAwaiting : sign?.label}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
});
