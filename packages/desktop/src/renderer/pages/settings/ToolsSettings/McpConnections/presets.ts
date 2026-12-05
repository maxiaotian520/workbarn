import type { IMcpServerTransport } from '@/common/config/storage';
import AtlassianLogo from '@/renderer/assets/mcp-logos/atlassian.svg';
import FigmaLogo from '@/renderer/assets/mcp-logos/figma.svg';
import GithubLogo from '@/renderer/assets/mcp-logos/github.svg';
import GmailLogo from '@/renderer/assets/mcp-logos/gmail.svg';
import GoogleCalendarLogo from '@/renderer/assets/mcp-logos/googlecalendar.svg';
import GoogleDriveLogo from '@/renderer/assets/mcp-logos/googledrive.svg';
import LinearLogo from '@/renderer/assets/mcp-logos/linear.svg';
import NotionLogo from '@/renderer/assets/mcp-logos/notion.svg';
import SentryLogo from '@/renderer/assets/mcp-logos/sentry.svg';
import SlackLogo from '@/renderer/assets/channel-logos/slack.svg';

/**
 * How a preset gets connected:
 * - `account`: the app signs in with OAuth. The CLI must own the login, so we guide the
 *   user to connect it in their Claude account (or via the CLI) instead of storing it here.
 * - `none`: no credentials needed; one click adds it to Workbarn.
 * - `token`: needs an access token that becomes an Authorization header.
 * - `path`: needs a local folder path appended to the command.
 */
export type McpPresetSetup = 'account' | 'none' | 'token' | 'path';

/** Fallback icon-park glyph for presets without a brand logo. */
export type McpPresetGlyph = 'browser' | 'book' | 'folder' | 'thinking' | 'plug';

export type McpPreset = {
  id: string;
  name: string;
  logo?: string;
  glyph?: McpPresetGlyph;
  setup: McpPresetSetup;
  /** Remote URL (account/token/none http presets) or stdio command for local presets. */
  transport: IMcpServerTransport;
  /** Only connectable through the Claude account connector directory (no public CLI setup). */
  connectorOnly?: boolean;
  /** Lower-case fragments matched against detected server names and URLs. */
  matchers: string[];
};

export const CLAUDE_CONNECTORS_URL = 'https://claude.ai/settings/connectors';

const http = (url: string): IMcpServerTransport => ({ type: 'http', url });

export const MCP_PRESETS: McpPreset[] = [
  {
    id: 'figma',
    name: 'Figma',
    logo: FigmaLogo,
    setup: 'account',
    transport: http('https://mcp.figma.com/mcp'),
    matchers: ['figma'],
  },
  {
    id: 'notion',
    name: 'Notion',
    logo: NotionLogo,
    setup: 'account',
    transport: http('https://mcp.notion.com/mcp'),
    matchers: ['notion'],
  },
  {
    id: 'linear',
    name: 'Linear',
    logo: LinearLogo,
    setup: 'account',
    transport: http('https://mcp.linear.app/mcp'),
    matchers: ['linear'],
  },
  {
    id: 'slack',
    name: 'Slack',
    logo: SlackLogo,
    setup: 'account',
    transport: http('https://mcp.slack.com/mcp'),
    matchers: ['slack'],
  },
  {
    id: 'atlassian',
    name: 'Atlassian',
    logo: AtlassianLogo,
    setup: 'account',
    transport: http('https://mcp.atlassian.com/v1/mcp'),
    matchers: ['atlassian', 'jira', 'confluence'],
  },
  {
    id: 'sentry',
    name: 'Sentry',
    logo: SentryLogo,
    setup: 'account',
    transport: http('https://mcp.sentry.dev/mcp'),
    matchers: ['sentry'],
  },
  {
    id: 'gmail',
    name: 'Gmail',
    logo: GmailLogo,
    setup: 'account',
    connectorOnly: true,
    transport: http('https://gmailmcp.googleapis.com/mcp/v1'),
    matchers: ['gmail'],
  },
  {
    id: 'google-drive',
    name: 'Google Drive',
    logo: GoogleDriveLogo,
    setup: 'account',
    connectorOnly: true,
    transport: http('https://drivemcp.googleapis.com/mcp/v1'),
    matchers: ['google drive', 'drivemcp'],
  },
  {
    id: 'google-calendar',
    name: 'Google Calendar',
    logo: GoogleCalendarLogo,
    setup: 'account',
    connectorOnly: true,
    transport: http('https://calendarmcp.googleapis.com/mcp/v1'),
    matchers: ['google calendar', 'calendarmcp'],
  },
  {
    id: 'github',
    name: 'GitHub',
    logo: GithubLogo,
    setup: 'token',
    transport: http('https://api.githubcopilot.com/mcp/'),
    matchers: ['github'],
  },
  {
    id: 'context7',
    name: 'Context7',
    glyph: 'book',
    setup: 'none',
    transport: http('https://mcp.context7.com/mcp'),
    matchers: ['context7'],
  },
  {
    id: 'playwright',
    name: 'Playwright',
    glyph: 'browser',
    setup: 'none',
    transport: { type: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp@latest'] },
    matchers: ['playwright'],
  },
  {
    id: 'filesystem',
    name: 'Filesystem',
    glyph: 'folder',
    setup: 'path',
    transport: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'] },
    matchers: ['filesystem', 'server-filesystem'],
  },
  {
    id: 'sequential-thinking',
    name: 'Sequential Thinking',
    glyph: 'thinking',
    setup: 'none',
    transport: {
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    },
    matchers: ['sequential-thinking', 'sequential thinking'],
  },
];

const transportTarget = (transport: IMcpServerTransport): string =>
  transport.type === 'stdio' ? [transport.command, ...(transport.args ?? [])].join(' ') : transport.url;

/** Find the preset a configured or detected server belongs to (by name or endpoint). */
export const matchPreset = (name: string, transport?: IMcpServerTransport): McpPreset | undefined => {
  const haystack = `${name} ${transport ? transportTarget(transport) : ''}`.toLowerCase();
  return MCP_PRESETS.find((preset) => preset.matchers.some((fragment) => haystack.includes(fragment)));
};

/** Build the stored transport for a preset from the values the user entered. */
export const buildPresetTransport = (preset: McpPreset, value: string): IMcpServerTransport => {
  const input = value.trim();
  if (preset.setup === 'token' && preset.transport.type === 'http') {
    return { ...preset.transport, headers: { Authorization: `Bearer ${input}` } };
  }
  if (preset.setup === 'path' && preset.transport.type === 'stdio') {
    return { ...preset.transport, args: [...(preset.transport.args ?? []), input] };
  }
  return preset.transport;
};

/** Shell commands that register an account preset directly in each CLI. */
export const presetCliCommands = (preset: McpPreset): { claude: string; codex: string } | null => {
  if (preset.connectorOnly || preset.transport.type !== 'http') return null;
  return {
    claude: `claude mcp add --transport http --scope user ${preset.id} ${preset.transport.url}`,
    codex: `codex mcp add ${preset.id} --url ${preset.transport.url} && codex mcp login ${preset.id}`,
  };
};

export { transportTarget };
