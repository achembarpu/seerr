import type { BlocklistModalProps } from '@app/components/BlocklistModal';
import LoadingModal from '@app/components/Common/LoadingModal';
import { Transition } from '@headlessui/react';
import { lazy, Suspense, useEffect, useState } from 'react';

const BlocklistModal = lazy(() => import('@app/components/BlocklistModal'));

const DeferredBlocklistModal = (props: BlocklistModalProps) => {
  const [hasOpened, setHasOpened] = useState(props.show);

  useEffect(() => {
    if (props.show) setHasOpened(true);
  }, [props.show]);

  if (!hasOpened && !props.show) return null;

  return (
    <Suspense
      fallback={
        <Transition show={props.show}>
          <LoadingModal />
        </Transition>
      }
    >
      <BlocklistModal {...props} />
    </Suspense>
  );
};

export default DeferredBlocklistModal;
