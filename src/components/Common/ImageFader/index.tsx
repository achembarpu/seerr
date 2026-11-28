import CachedImage from '@app/components/Common/CachedImage';
import type { ForwardRefRenderFunction, HTMLAttributes } from 'react';
import React, { useEffect, useState } from 'react';

interface ImageFaderProps extends HTMLAttributes<HTMLDivElement> {
  backgroundImages: string[];
  rotationSpeed?: number;
  isDarker?: boolean;
  forceOptimize?: boolean;
}

const DEFAULT_ROTATION_SPEED = 6000;

const ImageFader: ForwardRefRenderFunction<HTMLDivElement, ImageFaderProps> = (
  {
    backgroundImages,
    rotationSpeed = DEFAULT_ROTATION_SPEED,
    isDarker,
    forceOptimize,
    ...props
  },
  ref
) => {
  const [{ activeIndex, previousIndex }, setIndex] = useState<{
    activeIndex: number;
    previousIndex?: number;
  }>({ activeIndex: 0 });
  const imageCount = backgroundImages.length;
  const currentIndex = imageCount ? activeIndex % imageCount : 0;

  useEffect(() => {
    if (imageCount < 2) {
      return;
    }

    let interval: ReturnType<typeof setInterval> | undefined;
    const updateVisibility = () => {
      if (document.hidden) {
        clearInterval(interval);
        interval = undefined;
      } else if (interval === undefined) {
        interval = setInterval(() => {
          setIndex(({ activeIndex }) => ({
            activeIndex: (activeIndex + 1) % imageCount,
            previousIndex: activeIndex % imageCount,
          }));
        }, rotationSpeed);
      }
    };

    document.addEventListener('visibilitychange', updateVisibility);
    updateVisibility();

    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', updateVisibility);
    };
  }, [imageCount, rotationSpeed]);

  let gradient =
    'linear-gradient(180deg, rgba(45, 55, 72, 0.47) 0%, #1A202E 100%)';

  if (isDarker) {
    gradient =
      'linear-gradient(180deg, rgba(17, 24, 39, 0.47) 0%, rgba(17, 24, 39, 1) 100%)';
  }

  let overrides = {};

  if (forceOptimize) {
    overrides = {
      unoptimized: false,
    };
  }

  return (
    <div ref={ref}>
      {backgroundImages.map((imageUrl, i) =>
        i === currentIndex ||
        i === (currentIndex + 1) % imageCount ||
        i === previousIndex ? (
          <div
            key={`banner-image-${i}`}
            className={`absolute-top-shift absolute inset-0 bg-cover bg-center transition-opacity duration-300 ease-in ${
              i === currentIndex ? 'opacity-100' : 'opacity-0'
            }`}
            {...props}
          >
            <CachedImage
              type="tmdb"
              className="absolute inset-0 h-full w-full"
              alt=""
              src={imageUrl}
              style={{ width: '100%', height: '100%', objectFit: 'cover' }}
              fill
              {...overrides}
            />
            <div
              className="absolute inset-0"
              style={{ backgroundImage: gradient }}
            />
          </div>
        ) : null
      )}
    </div>
  );
};

export default React.forwardRef<HTMLDivElement, ImageFaderProps>(ImageFader);
