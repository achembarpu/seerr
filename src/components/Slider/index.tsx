import TitleCard from '@app/components/TitleCard';
import globalMessages from '@app/i18n/globalMessages';
import { debounce } from '@app/utils/debounce';
import { ChevronLeftIcon, ChevronRightIcon } from '@heroicons/react/24/outline';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { useIntl } from 'react-intl';

interface SliderProps {
  sliderKey: string;
  items?: JSX.Element[];
  isLoading: boolean;
  isEmpty?: boolean;
  emptyMessage?: React.ReactNode;
  placeholder?: React.ReactNode;
  onNearEnd?: () => void;
}

enum Direction {
  RIGHT,
  LEFT,
}

const Slider = ({
  sliderKey,
  items,
  isLoading,
  isEmpty = false,
  emptyMessage,
  placeholder = <TitleCard.Placeholder />,
  onNearEnd,
}: SliderProps) => {
  const intl = useIntl();
  const containerRef = useRef<HTMLDivElement>(null);
  const [scrollPos, setScrollPos] = useState({ isStart: true, isEnd: false });
  const itemCount = items?.length ?? 0;

  const handleScroll = useCallback(() => {
    const margin = 5;
    const scrollWidth = containerRef.current?.scrollWidth ?? 0;
    const clientWidth =
      containerRef.current?.getBoundingClientRect().width ?? 0;
    const scrollPosition = containerRef.current?.scrollLeft ?? 0;

    let next: { isStart: boolean; isEnd: boolean };
    if (itemCount === 0 || clientWidth >= scrollWidth) {
      next = { isStart: true, isEnd: true };
    } else if (
      scrollPosition >=
      (containerRef.current?.scrollWidth ?? 0) - clientWidth - margin
    ) {
      next = { isStart: false, isEnd: true };
    } else if (scrollPosition > margin) {
      next = { isStart: false, isEnd: false };
    } else {
      next = { isStart: true, isEnd: false };
    }
    setScrollPos((previous) =>
      previous.isStart === next.isStart && previous.isEnd === next.isEnd
        ? previous
        : next
    );

    if (
      itemCount > 0 &&
      clientWidth > 0 &&
      scrollWidth - scrollPosition - clientWidth <= clientWidth
    ) {
      onNearEnd?.();
    }
  }, [itemCount, onNearEnd]);

  const debouncedScroll = useMemo(
    () => debounce(handleScroll, 50),
    [handleScroll]
  );

  useEffect(() => {
    const handleResize = () => {
      debouncedScroll();
    };

    window.addEventListener('resize', handleResize, { passive: true });

    return () => {
      window.removeEventListener('resize', handleResize);
      debouncedScroll.cancel();
    };
  }, [debouncedScroll]);

  useEffect(() => {
    handleScroll();
  }, [handleScroll]);

  const onScroll = () => {
    debouncedScroll();
  };

  const slide = (direction: Direction) => {
    const container = containerRef.current;
    if (!container) return;
    const clientWidth = container.getBoundingClientRect().width;
    const cardWidth =
      container.firstElementChild?.getBoundingClientRect().width ?? 0;
    if (!clientWidth || !cardWidth) return;
    const scrollPosition = container.scrollLeft;
    const visibleItems = Math.max(1, Math.floor(clientWidth / cardWidth));
    const scrollOffset = scrollPosition % cardWidth;
    const nextPosition =
      direction === Direction.LEFT
        ? Math.max(scrollPosition - scrollOffset - visibleItems * cardWidth, 0)
        : Math.min(
            scrollPosition - scrollOffset + visibleItems * cardWidth,
            Math.max(container.scrollWidth - clientWidth, 0)
          );
    container.scrollTo({
      left: nextPosition,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
        ? 'auto'
        : 'smooth',
    });
  };

  return (
    <div className="relative" data-testid="media-slider">
      <div className="absolute right-0 -mt-10 flex text-gray-400">
        <button
          className={`${
            scrollPos.isStart ? 'text-gray-800' : 'hover:text-white'
          }`}
          onClick={() => slide(Direction.LEFT)}
          disabled={scrollPos.isStart}
          type="button"
        >
          <ChevronLeftIcon className="h-6 w-6" />
        </button>
        <button
          className={`${
            scrollPos.isEnd ? 'text-gray-800' : 'hover:text-white'
          }`}
          onClick={() => slide(Direction.RIGHT)}
          disabled={scrollPos.isEnd}
          type="button"
        >
          <ChevronRightIcon className="h-6 w-6" />
        </button>
      </div>
      <div
        className="hide-scrollbar relative -my-2 -ml-4 -mr-4 overflow-y-auto overflow-x-scroll overscroll-x-contain whitespace-nowrap px-2 py-2"
        ref={containerRef}
        onScroll={onScroll}
      >
        {items?.map((item, index) => (
          <div
            key={`${sliderKey}-${index}`}
            className="inline-block px-2 align-top"
          >
            {item}
          </div>
        ))}
        {isLoading &&
          [...Array(10)].map((_item, i) => (
            <div
              key={`placeholder-${i}`}
              className="inline-block px-2 align-top"
            >
              {placeholder}
            </div>
          ))}
        {isEmpty && (
          <div className="mb-16 mt-16 text-center font-medium text-gray-400">
            {emptyMessage
              ? emptyMessage
              : intl.formatMessage(globalMessages.noresults)}
          </div>
        )}
      </div>
    </div>
  );
};

export default Slider;
