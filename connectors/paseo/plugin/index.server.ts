import type { PluginServerContext } from '@getpaseo/plugin/server';
import { readHome } from './server/home';
import { homeRpc } from './shared/home';

export default function contribute(server: PluginServerContext) {
  server.handle(homeRpc, readHome);
  return () => {};
}
