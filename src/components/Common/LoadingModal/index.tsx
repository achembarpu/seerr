import LoadingSpinner from '@app/components/Common/LoadingSpinner';
import { useLockBodyScroll } from '@app/hooks/useLockBodyScroll';
import { TransitionChild } from '@headlessui/react';
import { forwardRef } from 'react';
import ReactDOM from 'react-dom';

/** Lightweight fallback while a dialog's code is loading. */
const LoadingModal = forwardRef<HTMLDivElement>((_props, ref) => {
  useLockBodyScroll(true);

  return ReactDOM.createPortal(
    <TransitionChild
      as="div"
      className="fixed inset-0 z-50 flex items-center justify-center bg-gray-800/70"
      data-testid="loading-modal"
      enter="transition-opacity duration-300"
      enterFrom="opacity-0"
      enterTo="opacity-100"
      leave="transition-opacity duration-300"
      leaveFrom="opacity-100"
      leaveTo="opacity-0"
      ref={ref}
    >
      <LoadingSpinner />
    </TransitionChild>,
    document.body
  );
});

LoadingModal.displayName = 'LoadingModal';

export default LoadingModal;
