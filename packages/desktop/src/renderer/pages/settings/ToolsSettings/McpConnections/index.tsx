import { Button, Modal, Spin, type Message } from '@arco-design/web-react';
import { Refresh } from '@icon-park/react';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { mcpService } from '@/common/adapter/ipcBridge';
import { BUILTIN_IMAGE_GEN_ID, BUILTIN_IMAGE_GEN_NAME, type IMcpServer } from '@/common/config/storage';
import TalkToButlerButton from '@/renderer/components/base/TalkToButlerButton';
import { useMcpConnection, useMcpModal, useMcpOAuth, useMcpServerCRUD } from '@/renderer/hooks/mcp';
import type { McpOAuthStatus } from '@/renderer/hooks/mcp/useMcpOAuth';
import AddMcpServerModal from '../../components/AddMcpServerModal';
import McpServerItem from '../McpServerItem';
import McpConnectionCard, { type McpCardStatus } from './McpConnectionCard';
import PresetConnectModal from './PresetConnectModal';
import { MCP_PRESETS, buildPresetTransport, matchPreset, transportTarget, type McpPreset } from './presets';
import styles from './McpConnections.module.css';

type MessageInstance = ReturnType<typeof Message.useMessage>[0];
type ServerDraft = Omit<IMcpServer, 'id' | 'created_at' | 'updated_at'>;

type DetectedServer = IMcpServer & { importable: boolean; import_skip_reason?: string };
type DetectedGroup = { source: string; servers: DetectedServer[] };

/** A connection owned by an agent CLI (Claude Code, Codex, ...), shown read-only. */
export type CliConnection = {
  key: string;
  name: string;
  source: string;
  viaAccount: boolean;
  status: McpCardStatus;
  reason?: string;
  server: DetectedServer;
};

type McpConnectionsProps = {
  message: MessageInstance;
  mcpServers: IMcpServer[];
  extensionMcpServers: IMcpServer[];
  setMcpServers: React.Dispatch<React.SetStateAction<IMcpServer[]>>;
  saveMcpServers: (serversOrUpdater: IMcpServer[] | ((prev: IMcpServer[]) => IMcpServer[])) => Promise<void>;
};

const SOURCE_LABELS: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  qwen: 'Qwen Code',
  codebuddy: 'CodeBuddy',
  opencode: 'OpenCode',
  nanobot: 'Nanobot',
};

const ACCOUNT_PREFIX = 'claude.ai ';

const isVisibleServer = (server: IMcpServer) =>
  !(server.builtin === true && (server.id === BUILTIN_IMAGE_GEN_ID || server.name === BUILTIN_IMAGE_GEN_NAME));

const detectedStatus = (server: DetectedServer): McpCardStatus => {
  if (server.importable) return 'connected';
  const reason = (server.import_skip_reason ?? '').toLowerCase();
  if (reason.includes('auth')) return 'attention';
  if (reason.includes('fail') || reason.includes('error')) return 'failed';
  return 'unknown';
};

/**
 * Flatten detected CLI servers into cards. Plugin-scoped entries are counted but not shown
 * (they are managed by Claude Code plugins); names already configured in Workbarn are skipped.
 */
export const toCliConnections = (
  groups: DetectedGroup[],
  ownNames: Set<string>
): { connections: CliConnection[]; pluginCount: number } => {
  let pluginCount = 0;
  const connections: CliConnection[] = [];
  for (const group of groups) {
    for (const server of group.servers) {
      if (server.name.startsWith('plugin:')) {
        pluginCount += 1;
        continue;
      }
      if (ownNames.has(server.name.trim().toLowerCase())) continue;
      const viaAccount = server.name.startsWith(ACCOUNT_PREFIX);
      connections.push({
        key: `${group.source}:${server.name}`,
        name: viaAccount ? server.name.slice(ACCOUNT_PREFIX.length) : server.name,
        source: group.source,
        viaAccount,
        status: detectedStatus(server),
        reason: server.import_skip_reason,
        server,
      });
    }
  }
  return { connections, pluginCount };
};

const ownStatus = (server: IMcpServer, oauth?: McpOAuthStatus, testing?: boolean): McpCardStatus => {
  if (testing || server.last_test_status === 'testing') return 'unknown';
  if (server.last_test_status === 'error') return 'failed';
  if (oauth?.needsLogin) return 'attention';
  if (server.last_test_status === 'connected' || oauth?.isAuthenticated) return 'connected';
  return 'unknown';
};

