import Modal from '@app/components/Common/Modal';
import { Transition } from '@headlessui/react';
import { lazy, Suspense } from 'react';

const CreateIssueModal = lazy(
  () => import('@app/components/IssueModal/CreateIssueModal')
);

interface IssueModalProps {
  show?: boolean;
  onCancel: () => void;
  mediaType: 'movie' | 'tv';
  tmdbId: number;
  issueId?: never;
}

const IssueModal = ({ show, mediaType, onCancel, tmdbId }: IssueModalProps) => (
  <Transition
    as="div"
    enter="transition-opacity duration-300"
    enterFrom="opacity-0"
    enterTo="opacity-100"
    leave="transition-opacity duration-300"
    leaveFrom="opacity-100"
    leaveTo="opacity-0"
    show={show}
  >
    <Suspense fallback={<Modal loading onCancel={onCancel} />}>
      <CreateIssueModal
        mediaType={mediaType}
        onCancel={onCancel}
        tmdbId={tmdbId}
      />
    </Suspense>
  </Transition>
);

export default IssueModal;
