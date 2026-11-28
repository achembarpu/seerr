import type { ReactNode } from 'react';
import { useInView } from 'react-intersection-observer';

const DeferredSlider = ({
  children,
  sliderId,
}: {
  children: ReactNode;
  sliderId?: number;
}) => {
  const { ref, inView } = useInView({
    rootMargin: '600px 0px',
    triggerOnce: true,
  });

  return (
    <div ref={ref} data-testid="deferred-slider" data-slider-id={sliderId}>
      {inView ? (
        children
      ) : (
        <div aria-hidden="true" className="my-6 overflow-hidden">
          <div className="mb-4 h-6 w-40 rounded bg-gray-700 motion-safe:animate-pulse" />
          <div className="flex gap-4">
            {Array.from({ length: 7 }, (_, index) => (
              <div
                key={index}
                className="h-[216px] w-36 shrink-0 rounded-xl bg-gray-700 motion-safe:animate-pulse md:h-[264px] md:w-44"
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

export default DeferredSlider;
