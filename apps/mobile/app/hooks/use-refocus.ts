import { useEffect, useRef } from 'react';

// Calls onRefocus when focused turns false → true; mount and undefined never fire.
export function useRefocus(
  focused: boolean | undefined,
  onRefocus: () => void,
) {
  const was = useRef(focused);
  useEffect(() => {
    if (focused && was.current === false) onRefocus();
    was.current = focused;
  }, [focused, onRefocus]);
}
