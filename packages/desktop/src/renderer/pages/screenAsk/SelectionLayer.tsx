import React from 'react';
import { selectionBox, selectionPath, type Selection, type Size } from './selection';
import styles from './ScreenAsk.module.css';

/**
 * The frozen screenshot with the dim layer over it: everything is darkened except the marked part (a rectangle, or
 * the inside of a closed freehand loop), which has a thin outline. While a loop is still being drawn the whole
 * screen stays dim and only the line drawn so far shows.
 */
const SelectionLayer: React.FC<{
  image: string;
  size: Size;
  /** Physical pixels per page pixel, for the size shown beside a rectangle. */
  ratio: number;
  selection: Selection | null;
  /** The selection is still being drawn (a loop is shown open). */
  drawing: boolean;
  onLoad: () => void;
  /** The screenshot element, read when the marked part is cropped. */
  imageRef?: React.Ref<HTMLImageElement>;
}> = ({ image, size, ratio, selection, drawing, onLoad, imageRef }) => {
  const openLoop = drawing && selection?.mode === 'freehand';
  const hole = selection && !openLoop ? selectionPath(selection) : '';
  const outline = selection ? selectionPath(selection, !openLoop) : '';
  const box = selection?.mode === 'rect' ? selectionBox(selection) : null;
  return (
    <>
      <img
        ref={imageRef}
        className={styles.shot}
        src={image}
        style={{ width: '100vw', height: '100vh' }}
        onLoad={onLoad}
        alt=''
        draggable={false}
        data-testid='screen-ask-shot'
      />
      <svg
        className={styles.layer}
        width={size.width}
        height={size.height}
        viewBox={`0 0 ${size.width} ${size.height}`}
        aria-hidden='true'
      >
        <path className={styles.mask} d={`M0 0H${size.width}V${size.height}H0Z${hole}`} data-testid='screen-ask-mask' />
        {outline && <path className={styles.outline} d={outline} data-testid='screen-ask-outline' />}
      </svg>
      {box && box.width > 0 && box.height > 0 && (
        <span className={styles.sizeTag} style={{ left: box.x, top: Math.max(0, box.y - 22) }}>
          {Math.round(box.width * ratio)} × {Math.round(box.height * ratio)}
        </span>
      )}
    </>
  );
};

export default SelectionLayer;
