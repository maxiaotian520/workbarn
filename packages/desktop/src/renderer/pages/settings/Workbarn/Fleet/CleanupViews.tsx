import React from 'react';
import { Alert, Tag, Typography } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import {
  cleanupNoticePreview,
  formatBytes,
  type CleanupPlan,
  type CleanupResult,
  type DiskScan,
} from '@/common/fleet/viewModel';
import styles from './Fleet.module.css';

const TIER_COLOR = ['green', 'blue', 'orangered', 'red'];

/** Category label, falling back to the raw id for categories the UI does not know. */
function useCategoryLabel(): (id: string) => string {
  const { t } = useTranslation();
  return (id: string) => t(`fleet.cleanup.cat.${id}`, { defaultValue: id });
}

/** What a disk_cleanup will do (rules.md §15.4): categories with real sizes
 *  from the latest disk_scan, each listed file, "cannot be undone", "no
 *  restore point", the protection count and the employee-notice preview. */
export function CleanupDetails({ plan, scanAt }: { plan: CleanupPlan; scanAt?: number }): React.ReactElement {
  const { t } = useTranslation();
  const label = useCategoryLabel();
  const size = (b: number | null): string => (b === null ? t('fleet.cleanup.unknownSize') : formatBytes(b));
  return (
    <div data-testid='fleet-cleanup-details'>
      <Alert type='error' content={t('fleet.cleanup.cannotUndo')} style={{ marginBottom: 8 }} />
      <Alert type='warning' content={t('fleet.cleanup.noRestorePoint')} style={{ marginBottom: 12 }} />
      {plan.categories.length > 0 && (
        <>
          <Typography.Text bold>{t('fleet.cleanup.categories')}</Typography.Text>
          <table className={styles.table}>
            <tbody>
              {plan.categories.map((c) => (
                <tr key={c.id}>
                  <td>{label(c.id)}</td>
                  <td>
                    <Tag size='small' color={TIER_COLOR[c.tier] ?? 'red'}>
                      {t(`fleet.tier.t${Math.min(3, Math.max(0, c.tier))}`)}
                    </Tag>
                  </td>
                  <td className={styles.num}>{size(c.bytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {plan.files.length > 0 && (
        <>
          <Typography.Text bold>{t('fleet.cleanup.files', { n: plan.files.length })}</Typography.Text>
          <table className={styles.table}>
            <tbody>
              {plan.files.map((f) => (
                <tr key={f.path}>
                  <td className={styles.mono}>{f.path}</td>
                  <td className={styles.num}>{size(f.bytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      <Typography.Paragraph style={{ marginTop: 8 }}>
        <b>{t('fleet.cleanup.estimated')}:</b> {size(plan.estimatedBytes)}{' '}
        <Typography.Text type='secondary'>
          {plan.hasScan && scanAt
            ? t('fleet.cleanup.fromScan', { time: new Date(scanAt).toLocaleString() })
            : t('fleet.cleanup.noScan')}
        </Typography.Text>
      </Typography.Paragraph>
      <Typography.Paragraph>
        <b>{t('fleet.cleanup.protection')}:</b> {t('fleet.cleanup.protectedCount', { n: plan.protectedCount })}
      </Typography.Paragraph>
      <Typography.Text bold>{t('fleet.cleanup.noticePreview')}</Typography.Text>
      <pre className={styles.pre}>{cleanupNoticePreview(plan)}</pre>
    </div>
  );
}

/** Compact rendering of a disk_scan result. */
export function DiskScanView({ scan }: { scan: DiskScan }): React.ReactElement {
  const { t } = useTranslation();
  const label = useCategoryLabel();
  return (
    <div className={styles.resultBox}>
      {scan.truncated && <Tag color='orange'>{t('fleet.scan.truncated')}</Tag>}
      <Typography.Text bold>{t('fleet.scan.volumes')}</Typography.Text>
      <table className={styles.table}>
        <tbody>
          {scan.volumes.map((v) => (
            <tr key={v.drive}>
              <td>{v.drive}</td>
              <td className={styles.num}>
                {t('fleet.scan.freeOf', { free: formatBytes(v.freeBytes), size: formatBytes(v.sizeBytes) })}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <Typography.Text bold>{t('fleet.scan.categories')}</Typography.Text>
      <table className={styles.table}>
        <tbody>
          {scan.categories.map((c) => (
            <tr key={c.id}>
              <td>{label(c.id)}</td>
              <td className={styles.num}>{formatBytes(c.bytes)}</td>
            </tr>
          ))}
          {scan.special
            .filter((s) => s.bytes > 0 && !(s.id === 'hiberfil' && scan.categories.some((c) => c.id === 'hibernation')))
            .map((s) => (
              <tr key={s.id}>
                <td className={styles.mono}>{s.path}</td>
                <td className={styles.num}>{formatBytes(s.bytes)}</td>
              </tr>
            ))}
        </tbody>
      </table>
      {scan.largeFiles.length > 0 && (
        <>
          <Typography.Text bold>{t('fleet.scan.largeFiles')}</Typography.Text>
          <table className={styles.table}>
            <tbody>
              {scan.largeFiles.slice(0, 10).map((f) => (
                <tr key={f.path}>
                  <td className={styles.mono}>
                    {f.path} {f.protected && <Tag size='small'>{t('fleet.scan.protected')}</Tag>}
                  </td>
                  <td className={styles.num}>{formatBytes(f.bytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

/** Compact rendering of a disk_cleanup result. */
export function CleanupResultView({ result }: { result: CleanupResult }): React.ReactElement {
  const { t } = useTranslation();
  const label = useCategoryLabel();
  return (
    <div className={styles.resultBox}>
      <Typography.Paragraph>
        <b>{t('fleet.cleanupResult.freed')}:</b> {formatBytes(result.freedBytes)} ({formatBytes(result.freeBefore)} →{' '}
        {formatBytes(result.freeAfter)}){' '}
        {result.incomplete && <Tag color='orange'>{t('fleet.cleanupResult.incomplete')}</Tag>}
      </Typography.Paragraph>
      <table className={styles.table}>
        <tbody>
          {result.categories.map((c) => (
            <tr key={c.id}>
              <td>{label(c.id)}</td>
              <td className={styles.num}>{formatBytes(c.freedBytes)}</td>
              <td className={styles.num}>
                {t('fleet.cleanupResult.counts', { deleted: c.deleted, skipped: c.skipped })}
              </td>
            </tr>
          ))}
          {result.files.map((f) => (
            <tr key={f.path}>
              <td className={styles.mono}>{f.path}</td>
              <td colSpan={2}>
                {f.ok ? t('fleet.cleanupResult.fileOk') : (f.error ?? t('fleet.cleanupResult.fileFailed'))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {result.hibernation && result.hibernation !== 'not-requested' && (
        <Typography.Text type='secondary'>
          {t('fleet.cleanupResult.hibernation', { state: result.hibernation })}
        </Typography.Text>
      )}
    </div>
  );
}
