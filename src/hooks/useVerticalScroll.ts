import { debounce } from '@app/utils/debounce';
import { useCallback, useEffect, useRef } from 'react';

const BUFFER_HEIGHT = 200;

/**
 * useVerticalScroll is a custom hook to handle infinite scrolling
 *
 * @param callback Callback is executed when page reaches bottom
 * @param shouldFetch Enables the callback when more results can be loaded
 */
const useVerticalScroll = (
  callback: () => void,
  shouldFetch: boolean
): void => {
  const callbackRef = useRef(callback);
  const shouldFetchRef = useRef(shouldFetch);

  const runCallback = useCallback(() => {
    if (shouldFetchRef.current) {
      const scrollTop = Math.max(
        window.pageYOffset,
        document.documentElement.scrollTop,
        document.body.scrollTop
      );
      if (
        window.innerHeight + scrollTop >=
        document.documentElement.offsetHeight - BUFFER_HEIGHT
      ) {
        callbackRef.current();
      }
    }
  }, []);

  useEffect(() => {
    callbackRef.current = callback;
    shouldFetchRef.current = shouldFetch;
    runCallback();
  });

  useEffect(() => {
    const debouncedCallback = debounce(runCallback, 50);
    window.addEventListener('scroll', debouncedCallback, { passive: true });
    window.addEventListener('resize', debouncedCallback, { passive: true });

    return () => {
      window.removeEventListener('scroll', debouncedCallback);
      window.removeEventListener('resize', debouncedCallback);
      debouncedCallback.cancel();
    };
  }, [runCallback]);
};

export default useVerticalScroll;
