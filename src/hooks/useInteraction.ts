import { useEffect, useState } from 'react';

export const INTERACTION_TYPE = {
  MOUSE: 'mouse',
  PEN: 'pen',
  TOUCH: 'touch',
};

const UPDATE_INTERVAL = 1000; // Throttle updates to the type to prevent flip flopping

export const trackInteraction = (
  target: Window,
  setIsTouch: (isTouch: boolean) => void
): (() => void) => {
  const hasTapEvent = 'ontouchstart' in target;
  setIsTouch(hasTapEvent);

  let localTouch = hasTapEvent;
  let lastTouchUpdate = Date.now();
  let pendingMouseUpdate: ReturnType<typeof setTimeout> | undefined;

  const shouldUpdate = (): boolean =>
    lastTouchUpdate + UPDATE_INTERVAL < Date.now();

  const onMouseMove = (): void => {
    if (localTouch && shouldUpdate() && pendingMouseUpdate === undefined) {
      pendingMouseUpdate = setTimeout(() => {
        pendingMouseUpdate = undefined;
        if (shouldUpdate()) {
          setIsTouch(false);
          localTouch = false;
        }
      }, UPDATE_INTERVAL);
    }
  };

  const onTouchStart = (): void => {
    lastTouchUpdate = Date.now();
    if (pendingMouseUpdate !== undefined) {
      clearTimeout(pendingMouseUpdate);
      pendingMouseUpdate = undefined;
    }

    if (!localTouch) {
      setIsTouch(true);
      localTouch = true;
    }
  };

  const onPointerMove = (e: PointerEvent): void => {
    const { pointerType } = e;

    switch (pointerType) {
      case INTERACTION_TYPE.TOUCH:
      case INTERACTION_TYPE.PEN:
        return onTouchStart();
      default:
        return onMouseMove();
    }
  };

  if (hasTapEvent) {
    target.addEventListener('mousemove', onMouseMove);
    target.addEventListener('touchstart', onTouchStart);
  } else {
    target.addEventListener('pointerdown', onPointerMove);
    target.addEventListener('pointermove', onPointerMove);
  }

  return () => {
    if (hasTapEvent) {
      target.removeEventListener('mousemove', onMouseMove);
      target.removeEventListener('touchstart', onTouchStart);
    } else {
      target.removeEventListener('pointerdown', onPointerMove);
      target.removeEventListener('pointermove', onPointerMove);
    }
    if (pendingMouseUpdate !== undefined) clearTimeout(pendingMouseUpdate);
  };
};

const useInteraction = (): boolean => {
  const [isTouch, setIsTouch] = useState(false);

  useEffect(() => trackInteraction(window, setIsTouch), []);

  return isTouch;
};

export default useInteraction;
