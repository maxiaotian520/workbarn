import React from 'react';
import styles from '../Intelligence.module.css';

/** Pairs of label and value. */
const FactGrid: React.FC<{ rows: [label: string, value: React.ReactNode][] }> = ({ rows }) => (
  <dl className={styles.factGrid}>
    {rows.map(([label, value]) => (
      <div key={label}>
        <dt className={styles.muted}>{label}</dt>
        <dd className={styles.factValue}>{value}</dd>
      </div>
    ))}
  </dl>
);

export default FactGrid;
