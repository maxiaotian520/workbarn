import type { PluginClientContext, PluginSidebarItemProps } from '@getpaseo/plugin/client';
import { SidebarFooterIcon } from '@getpaseo/plugin/client/ui';
import { HomeScreen, homeView, SCREEN } from './client/HomeView';
import { fromParams, titleOf } from './client/page';
import { words } from './client/words';

const VIEW = 'modules';

export default function contribute(client: PluginClientContext) {
  /** Changes between the modules and Paseo's own list. */
  function Switch(_props: PluginSidebarItemProps) {
    return (
      <SidebarFooterIcon
        icon='LayoutGrid'
        label={words.switchView}
        onPress={() => void client.sidebarView.toggle(VIEW)}
      />
    );
  }
  client.addScreen({ id: SCREEN, title: (params) => titleOf(fromParams(params)), Component: HomeScreen });
  const HomeView = homeView(() => client.openScreen({ screenId: SCREEN }));
  client.addSidebarView({ id: VIEW, title: 'Workbarn', description: words.about, Component: HomeView });
  client.addSidebarFooterIcon({ id: 'switch', title: words.switchView, Component: Switch });
  // Each start of the app begins with the modules.
  client.sidebarView.select(VIEW).catch((error: unknown) => console.error('workbarn-home', error));
  return () => {};
}
