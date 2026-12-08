import SpeechInputButton from '@/renderer/components/chat/SpeechInputButton';
import { createChainedDispatch, useLiveTranscriptInsertion } from '@/renderer/hooks/system/useLiveTranscriptInsertion';
import { appendSpeechTranscript } from '@/renderer/hooks/system/useSpeechInput';
import { useLatestRef } from '@/renderer/hooks/ui/useLatestRef';
import { Input } from '@arco-design/web-react';
import React, { useCallback, useEffect, useMemo } from 'react';
// The mic button is the send box's; its look lives in the send box stylesheet.
import '@/renderer/components/chat/SendBox/sendbox.css';
import own from './QuestionCard.module.css';

type QuestionTextFieldProps = {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  placeholder: string;
  /** Enter was pressed in the field (Shift+Enter starts a new line instead). */
  onEnter: () => void;
  testId: string;
};

/**
 * The field for the user's own words under a question: type into it, or dictate with the mic beside it. Dictation
 * is the app's own (the send box's button and hooks); the mic is only there once dictation is set up.
 */
const QuestionTextField: React.FC<QuestionTextFieldProps> = ({
  value,
  onChange,
  disabled,
  placeholder,
  onEnter,
  testId,
}) => {
  const valueRef = useLatestRef(value);
  const onChangeRef = useLatestRef(onChange);
  // Same wiring as the send box: updates made in one tick (the live text put back, then the final transcript
  // added) chain through a pending value, because `value` only catches up on the next render.
  const speechDispatch = useMemo(
    () =>
      createChainedDispatch(
        () => valueRef.current,
        (next) => onChangeRef.current(next)
      ),
    [onChangeRef, valueRef]
  );
  useEffect(() => {
    speechDispatch.reset();
  }, [speechDispatch, value]);
  const handleTranscript = useCallback(
    (transcript: string) => speechDispatch.dispatch((previous) => appendSpeechTranscript(previous, transcript)),
    [speechDispatch]
  );
  const { handleLiveTranscript } = useLiveTranscriptInsertion(speechDispatch.dispatch);

  return (
    // data-speech-scope: the dictation shortcut goes to this field's mic while the field has the focus.
    <div className={own.textRow} data-speech-scope=''>
      <Input.TextArea
        className={own.textInput}
        autoSize={{ minRows: 1, maxRows: 4 }}
        placeholder={placeholder}
        value={value}
        onChange={onChange}
        disabled={disabled}
        onKeyDown={(event) => {
          // Enter while an input method is still composing confirms the composition, not the answer.
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          onEnter();
        }}
        data-testid={testId}
      />
      {disabled ? null : (
        <SpeechInputButton
          hideWhenUnavailable
          onLiveTranscript={handleLiveTranscript}
          onTranscript={handleTranscript}
        />
      )}
    </div>
  );
};

export default QuestionTextField;
