import type { PluginTheme } from '@getpaseo/plugin';
import { Icon } from '@getpaseo/plugin/client/ui';
import type { ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';

export type Colors = PluginTheme['colors'];

/** Room at the end of a list: Paseo's own buttons lie over the bottom of the side panel. */
export const BELOW = 96;

const oneLine = { numberOfLines: 1, ellipsizeMode: 'tail' } as const;

/** A number that asks for attention. */
export function Badge({
  colors,
  value,
  tone = 'danger',
}: {
  colors: Colors;
  value: number;
  tone?: 'danger' | 'warning';
}) {
  if (!value) return null;
  const backgroundColor = tone === 'danger' ? colors.statusDanger : colors.statusWarning;
  return (
    <View
      style={{
        minWidth: 22,
        height: 22,
        paddingHorizontal: 6,
        borderRadius: 11,
        backgroundColor,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Text style={{ color: colors.surface0, fontSize: 12, fontWeight: '700' }}>{value > 99 ? '99+' : value}</Text>
    </View>
  );
}

type EntryProps = {
  colors: Colors;
  icon: string;
  title: string;
  hint?: string;
  hintColor?: string;
  badge?: ReactNode;
  large?: boolean;
  onPress(): void;
};

/** Leads one level deeper: a module, an account, an app, a project. */
export function Entry({ colors, icon, title, hint, hintColor, badge, large, onPress }: EntryProps) {
  const tile = large ? 40 : 34;
  return (
    <Pressable
      accessibilityRole='button'
      accessibilityLabel={hint ? `${title}, ${hint}` : title}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        minHeight: large ? 66 : 56,
        paddingHorizontal: 12,
        paddingVertical: 8,
        backgroundColor: pressed ? colors.surface2 : 'transparent',
      })}
    >
      <View
        style={{
          width: tile,
          height: tile,
          borderRadius: 10,
          backgroundColor: colors.surface2,
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Icon name={icon} size={large ? 21 : 18} color={colors.foreground} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text {...oneLine} style={{ color: colors.foreground, fontSize: large ? 17 : 15, fontWeight: '600' }}>
          {title}
        </Text>
        {hint ? (
          <Text {...oneLine} style={{ color: hintColor ?? colors.foregroundMuted, fontSize: 13 }}>
            {hint}
          </Text>
        ) : null}
      </View>
      {badge}
      <Icon name='ChevronRight' size={18} color={colors.foregroundMuted} />
    </Pressable>
  );
}

/** Entries of one kind in one frame, a line between them. */
export function Card({ colors, children }: { colors: Colors; children: ReactNode[] }) {
  const shown = children.filter(Boolean);
  if (!shown.length) return null;
  return (
    <View
      style={{
        borderRadius: 14,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        overflow: 'hidden',
      }}
    >
      {shown.map((child, index) => (
        <View key={index} style={index ? { borderTopWidth: 1, borderTopColor: colors.border } : undefined}>
          {child}
        </View>
      ))}
    </View>
  );
}

export function Heading({ colors, children }: { colors: Colors; children: string }) {
  return (
    <Text
      style={{ color: colors.foregroundMuted, fontSize: 13, fontWeight: '600', paddingHorizontal: 4, paddingTop: 6 }}
    >
      {children}
    </Text>
  );
}

export function Note({ colors, children }: { colors: Colors; children: string }) {
  return (
    <Text style={{ color: colors.foregroundMuted, fontSize: 14, lineHeight: 20, padding: 16, textAlign: 'center' }}>
      {children}
    </Text>
  );
}

type TopProps = {
  colors: Colors;
  title: string;
  hint?: string;
  onBack?: () => void;
  action?: { label: string; onPress(): void };
};

/** Back, where you are, and what can be started here. Without `onBack` the first two stand in Paseo's own bar already. */
export function Top({ colors, title, hint, onBack, action }: TopProps) {
  if (!onBack && !hint && !action) return null;
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        minHeight: 52,
        paddingHorizontal: 4,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
      }}
    >
      {onBack ? (
        <Pressable
          accessibilityRole='button'
          accessibilityLabel='返回'
          hitSlop={8}
          onPress={onBack}
          style={{ width: 40, height: 44, alignItems: 'center', justifyContent: 'center' }}
        >
          <Icon name='ChevronLeft' size={24} color={colors.foreground} />
        </Pressable>
      ) : null}
      <View style={{ flex: 1, minWidth: 0, paddingLeft: onBack ? 0 : 12 }}>
        {onBack ? (
          <Text {...oneLine} style={{ color: colors.foreground, fontSize: 17, fontWeight: '700' }}>
            {title}
          </Text>
        ) : null}
        {hint ? (
          <Text {...oneLine} style={{ color: colors.foregroundMuted, fontSize: onBack ? 12 : 13 }}>
            {hint}
          </Text>
        ) : null}
      </View>
      {action ? (
        <Pressable
          accessibilityRole='button'
          accessibilityLabel={action.label}
          onPress={action.onPress}
          style={({ pressed }) => ({
            flexDirection: 'row',
            alignItems: 'center',
            gap: 4,
            height: 36,
            paddingHorizontal: 12,
            marginRight: 8,
            borderRadius: 18,
            backgroundColor: colors.accent,
            opacity: pressed ? 0.7 : 1,
          })}
        >
          <Icon name='Plus' size={16} color={colors.accentForeground} />
          <Text style={{ color: colors.accentForeground, fontSize: 13, fontWeight: '600' }}>{action.label}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** One of several ways to look at a list. */
export function Chip({
  colors,
  label,
  active,
  onPress,
}: {
  colors: Colors;
  label: string;
  active: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole='button'
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={{
        height: 32,
        paddingHorizontal: 12,
        borderRadius: 16,
        justifyContent: 'center',
        borderWidth: 1,
        borderColor: active ? colors.foreground : colors.border,
        backgroundColor: active ? colors.foreground : 'transparent',
      }}
    >
      <Text style={{ color: active ? colors.surface0 : colors.foreground, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
}
