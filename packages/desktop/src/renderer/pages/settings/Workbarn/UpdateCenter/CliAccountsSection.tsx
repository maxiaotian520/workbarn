import React, { useRef, useState } from 'react';
import { Button, Checkbox, Input, Message, Modal, Space, Typography } from '@arco-design/web-react';
import { Delete, Login, Plus } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import useSWR, { mutate } from 'swr';
import { ipcBridge } from '@/common';
import type { CliEngine, CliUsage } from '@/common/platformTypes';
import { cliAccounts, nextAccountName, type CliAccount } from '@/renderer/components/workspace/cliAccounts/cliAccounts';
import { MANAGED_AGENTS_SWR_KEY, fetchManagedAgents } from '@/renderer/utils/model/agentTypes';

type RenderUsage = (usage: CliUsage, title: string, actions: React.ReactNode) => React.ReactNode;

const request = (action: 'accountPrepare' | 'accountLogin' | 'accountRemove' | 'accountUsage', payload: object) =>
  window.workbarnAPI ? window.workbarnAPI.request(action, payload as Record<string, unknown>) : Promise.reject();

/** Refresh every list an account change shows up in: agents, assistant pickers and team members. */
const refreshCatalog = (): Promise<unknown> => Promise.all([mutate(MANAGED_AGENTS_SWR_KEY), mutate('assistants.list')]);

function AccountCard({
  account,
  refreshKey,
  pollMs,
  renderUsage,
  onRemoved,
}: {
  account: CliAccount & { dir: string };
  refreshKey: number;
  pollMs?: number;
  renderUsage: RenderUsage;
  onRemoved: () => void;
}): React.ReactElement {
  const { t } = useTranslation();
  /** The press of "refresh" the CLI was last asked for: reads after it only pick up what is known. */
  const askedFor = useRef(0);
  const { data } = useSWR(
    ['workbarn.accountUsage', account.dir, refreshKey],
    () => {
      const force = refreshKey > askedFor.current;
      askedFor.current = refreshKey;
      return request('accountUsage', { engine: account.engine, dir: account.dir, force });
    },
    { refreshInterval: pollMs, keepPreviousData: true }
  );
  const login = (): void => {
    void request('accountLogin', { engine: account.engine, dir: account.dir })
      .then(() => Message.info(t('update.workbarn.accountLoginOpened')))
      .catch((error: Error) => Message.error(t('update.workbarn.accountActionFailed', { error: error?.message })));
  };
  const remove = (): void => {
    Modal.confirm({
      title: t('update.workbarn.accountRemoveTitle', { name: account.name }),
      content: t('update.workbarn.accountRemoveContent'),
      okButtonProps: { status: 'danger' },
      onOk: async () => {
        try {
          await ipcBridge.acpConversation.deleteCustomAgent.invoke({ id: account.agentId });
          await request('accountRemove', { dir: account.dir });
          await refreshCatalog();
          onRemoved();
        } catch (error) {
          Message.error(t('update.workbarn.accountActionFailed', { error: (error as Error)?.message }));
        }
      },
    });
  };
  const actions = (
    <Space size={4}>
      <Button size='mini' icon={<Login />} onClick={login} data-testid={'account-login-' + account.agentId}>
        {t('update.workbarn.accountLogin')}
      </Button>
      <Button
        size='mini'
        status='danger'
        icon={<Delete />}
        onClick={remove}
        data-testid={'account-remove-' + account.agentId}
      />
    </Space>
  );
  const usage = (data as CliUsage | undefined) ?? {
    engine: account.engine,
    loggedIn: false,
    email: null,
    plan: null,
    method: null,
    organization: null,
    windows: [],
    credits: null,
    error: null,
    checkedAt: new Date().toISOString(),
  };
  return <div data-testid={'account-card-' + account.agentId}>{renderUsage(usage, account.name, actions)}</div>;
}

/**
 * Extra logins of each CLI. An account is a Workbarn agent bound to that CLI with its own config
 * folder, so it appears as a member everywhere; the user signs in once in the terminal that opens.
 */
export default function CliAccountsSection({
  engine,
  title,
  refreshKey,
  pollMs,
  renderUsage,
}: {
  engine: CliEngine;
  title: string;
  /** Bumped by the page's refresh button: every account is asked again, once. */
  refreshKey: number;
  /** How often to pick up what was read in the background. */
  pollMs?: number;
  renderUsage: RenderUsage;
}): React.ReactElement {
  const { t } = useTranslation();
  const { data: agents } = useSWR(MANAGED_AGENTS_SWR_KEY, fetchManagedAgents);
  const accounts = cliAccounts(agents ?? []);
  const extras = accounts.filter(
    (account): account is CliAccount & { dir: string } => account.engine === engine && account.dir !== null
  );
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  /** Off by default: the rules file is sent to the provider under the other account. */
  const [shareInstructions, setShareInstructions] = useState(false);
  const openAdd = (): void => {
    setName(nextAccountName(accounts, engine, title));
    setShareInstructions(false);
    setAdding(true);
  };
  const add = async (): Promise<void> => {
    setBusy(true);
    let dir: string | undefined;
    try {
      const prepared = (await request('accountPrepare', { engine, shareInstructions })) as {
        dir: string;
        envName: string;
      };
      dir = prepared.dir;
      await ipcBridge.acpConversation.createCustomAgent.invoke({
        name: name.trim(),
        command: engine,
        env: [{ name: prepared.envName, value: prepared.dir }],
        advanced: { native_backend: engine },
      });
      await refreshCatalog();
      await request('accountLogin', { engine, dir });
      Message.info(t('update.workbarn.accountLoginOpened'));
      setAdding(false);
    } catch (error) {
      if (dir) void request('accountRemove', { dir }).catch((): undefined => undefined);
      Message.error(t('update.workbarn.accountActionFailed', { error: (error as Error)?.message }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className='flex flex-col gap-12px' data-testid={'accounts-' + engine}>
      <div className='flex items-center justify-between gap-12px'>
        <Typography.Text type='secondary'>{t('update.workbarn.accountHint', { name: title })}</Typography.Text>
        <Button size='small' icon={<Plus />} onClick={openAdd} data-testid={'account-add-' + engine}>
          {t('update.workbarn.accountAdd')}
        </Button>
      </div>
      {extras.map((account) => (
        <AccountCard
          key={account.agentId}
          account={account}
          refreshKey={refreshKey}
          pollMs={pollMs}
          renderUsage={renderUsage}
          onRemoved={() => Message.success(t('update.workbarn.accountRemoved', { name: account.name }))}
        />
      ))}
      <Modal
        title={t('update.workbarn.accountAddTitle', { name: title })}
        visible={adding}
        onCancel={() => setAdding(false)}
        onOk={() => void add()}
        okText={t('update.workbarn.accountAddConfirm')}
        cancelText={t('common.cancel')}
        okButtonProps={{ disabled: !name.trim() }}
        confirmLoading={busy}
        unmountOnExit
      >
        <Space direction='vertical' className='w-full'>
          <Typography.Text type='secondary'>{t('update.workbarn.accountAddHint')}</Typography.Text>
          <Input value={name} onChange={setName} data-testid='account-name' />
          <Checkbox checked={shareInstructions} onChange={setShareInstructions} data-testid='account-share-rules'>
            {t('update.workbarn.accountShareRules', { file: engine === 'claude' ? 'CLAUDE.md' : 'AGENTS.md' })}
          </Checkbox>
          <Typography.Text type='secondary' className='text-12px'>
            {t('update.workbarn.accountShareRulesHint')}
          </Typography.Text>
        </Space>
      </Modal>
    </div>
  );
}
