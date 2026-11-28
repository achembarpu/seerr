/** Delay a no-argument callback until events have stopped arriving. */
export const debounce = (callback: () => void, delay: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const debounced = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      callback();
    }, delay);
  };

  debounced.cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  return debounced;
};
