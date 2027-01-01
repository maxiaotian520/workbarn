import React from 'react';
import { pointsOf } from '@/common/types/intelligence';
import styles from '../Intelligence.module.css';

/** Text written by the analysis: a list when it is written as points, a paragraph otherwise. */
const Prose: React.FC<{ text: string }> = ({ text }) => {
  const points = pointsOf(text);
  if (points.length < 2) return <p className={styles.text}>{points[0] ?? ''}</p>;
  return (
    <ul className={styles.bullets}>
      {points.map((point, index) => (
        <li key={index} className={styles.text}>
          {point}
        </li>
      ))}
    </ul>
  );
};

export default Prose;
