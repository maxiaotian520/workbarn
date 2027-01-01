import React from 'react';
import Prose from './Prose';
import styles from '../Intelligence.module.css';

type Props = { title: string; text?: string; items?: string[]; 'data-testid'?: string };

/** A titled piece of plain text or a list; nothing at all when it is empty. */
const TextSection: React.FC<Props> = ({ title, text, items, 'data-testid': testId }) => {
  if (!text?.trim() && !items?.length) return null;
  return (
    <section data-testid={testId}>
      <h3 className={styles.sectionTitle}>{title}</h3>
      {text?.trim() && <Prose text={text} />}
      {items && items.length > 0 && (
        <ul className={styles.bullets}>
          {items.map((item, index) => (
            <li key={index} className={styles.text}>
              {item}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};

export default TextSection;
