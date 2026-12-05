import React from 'react';
import { Button, Card, Message, Popconfirm, Spin, Typography } from '@arco-design/web-react';
import { Delete } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import useSWR from 'swr';

export const TRUSTED_CERTS_SWR_KEY = 'workbarn.browserTrustedCertificates';

type TrustedCertificate = { host: string; fingerprint: string; issuer?: string; addedAt: number };

const call = async <T,>(op: string, payload: Record<string, unknown> = {}): Promise<T> => {
  if (!window.workbarnAPI) throw new Error('Workbarn desktop API unavailable.');
  return (await window.workbarnAPI.request('browser', { op, ...payload })) as T;
};

const loadCertificates = async (): Promise<TrustedCertificate[]> =>
  (await call<{ entries: TrustedCertificate[] }>('cert.list')).entries;

/** `sha256/AbCd…` without the prefix: what the person compares with the device's own page. */
const fingerprintLabel = (fingerprint: string): string => fingerprint.replace(/^sha256\//i, '');

/**
 * The certificates of local network devices (firewall, router, NAS…) the user chose to open anyway. Removing one
 * makes the browser ask again the next time the device is opened.
 */
const TrustedCertificatesCard: React.FC = () => {
  const { t } = useTranslation();
  const { data, error, isLoading, mutate } = useSWR(TRUSTED_CERTS_SWR_KEY, loadCertificates);

  const forget = async (entry: TrustedCertificate): Promise<void> => {
    try {
      await call('cert.forget', { host: entry.host, fingerprint: entry.fingerprint });
      await mutate();
      Message.success(t('settings.vault.certs.forgotten'));
    } catch (cause) {
      Message.error(t('settings.vault.failed', { reason: (cause as Error).message }));
    }
  };

  if (error) return null;
  return (
    <Card title={<span data-testid='vault-certs-title'>{t('settings.vault.certs.title')}</span>}>
      <div className='flex flex-col gap-12px'>
        <Typography.Text type='secondary' className='text-12px'>
          {t('settings.vault.certs.hint')}
        </Typography.Text>
        {isLoading && <Spin />}
        {data && data.length === 0 && (
          <Typography.Text type='secondary' data-testid='vault-certs-empty'>
            {t('settings.vault.certs.empty')}
          </Typography.Text>
        )}
        {data && data.length > 0 && (
          <div className='flex flex-col'>
            {data.map((entry) => (
              <div
                key={`${entry.host}|${entry.fingerprint}`}
                data-testid={'vault-cert-' + entry.host}
                className='flex items-center gap-12px py-8px border-b border-solid border-[var(--color-border-2)] last:border-b-0'
              >
                <div className='flex flex-col min-w-0 flex-1'>
                  <Typography.Text bold className='truncate'>
                    {entry.host}
                  </Typography.Text>
                  <Typography.Text type='secondary' className='text-12px truncate' title={entry.fingerprint}>
                    {t('settings.vault.certs.fingerprint', { value: fingerprintLabel(entry.fingerprint) })}
                  </Typography.Text>
                </div>
                <Typography.Text type='secondary' className='text-12px shrink-0'>
                  {t('settings.vault.certs.added', { time: new Date(entry.addedAt).toLocaleString() })}
                </Typography.Text>
                <Popconfirm
                  title={t('settings.vault.certs.forgetConfirm')}
                  okText={t('settings.vault.certs.forget')}
                  okButtonProps={{ status: 'danger' }}
                  onOk={() => forget(entry)}
                >
                  <Button
                    type='text'
                    status='danger'
                    data-testid={'vault-cert-forget-' + entry.host}
                    aria-label={t('settings.vault.certs.forget')}
                    icon={<Delete />}
                  />
                </Popconfirm>
              </div>
            ))}
          </div>
        )}
      </div>
    </Card>
  );
};

export default TrustedCertificatesCard;
