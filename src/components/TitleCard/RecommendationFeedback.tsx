import Button from '@app/components/Common/Button';
import useToasts from '@app/hooks/useToasts';
import defineMessages from '@app/utils/defineMessages';
import { Menu, MenuButton, MenuItem, MenuItems } from '@headlessui/react';
import {
  EllipsisHorizontalIcon,
  HandThumbDownIcon,
  HandThumbUpIcon,
} from '@heroicons/react/24/outline';
import axios from 'axios';
import { useState, type KeyboardEvent } from 'react';
import { useIntl } from 'react-intl';

const messages = defineMessages('components.TitleCard.RecommendationFeedback', {
  label: 'Recommendation options for {title}',
  more: 'More like this',
  less: 'Less like this',
  saved: 'Saved feedback for {title}.',
  error: 'Could not save recommendation feedback.',
  undo: 'Undo',
  undoError: 'Could not undo recommendation feedback.',
});

type Feedback = 'more' | 'less';

const FeedbackConfirmation = ({
  title,
  undo,
}: {
  title: string;
  undo: () => Promise<void>;
}) => {
  const intl = useIntl();
  const { addToast } = useToasts();
  const [undoing, setUndoing] = useState(false);

  const undoFeedback = async () => {
    setUndoing(true);
    try {
      await undo();
    } catch {
      addToast(intl.formatMessage(messages.undoError), {
        appearance: 'error',
      });
      setUndoing(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span>{intl.formatMessage(messages.saved, { title })}</span>
      <Button
        type="button"
        buttonType="ghost"
        buttonSize="sm"
        disabled={undoing}
        onClick={() => void undoFeedback()}
      >
        {intl.formatMessage(messages.undo)}
      </Button>
    </div>
  );
};

const RecommendationFeedback = ({
  mediaType,
  id,
  title,
  onFeedbackChanged,
}: {
  mediaType: 'movie' | 'tv';
  id: number;
  title: string;
  onFeedbackChanged: () => Promise<unknown>;
}) => {
  const intl = useIntl();
  const { addToast, removeToast } = useToasts();
  const [saving, setSaving] = useState(false);

  const sendFeedback = async (feedback: Feedback | null) => {
    await axios.put('/api/v1/search/smart/recommendations/feedback', {
      mediaType,
      id,
      feedback,
    });
  };

  const saveFeedback = async (feedback: Feedback) => {
    setSaving(true);
    try {
      await sendFeedback(feedback);
      let toastId: string;
      addToast(
        <FeedbackConfirmation
          title={title}
          undo={async () => {
            await sendFeedback(null);
            removeToast(toastId);
            await onFeedbackChanged().catch(() => undefined);
          }}
        />,
        { appearance: 'success', autoDismiss: false },
        (id) => {
          toastId = id;
        }
      );
      await onFeedbackChanged().catch(() => undefined);
    } catch {
      addToast(intl.formatMessage(messages.error), { appearance: 'error' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Menu>
      <MenuButton
        as={Button}
        buttonSize="sm"
        aria-label={intl.formatMessage(messages.label, { title })}
        className="relative z-40 size-7 rounded-full p-0"
        disabled={saving}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) =>
          event.stopPropagation()
        }
      >
        <EllipsisHorizontalIcon className="size-4" aria-hidden="true" />
      </MenuButton>
      <MenuItems
        anchor={{ to: 'bottom end', gap: 6, padding: 8 }}
        modal={false}
        transition
        onKeyDown={(event) => event.stopPropagation()}
        className="z-50 origin-top-right rounded-md border border-gray-700 bg-gray-800 p-1 text-sm text-gray-100 shadow-lg outline-none transition duration-100 data-[closed]:scale-95 data-[closed]:opacity-0 motion-reduce:transition-none"
      >
        {(
          [
            ['more', HandThumbUpIcon],
            ['less', HandThumbDownIcon],
          ] as const
        ).map(([feedback, Icon]) => (
          <MenuItem key={feedback}>
            <button
              type="button"
              className="flex w-full items-center gap-2 rounded px-3 py-2 text-left outline-none data-[focus]:bg-gray-700"
              onClick={(event) => {
                event.stopPropagation();
                void saveFeedback(feedback);
              }}
            >
              <Icon className="size-4 shrink-0" aria-hidden="true" />
              {intl.formatMessage(messages[feedback])}
            </button>
          </MenuItem>
        ))}
      </MenuItems>
    </Menu>
  );
};

export default RecommendationFeedback;
