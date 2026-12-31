import type React from 'react';

/** Makes a block of content work like a button, also from the keyboard. */
export const pressable = (onPress: () => void): React.HTMLAttributes<HTMLElement> => ({
  role: 'button',
  tabIndex: 0,
  onClick: onPress,
  onKeyDown: (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    onPress();
  },
});
