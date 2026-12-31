import React, { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Input, Radio, Select } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import { INTEL_CATEGORIES } from '@/common/types/intelligence';
import { filterKeyOf, NO_FILTER, type FeedFilter, type IntelRange } from '../useIntelligence';
import styles from '../Intelligence.module.css';

const SEARCH_DELAY_MS = 300;
const RANGES: IntelRange[] = ['today', 'week', 'month', 'all'];

type Props = { filter: FeedFilter; onChange: (patch: Partial<FeedFilter>) => void };

const FeedFilters: React.FC<Props> = ({ filter, onChange }) => {
  const { t } = useTranslation();
  const [text, setText] = useState(filter.text);

  // The search box waits until typing stops; the other filters apply at once.
  useEffect(() => {
    const words = text.trim();
    if (words === filter.text) return;
    const timer = setTimeout(() => onChange({ text: words }), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
    // Only typing starts the wait: a filter cleared from outside is taken over below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, onChange]);

  const applied = useRef(filter.text);
  useEffect(() => {
    if (applied.current !== filter.text && !filter.text) setText('');
    applied.current = filter.text;
  }, [filter.text]);

  const clear = () => {
    setText('');
    onChange(NO_FILTER);
  };

  return (
    <div className={styles.filters}>
      <Input.Search
        allowClear
        className={styles.search}
        value={text}
        onChange={setText}
        placeholder={t('intelligence.filter.search')}
        aria-label={t('intelligence.filter.search')}
        data-testid='intel-search'
      />
      <Select
        className={styles.categorySelect}
        value={filter.category}
        onChange={(category: FeedFilter['category']) => onChange({ category })}
        aria-label={t('intelligence.filter.category')}
        data-testid='intel-category'
      >
        <Select.Option value='all'>{t('intelligence.filter.allCategories')}</Select.Option>
        {INTEL_CATEGORIES.map((category) => (
          <Select.Option key={category} value={category}>
            {t(`intelligence.category.${category}`)}
          </Select.Option>
        ))}
      </Select>
      <Radio.Group
        type='button'
        value={filter.range}
        onChange={(range: IntelRange) => onChange({ range })}
        data-testid='intel-range'
      >
        {RANGES.map((range) => (
          <Radio key={range} value={range}>
            {t(`intelligence.filter.range.${range}`)}
          </Radio>
        ))}
      </Radio.Group>
      <Radio.Group
        type='button'
        value={filter.important ? 'high' : 'all'}
        onChange={(value: string) => onChange({ important: value === 'high' })}
        data-testid='intel-importance'
      >
        <Radio value='all'>{t('intelligence.filter.importanceAll')}</Radio>
        <Radio value='high'>{t('intelligence.filter.importanceHigh')}</Radio>
      </Radio.Group>
      <Checkbox checked={filter.direct} onChange={(direct) => onChange({ direct })} data-testid='intel-direct'>
        {t('intelligence.filter.direct')}
      </Checkbox>
      {filterKeyOf(filter) !== filterKeyOf(NO_FILTER) && (
        <Button type='text' size='small' onClick={clear}>
          {t('intelligence.filter.clear')}
        </Button>
      )}
    </div>
  );
};

export default FeedFilters;