const presetOriginalJson = (name: string, transport: IMcpServer['transport']): string => {
  const config =
    transport.type === 'stdio'
      ? { command: transport.command, args: transport.args ?? [] }
      : { type: transport.type, url: transport.url, ...(transport.headers ? { headers: transport.headers } : {}) };
  return JSON.stringify({ mcpServers: { [name]: config } }, null, 2);
};

/** "MCP connections" gallery: what is connected (here or in the CLIs) and what can be added. */
const McpConnections: React.FC<McpConnectionsProps> = ({
  message,
  mcpServers,
  extensionMcpServers,
  setMcpServers,
  saveMcpServers,
}) => {
  const { t } = useTranslation();
  const { oauthStatus, loggingIn, checkOAuthStatus, markLoginRequired, clearLoginRequired, login } = useMcpOAuth();
  const handleAuthRequired = React.useCallback(
    (server: IMcpServer) => markLoginRequired(server.id),
    [markLoginRequired]
  );
  const handleAuthResolved = React.useCallback(
    (server: IMcpServer) => clearLoginRequired(server.id),
    [clearLoginRequired]
  );
  const { testingServers, handleTestMcpConnection, handleTestMcpConnections } = useMcpConnection(
    setMcpServers,
    message,
    handleAuthRequired,
    handleAuthResolved
  );
  const {
    showMcpModal,
    editingMcpServer,
    deleteConfirmVisible,
    serverToDelete,
    showAddMcpModal,
    showEditMcpModal,
    hideMcpModal,
    showDeleteConfirm,
    hideDeleteConfirm,
  } = useMcpModal();
  const { handleAddMcpServer, handleBatchImportMcpServers, handleEditMcpServer, handleDeleteMcpServer } =
    useMcpServerCRUD(saveMcpServers);

  const [importMode, setImportMode] = React.useState<'json' | 'oneclick'>('json');
  const [detected, setDetected] = React.useState<DetectedGroup[]>([]);
  const [scanning, setScanning] = React.useState(false);
  const [activePreset, setActivePreset] = React.useState<McpPreset | null>(null);
  const [detailId, setDetailId] = React.useState<string | null>(null);
  const [cliDetail, setCliDetail] = React.useState<CliConnection | null>(null);

  const ownServers = React.useMemo(
    () => [...mcpServers.filter(isVisibleServer), ...extensionMcpServers],
    [mcpServers, extensionMcpServers]
  );
  const extensionIds = React.useMemo(() => new Set(extensionMcpServers.map((s) => s.id)), [extensionMcpServers]);
  const detailServer = ownServers.find((server) => server.id === detailId) ?? null;

  const scan = React.useCallback(async () => {
    setScanning(true);
    try {
      setDetected(await mcpService.getAgentMcpConfigs.invoke());
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setScanning(false);
    }
  }, [message]);

  React.useEffect(() => {
    void scan();
  }, [scan]);

  React.useEffect(() => {
    mcpServers
      .filter(
        (s) => s.transport.type === 'http' || s.transport.type === 'sse' || s.transport.type === 'streamable_http'
      )
      .forEach((server) => void checkOAuthStatus(server));
  }, [mcpServers, checkOAuthStatus]);

  const { connections: cliConnections, pluginCount } = React.useMemo(
    () => toCliConnections(detected, new Set(ownServers.map((s) => s.name.trim().toLowerCase()))),
    [detected, ownServers]
  );

  const connectedPresetIds = React.useMemo(() => {
    const ids = new Set<string>();
    ownServers.forEach((s) => {
      const preset = matchPreset(s.name, s.transport);
      if (preset) ids.add(preset.id);
    });
    cliConnections.forEach((c) => {
      const preset = matchPreset(c.server.name, c.server.transport);
      if (preset) ids.add(preset.id);
    });
    return ids;
  }, [ownServers, cliConnections]);
  const availablePresets = MCP_PRESETS.filter((preset) => !connectedPresetIds.has(preset.id));

  const addServer = React.useCallback(
    async (draft: ServerDraft) => {
      const added = await handleAddMcpServer(draft);
      if (added) void handleTestMcpConnection(added, { notify: false });
      return added;
    },
    [handleAddMcpServer, handleTestMcpConnection]
  );

  const handleAddPreset = React.useCallback(
    async (preset: McpPreset, value: string) => {
      const transport = buildPresetTransport(preset, value);
      const added = await addServer({
        name: preset.id,
        description: preset.name,
        enabled: true,
        transport,
        original_json: presetOriginalJson(preset.id, transport),
      });
      if (added) {
        message.success(t('mcp.connections.added', { name: preset.name }));
        setActivePreset(null);
      }
    },
    [addServer, message, t]
  );

  const handleOAuthLogin = React.useCallback(
    async (server: IMcpServer) => {
      const result = await login(server);
      if (result.success) {
        message.success(`${server.name}: ${t('settings.mcpOAuthLoginSuccess')}`);
        void handleTestMcpConnection(server);
        return;
      }
      message.error(`${server.name}: ${result.error || t('settings.mcpOAuthLoginFailed')}`);
    },
    [handleTestMcpConnection, login, message, t]
  );

  const statusText = (status: McpCardStatus): string => t(`mcp.connections.status.${status}`);
  const connectedCount = ownServers.length + cliConnections.length;

  return (
    <div className='flex flex-col gap-20px'>
      <div className='flex items-center justify-between gap-8px'>
        <div className='text-13px text-t-secondary'>{t('mcp.connections.intro')}</div>
        <div className='flex items-center gap-8px flex-none'>
          <Button
            icon={<Refresh theme='outline' size='14' />}
            loading={scanning}
            onClick={() => void scan()}
            data-testid='mcp-connections-refresh'
          >
            {t('mcp.connections.refresh')}
          </Button>
          <TalkToButlerButton
            label={t('mcp.connections.addCustom')}
            chatLabel={t('settings.talkToButler.addViaChat', { defaultValue: 'Add via chat' })}
            prompt={t('settings.talkToButler.prompt.addMcp', { defaultValue: 'Help me set up an MCP server.' })}
            extraActions={[
              {
                key: 'json',
                label: t('settings.mcpImportFromJSON'),
                onClick: () => {
                  setImportMode('json');
                  showAddMcpModal();
                },
              },
              {
                key: 'oneclick',
                label: t('settings.mcpOneKeyImport'),
                onClick: () => {
                  setImportMode('oneclick');
                  showAddMcpModal();
                },
              },
            ]}
          />
        </div>
      </div>

      <section className='flex flex-col gap-10px'>
        <div className='text-14px font-medium text-t-primary'>
          {t('mcp.connections.connected', { count: connectedCount })}
        </div>
        <div className={styles.grid} data-testid='mcp-connected-grid'>
          {ownServers.map((server) => {
            const preset = matchPreset(server.name, server.transport);
            const status = ownStatus(server, oauthStatus[server.id], testingServers[server.id]);
            return (
              <McpConnectionCard
                key={server.id}
                name={preset?.name ?? server.name}
                logo={preset?.logo}
                glyph={preset?.glyph}
                detail={
                  server.builtin
                    ? t('mcp.connections.sourceBuiltin')
                    : extensionIds.has(server.id)
                      ? t('mcp.connections.sourceExtension')
                      : t('mcp.connections.sourceWorkbarn')
                }
                tags={[server.transport.type === 'stdio' ? t('mcp.connections.local') : t('mcp.connections.remote')]}
                status={status}
                statusText={statusText(status)}
                onClick={() => setDetailId(server.id)}
              />
            );
          })}
          {cliConnections.map((connection) => {
            const preset = matchPreset(connection.server.name, connection.server.transport);
            return (
              <McpConnectionCard
                key={connection.key}
                name={preset?.name ?? connection.name}
                logo={preset?.logo}
                glyph={preset?.glyph}
                detail={
                  connection.viaAccount
                    ? t('mcp.connections.sourceAccount')
                    : t('mcp.connections.sourceCli', { cli: SOURCE_LABELS[connection.source] ?? connection.source })
                }
                status={connection.status}
                statusText={connection.reason || statusText(connection.status)}
                onClick={() => setCliDetail(connection)}
              />
            );
          })}
        </div>
        {scanning && cliConnections.length === 0 ? (
          <div className='flex items-center gap-8px text-12px text-t-secondary'>
            <Spin size={14} />
            {t('mcp.connections.scanning')}
          </div>
        ) : null}
        {pluginCount > 0 ? (
          <div className='text-12px text-t-secondary'>{t('mcp.connections.pluginNote', { count: pluginCount })}</div>
        ) : null}
      </section>

      {availablePresets.length > 0 ? (
        <section className='flex flex-col gap-10px'>
          <div className='text-14px font-medium text-t-primary'>{t('mcp.connections.available')}</div>
          <div className={styles.grid} data-testid='mcp-available-grid'>
            {availablePresets.map((preset) => (
              <McpConnectionCard
                key={preset.id}
                name={preset.name}
                logo={preset.logo}
                glyph={preset.glyph}
                detail={t(`mcp.connections.presets.${preset.id.replace(/-(\w)/g, (_m, c: string) => c.toUpperCase())}`)}
                muted
                onClick={() => setActivePreset(preset)}
                data-testid={`mcp-preset-${preset.id}`}
              />
            ))}
          </div>
        </section>
      ) : null}

      <PresetConnectModal
        preset={activePreset}
        onCancel={() => setActivePreset(null)}
        onAdd={handleAddPreset}
        onRefresh={() => void scan()}
      />

      <Modal
        visible={Boolean(detailServer)}
        title={detailServer?.name}
        footer={null}
        onCancel={() => setDetailId(null)}
        style={{ width: 640 }}
        unmountOnExit
      >
        {detailServer ? (
          <McpServerItem
            server={detailServer}
            isCollapsed
            isTestingConnection={testingServers[detailServer.id] || false}
            oauthStatus={oauthStatus[detailServer.id]}
            isLoggingIn={loggingIn[detailServer.id]}
            isReadOnly={extensionIds.has(detailServer.id)}
            onToggleCollapse={() => {}}
            onTestConnection={handleTestMcpConnection}
            onEditServer={(server) => {
              setDetailId(null);
              showEditMcpModal(server);
            }}
            onDeleteServer={(id) => {
              setDetailId(null);
              showDeleteConfirm(id);
            }}
            onOAuthLogin={handleOAuthLogin}
          />
        ) : null}
      </Modal>

      <Modal
        visible={Boolean(cliDetail)}
        title={cliDetail?.name}
        onCancel={() => setCliDetail(null)}
        footer={<Button onClick={() => setCliDetail(null)}>{t('common.close')}</Button>}
        unmountOnExit
      >
        {cliDetail ? (
          <div className='flex flex-col gap-8px text-13px text-t-primary'>
            <div>
              {cliDetail.viaAccount
                ? t('mcp.connections.cliManagedAccount')
                : t('mcp.connections.cliManaged', { cli: SOURCE_LABELS[cliDetail.source] ?? cliDetail.source })}
            </div>
            <div className='text-12px text-t-secondary break-all'>{transportTarget(cliDetail.server.transport)}</div>
            <div className='text-12px text-t-secondary'>{cliDetail.reason || statusText(cliDetail.status)}</div>
          </div>
        ) : null}
      </Modal>

      <AddMcpServerModal
        visible={showMcpModal}
        server={editingMcpServer}
        existingServerNames={mcpServers.map((server) => server.name)}
        onCancel={hideMcpModal}
        onSubmit={
          editingMcpServer
            ? async (draft) => {
                const updated = await handleEditMcpServer(editingMcpServer, draft);
                if (updated) void handleTestMcpConnection(updated, { notify: false });
              }
            : async (draft) => {
                await addServer(draft);
              }
        }
        onBatchImport={async (drafts) => {
          const imported = await handleBatchImportMcpServers(drafts);
          if (imported.length > 0) await handleTestMcpConnections(imported, { concurrency: 4, notify: false });
          void scan();
          return imported;
        }}
        importMode={importMode}
      />

      <Modal
        title={t('settings.mcpDeleteServer')}
        visible={deleteConfirmVisible}
        onCancel={hideDeleteConfirm}
        onOk={async () => {
          if (!serverToDelete) return;
          hideDeleteConfirm();
          await handleDeleteMcpServer(serverToDelete);
        }}
        okButtonProps={{ status: 'danger' }}
        okText={t('common.confirm')}
        cancelText={t('common.cancel')}
      >
        <p>{t('settings.mcpDeleteConfirm')}</p>
      </Modal>
    </div>
  );
};

export default McpConnections;
