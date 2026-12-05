import React, { useEffect, useState } from 'react';
import { Alert, Button, Card, Typography } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import styles from './DesktopModules.module.css';

const instructionFiles = ['CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.md'];
type FilePreview = { path: string; text?: string; error?: string };

/** Explains the existing CLI memory scopes and previews only project-local instructions. */
export default function ProjectMemory({ root }: { root: string }): React.ReactElement {
  const { t } = useTranslation();
  const [files, setFiles] = useState<FilePreview[]>([]);
  const [preview, setPreview] = useState<FilePreview | null>(null);
  useEffect(() => {
    let disposed = false;
    setPreview(null);
    setFiles([]);
    void Promise.all(
      instructionFiles.map(async (path): Promise<FilePreview> => {
        try {
          const text = await window.workbarnAPI?.request('readFile', { root, relative: path });
          return { path, text: String(text) };
        } catch (error) {
          return { path, error: (error as Error).message };
        }
      })
    ).then((rows) => {
      if (!disposed) setFiles(rows);
    });
    return () => {
      disposed = true;
    };
  }, [root]);
  return (
    <div className='flex flex-col gap-16px' data-testid='native-memory-reference'>
      <Alert type='info' content={t('update.workbarn.memoryScope')} />
      <div className={styles.memoryCards}>
        {files.map((file) => (
          <Card key={file.path} title={file.path}>
            <Typography.Paragraph type='secondary'>
              {t(
                file.path === 'AGENTS.md' ? 'update.workbarn.codexInstructions' : 'update.workbarn.claudeInstructions'
              )}
            </Typography.Paragraph>
            <div className={styles.memoryActions}>
              <Typography.Text type='secondary'>
                {t(file.error ? 'update.workbarn.fileUnavailable' : 'update.workbarn.fileAvailable')}
              </Typography.Text>
              <Button disabled={Boolean(file.error)} onClick={() => setPreview(file)}>
                {t('update.workbarn.previewMemory')}
              </Button>
            </div>
          </Card>
        ))}
      </div>
      {preview && (
        <Card title={preview.path}>
          <pre className={styles.code}>{preview.text}</pre>
        </Card>
      )}
      <div className={styles.memoryNotes}>
        <Typography.Text bold>{t('update.workbarn.autoMemoryTitle')}</Typography.Text>
        <Typography.Paragraph className='!mb-0'>{t('update.workbarn.autoMemoryDescription')}</Typography.Paragraph>
        <code>~/.claude/projects/&lt;project&gt;/memory/MEMORY.md</code>
        <Typography.Paragraph className='!mb-0'>{t('update.workbarn.sharedMemoryHint')}</Typography.Paragraph>
        <Typography.Paragraph className='!mb-0'>{t('update.workbarn.historyMemoryHint')}</Typography.Paragraph>
      </div>
    </div>
  );
}
