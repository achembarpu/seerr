import { ArrowPathIcon } from '@heroicons/react/24/outline';
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';

const PullToRefresh = () => {
  const router = useRouter();
  const [isPulling, setIsPulling] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [pullChange, setPullChange] = useState(0);

  // Various pull down thresholds that determine icon location
  const pullDownInitThreshold = pullChange > 20;
  const pullDownStopThreshold = 120;
  const pullDownReloadThreshold = pullChange > 340;
  const pullDownIconLocation = pullChange / 3;

  useEffect(() => {
    const html = document.documentElement;
    let startY: number | null = null;
    let distance = 0;
    let refreshing = false;
    let frame: number | undefined;
    let resetTimer: ReturnType<typeof setTimeout> | undefined;
    let reloadTimer: ReturnType<typeof setTimeout> | undefined;
    let previousStyles:
      | {
          touchAction: string;
          overscrollX: string;
          overscrollY: string;
          htmlOverscrollY: string;
        }
      | undefined;

    const restoreStyles = () => {
      if (!previousStyles) return;
      document.body.style.touchAction = previousStyles.touchAction;
      document.body.style.overscrollBehaviorX = previousStyles.overscrollX;
      document.body.style.overscrollBehaviorY = previousStyles.overscrollY;
      html.style.overscrollBehaviorY = previousStyles.htmlOverscrollY;
      previousStyles = undefined;
    };

    const pullStart = (e: TouchEvent) => {
      if (
        refreshing ||
        startY !== null ||
        window.scrollY !== 0 ||
        window.scrollX !== 0 ||
        !e.targetTouches[0]
      )
        return;

      clearTimeout(resetTimer);
      startY = e.targetTouches[0].screenY;
      distance = 0;
      setPullChange(0);
      setIsPulling(true);
      previousStyles = {
        touchAction: document.body.style.touchAction,
        overscrollX: document.body.style.overscrollBehaviorX,
        overscrollY: document.body.style.overscrollBehaviorY,
        htmlOverscrollY: html.style.overscrollBehaviorY,
      };
      document.body.style.touchAction = 'none';
      document.body.style.overscrollBehavior = 'none';
      html.style.overscrollBehaviorY = 'none';
    };

    const pullDown = (e: TouchEvent) => {
      if (startY === null || !e.targetTouches[0]) return;
      distance = Math.max(0, e.targetTouches[0].screenY - startY);
      if (frame === undefined) {
        frame = requestAnimationFrame(() => {
          frame = undefined;
          setPullChange(distance);
        });
      }
    };

    const pullFinish = (event: TouchEvent) => {
      if (startY === null) return;
      const shouldRefresh = event.type === 'touchend' && distance > 340;
      startY = null;
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      restoreStyles();

      if (shouldRefresh) {
        refreshing = true;
        setPullChange(distance);
        setIsRefreshing(true);
        setIsPulling(false);
        reloadTimer = setTimeout(() => router.reload(), 1000);
      } else {
        setPullChange(0);
        resetTimer = setTimeout(() => setIsPulling(false), 200);
      }
    };

    window.addEventListener('touchstart', pullStart, { passive: true });
    window.addEventListener('touchmove', pullDown, { passive: true });
    window.addEventListener('touchend', pullFinish, { passive: true });
    window.addEventListener('touchcancel', pullFinish, { passive: true });

    return () => {
      window.removeEventListener('touchstart', pullStart);
      window.removeEventListener('touchmove', pullDown);
      window.removeEventListener('touchend', pullFinish);
      window.removeEventListener('touchcancel', pullFinish);
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(resetTimer);
      clearTimeout(reloadTimer);
      restoreStyles();
    };
  }, [router]);

  if (!isPulling && !isRefreshing) {
    return null;
  }

  return (
    <div
      className="absolute left-0 right-0 top-0 z-50 m-auto w-fit transition-all ease-out"
      id="refreshIcon"
      style={{
        top:
          pullDownIconLocation < pullDownStopThreshold && pullDownInitThreshold
            ? pullDownIconLocation
            : pullDownInitThreshold
              ? pullDownStopThreshold
              : '',
      }}
    >
      <div
        className={`${
          isRefreshing && 'animate-spin'
        } relative -top-28 h-9 w-9 rounded-full border-4 border-gray-800 bg-gray-800 shadow-md shadow-black ring-1 ring-gray-700`}
        style={{ animationDirection: 'reverse' }}
      >
        <ArrowPathIcon
          className={`rounded-full ${
            pullDownReloadThreshold && 'rotate-180'
          } text-indigo-500 transition-all duration-300`}
        />
      </div>
    </div>
  );
};

export default PullToRefresh;
