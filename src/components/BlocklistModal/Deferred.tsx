import type { BlocklistModalProps } from '@app/components/BlocklistModal';
import Modal from '@app/components/Common/Modal';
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
          <Modal loading onCancel={props.onCancel} />
        </Transition>
      }
    >
      <BlocklistModal {...props} />
    </Suspense>
  );
};

export default DeferredBlocklistModal;
