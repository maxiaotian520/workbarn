import React from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Result } from '@arco-design/web-react';
import { ipcBridge } from '@/common';

type Props = {
  /** Where the error happened (a tab's path, or `app`), for the log. */
  place: string;
  /** What the button does instead of rendering the children again. */
  onReload?: () => void;
  children: React.ReactNode;
};

/** Writes a render error to the main process log: the window may be unusable, so the console is not enough. */
function logRenderError(place: string, error: unknown, componentStack?: string | null): void {
  const failure = error instanceof Error ? error : new Error(String(error));
  void ipcBridge.application?.writeRendererLog
    ?.invoke({
      level: 'error',
      tag: 'renderError',
      message: `${place}: ${failure.message}`,
      data: { stack: failure.stack?.slice(0, 2000), components: componentStack?.slice(0, 1500) },
    })
    .catch((): void => undefined);
}

const CrashNotice: React.FC<{ onReload: () => void }> = ({ onReload }) => {
  const { t } = useTranslation();
  return (
    <div data-testid='page-crash' className='flex flex-1 min-h-0 size-full items-center justify-center'>
      <Result
        status='error'
        title={t('common.pageCrash.title')}
        subTitle={t('common.pageCrash.detail')}
        extra={
          <Button type='primary' onClick={onReload}>
            {t('common.reload')}
          </Button>
        }
      />
    </div>
  );
};

/**
 * Keeps a page that fails to render from taking the whole window down (without a boundary React unmounts everything
 * and the window turns white). The failure is logged and the page can be loaded again.
 */
export default class AppErrorBoundary extends React.Component<Props, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    logRenderError(this.props.place, error, info.componentStack);
  }

  private reload = (): void => {
    if (this.props.onReload) this.props.onReload();
    else this.setState({ failed: false });
  };

  override render(): React.ReactNode {
    return this.state.failed ? <CrashNotice onReload={this.reload} /> : this.props.children;
  }
}
