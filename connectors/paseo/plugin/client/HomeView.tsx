import { useWorkspace, type PluginScreenProps, type PluginSidebarViewProps } from '@getpaseo/plugin/client';
import { useEffect } from 'react';
import { View } from 'react-native';
import { Modules } from './Modules';
import { enter, follow, fromParams, leave, toParams, usePage } from './page';

export const SCREEN = 'home';

// Kept across reloads of this plugin: it must never take the user out of a conversation later on.
const session = globalThis as { workbarnHomeOpened?: boolean };
/** Looking at a conversation clears its sign of news; so soon after, the app was opened for it (a tap on its notification). */
const JUST_SEEN_MS = 15_000;

/** In place of Paseo's list of all projects, in the side panel. */
export function homeView(openHome: () => void) {
  return function HomeView({ theme, layout, active, navigation }: PluginSidebarViewProps) {
    const inFront = useWorkspace(active.workspace ?? '');
    useEffect(() => {
      if (session.workbarnHomeOpened) return;
      session.workbarnHomeOpened = true;
      // The phone starts in the last conversation; the modules come first instead, unless there is news in that one.
      const since = inFront?.statusEnteredAt ? Date.now() - Date.parse(inFront.statusEnteredAt) : Infinity;
      const news = inFront && (inFront.indicator !== 'done' || since < JUST_SEEN_MS);
      if (layout.compact && !news) openHome();
      // Only what is in front at the start counts.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    const page = usePage();
    return (
      <Modules
        theme={theme}
        page={page}
        go={enter}
        back={leave}
        active={active.workspace}
        onOpen={(ref) => navigation.openWorkspace(ref)}
      />
    );
  };
}

/** The same as a page of its own: what the phone shows first. */
export function HomeScreen({ theme, params, openScreen, navigation }: PluginScreenProps) {
  const page = fromParams(params);
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <Modules
        theme={theme}
        page={page}
        go={(next) => openScreen({ screenId: SCREEN, params: toParams(next) })}
        active={null}
        onOpen={(ref) => {
          follow(page);
          navigation?.openWorkspace({ workspaceId: ref.id, serverId: ref.hostId });
        }}
      />
    </View>
  );
}
