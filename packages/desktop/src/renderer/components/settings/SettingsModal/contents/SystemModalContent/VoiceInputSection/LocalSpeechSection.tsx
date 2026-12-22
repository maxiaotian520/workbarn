import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Form, Input, Radio, Spin, Tag } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import {
  LOCAL_SPEECH_LANGUAGES,
  LOCAL_SPEECH_MODELS,
  type LocalSpeechLanguage,
  type LocalSpeechModel,
  type LocalSpeechState,
} from '@/common/platformTypes';
import WorkbarnSelect from '@/renderer/components/base/WorkbarnSelect';
import { getLocalSpeechStatus, updateLocalSpeech } from '@/renderer/services/speech/localSpeech';

const MODEL_HINTS: Record<LocalSpeechModel, string> = {
  'qwen3-asr-1.7b-q8': 'settings.localSpeech.modelHint.fast',
  'qwen3-asr-0.6b-q8': 'settings.localSpeech.modelHint.fastSmall',
  'qwen3-asr-0.6b': 'settings.localSpeech.modelHint.qwen',
  'large-v3-turbo': 'settings.localSpeech.modelHint.turbo',
  'large-v3': 'settings.localSpeech.modelHint.large',
  medium: 'settings.localSpeech.modelHint.medium',
  small: 'settings.localSpeech.modelHint.small',
};
const LANGUAGE_LABELS: Record<LocalSpeechLanguage, string> = {
  zh: 'settings.localSpeech.languageZh',
  en: 'settings.localSpeech.languageEn',
  auto: 'settings.localSpeech.languageAuto',
};

type Props = { children: React.ReactNode };

/**
 * Workbarn engine choice for dictation: offline recognition on this PC (default: Qwen3-ASR; Whisper models too),
 * with a vocabulary of names to spell as written, or the cloud providers below. Outside the Workbarn desktop build
 * only the cloud settings are shown.
 */
const LocalSpeechSection: React.FC<Props> = ({ children }) => {
  const { t } = useTranslation();
  const [state, setState] = useState<LocalSpeechState | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // The vocabulary being edited; saved when the box loses focus.
  const [vocabulary, setVocabulary] = useState<string | null>(null);

  const refresh = useCallback(async () => setState(await getLocalSpeechStatus()), []);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  // Follow a background installation until it finishes.
  useEffect(() => {
    if (!state?.installing) return;
    const timer = setInterval(() => void refresh(), 2000);
    return () => clearInterval(timer);
  }, [refresh, state?.installing]);

  const change = async (action: 'speechSettings' | 'speechInstall', payload?: Record<string, unknown>) => {
    setBusy(true);
    setFailure(null);
    try {
      setState(await updateLocalSpeech(action, payload));
    } catch (cause) {
      setFailure((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!state) return <>{children}</>;
  const local = state.engine === 'local';
  return (
    <div className='flex flex-col gap-16px'>
      <div
        data-testid='local-speech-section'
        className='px-[12px] md:px-[32px] py-[24px] bg-2 rd-12px md:rd-16px border border-border-2'
      >
        <div className='flex flex-col gap-4px mb-16px'>
          <span className='text-14px text-t-primary'>{t('settings.localSpeech.title')}</span>
          <span className='text-13px text-t-secondary'>{t('settings.localSpeech.description')}</span>
        </div>
        <Radio.Group
          type='button'
          value={state.engine}
          disabled={busy}
          onChange={(engine: string) => void change('speechSettings', { engine })}
        >
          <Radio value='local'>{t('settings.localSpeech.engineLocal')}</Radio>
          <Radio value='cloud'>{t('settings.localSpeech.engineCloud')}</Radio>
        </Radio.Group>
        {local && (
          <div className='mt-16px flex flex-col gap-12px'>
            <span className='text-13px text-t-secondary'>{t('settings.localSpeech.localHint')}</span>
            <div className='flex items-center gap-12px flex-wrap'>
              {state.installing ? (
                <span className='inline-flex items-center gap-8px text-13px text-t-secondary'>
                  <Spin size={14} />
                  {t('settings.localSpeech.installing')}
                  {state.progress && ' · ' + t(`settings.localSpeech.step.${state.progress}`)}
                </span>
              ) : (
                <>
                  <Tag color={state.installed ? 'green' : 'gray'}>
                    {t(state.installed ? 'settings.localSpeech.installed' : 'settings.localSpeech.notInstalled')}
                  </Tag>
                  {state.installed && state.device && (
                    <Tag>
                      {t(state.device === 'cuda' ? 'settings.localSpeech.deviceGpu' : 'settings.localSpeech.deviceCpu')}
                    </Tag>
                  )}
                  <Button
                    size='small'
                    type={state.installed ? 'secondary' : 'primary'}
                    loading={busy}
                    onClick={() => void change('speechInstall')}
                  >
                    {t(state.installed ? 'settings.localSpeech.reinstall' : 'settings.localSpeech.install')}
                  </Button>
                </>
              )}
            </div>
            {(failure || (state.error && !state.installing)) && <Alert type='error' content={failure || state.error} />}
            <Form layout='horizontal' labelAlign='left' className='space-y-12px'>
              <Form.Item label={t('settings.localSpeech.model')}>
                <WorkbarnSelect
                  value={state.model}
                  disabled={busy || state.installing}
                  onChange={(model: string) => void change('speechSettings', { model })}
                >
                  {LOCAL_SPEECH_MODELS.map((model) => (
                    <WorkbarnSelect.Option key={model} value={model}>
                      {model}
                      <span className='text-12px text-t-tertiary ms-8px'>{t(MODEL_HINTS[model])}</span>
                    </WorkbarnSelect.Option>
                  ))}
                </WorkbarnSelect>
              </Form.Item>
              <Form.Item label={t('settings.localSpeech.vocabulary')} extra={t('settings.localSpeech.vocabularyHint')}>
                <Input.TextArea
                  data-testid='local-speech-vocabulary'
                  value={vocabulary ?? state.vocabulary}
                  autoSize={{ minRows: 3, maxRows: 8 }}
                  maxLength={4000}
                  disabled={busy}
                  onChange={setVocabulary}
                  onBlur={() => {
                    if (vocabulary !== null && vocabulary !== state.vocabulary)
                      void change('speechSettings', { vocabulary }).then(() => setVocabulary(null));
                  }}
                />
              </Form.Item>
              <Form.Item label={t('settings.localSpeech.language')}>
                <WorkbarnSelect
                  value={state.language}
                  disabled={busy}
                  onChange={(language: string) => void change('speechSettings', { language })}
                >
                  {LOCAL_SPEECH_LANGUAGES.map((language) => (
                    <WorkbarnSelect.Option key={language} value={language}>
                      {t(LANGUAGE_LABELS[language])}
                    </WorkbarnSelect.Option>
                  ))}
                </WorkbarnSelect>
              </Form.Item>
            </Form>
          </div>
        )}
      </div>
      {!local && children}
    </div>
  );
};

export default LocalSpeechSection;
