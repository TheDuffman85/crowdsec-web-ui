import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Modal, type ModalNavigation } from '../ui/Modal';

function renderModal(onClose: () => void) {
  render(
    <Modal isOpen onClose={onClose} title="Add Decision">
      <input aria-label="IP Address" />
    </Modal>,
  );
  return screen.getByRole('dialog').parentElement!;
}

describe('Modal', () => {
  test('closes when the backdrop is clicked', () => {
    const onClose = vi.fn();
    const backdrop = renderModal(onClose);

    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('stays open when a press starts inside the dialog and is released over the backdrop', () => {
    const onClose = vi.fn();
    const backdrop = renderModal(onClose);

    // Selecting text in an input and releasing outside the dialog dispatches
    // the click on the backdrop, which must not close the dialog.
    fireEvent.pointerDown(screen.getByLabelText('IP Address'));
    fireEvent.click(backdrop);

    expect(onClose).not.toHaveBeenCalled();
  });

  test('closes from a later backdrop click after a press was released over the backdrop', () => {
    const onClose = vi.fn();
    const backdrop = renderModal(onClose);

    fireEvent.pointerDown(screen.getByLabelText('IP Address'));
    fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('does not close when clicking inside the dialog content', () => {
    const onClose = vi.fn();
    renderModal(onClose);

    const input = screen.getByLabelText('IP Address');
    fireEvent.pointerDown(input);
    fireEvent.click(input);

    expect(onClose).not.toHaveBeenCalled();
  });

  test('closes from the close button', () => {
    const onClose = vi.fn();
    renderModal(onClose);

    fireEvent.click(screen.getByRole('button'));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('closes on Escape', () => {
    const onClose = vi.fn();
    renderModal(onClose);

    fireEvent.keyDown(screen.getByLabelText('IP Address'), { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('closes only the topmost modal on Escape', () => {
    const onCloseOuter = vi.fn();
    const onCloseInner = vi.fn();
    render(
      <>
        <Modal isOpen onClose={onCloseOuter} title="Outer" />
        <Modal isOpen onClose={onCloseInner} title="Inner" />
      </>,
    );

    fireEvent.keyDown(document.body, { key: 'Escape' });

    expect(onCloseInner).toHaveBeenCalledTimes(1);
    expect(onCloseOuter).not.toHaveBeenCalled();
  });

  test('leaves Escape to a popover inside the dialog that handles it', () => {
    const onClose = vi.fn();
    const closePopover = (event: KeyboardEvent) => event.preventDefault();
    document.addEventListener('keydown', closePopover);
    renderModal(onClose);

    fireEvent.keyDown(screen.getByLabelText('IP Address'), { key: 'Escape' });
    document.removeEventListener('keydown', closePopover);

    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('Modal navigation', () => {
  function renderNavigableModal(navigation: Partial<ModalNavigation> = {}, onClose = vi.fn()) {
    const props = {
      key: 'alert-1',
      previousLabel: 'Previous',
      nextLabel: 'Next',
      onPrevious: vi.fn(),
      onNext: vi.fn(),
      ...navigation,
    };
    const view = render(
      <Modal isOpen onClose={onClose} title="Alert Details" navigation={props}>
        <input aria-label="Note" />
      </Modal>,
    );
    return { ...props, onClose, view };
  }

  afterEach(() => {
    document.documentElement.dir = '';
  });

  test('renders no side buttons without navigation', () => {
    renderModal(vi.fn());

    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  test('moves with the side buttons and arrow keys', () => {
    const { onPrevious, onNext } = renderNavigableModal();

    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.keyDown(document.body, { key: 'ArrowLeft' });
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });

    expect(onPrevious).toHaveBeenCalledTimes(2);
    expect(onNext).toHaveBeenCalledTimes(2);
  });

  test('disables a direction without a handler and ignores its key', () => {
    const { onNext } = renderNavigableModal({ onPrevious: undefined });

    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
    fireEvent.keyDown(document.body, { key: 'ArrowLeft' });
    expect(onNext).not.toHaveBeenCalled();
  });

  test('ignores arrow keys in text fields, while composing, and with modifiers', () => {
    const { onNext } = renderNavigableModal();

    fireEvent.keyDown(screen.getByLabelText('Note'), { key: 'ArrowRight' });
    fireEvent.keyDown(document.body, { key: 'ArrowRight', isComposing: true });
    for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey']) {
      fireEvent.keyDown(document.body, { key: 'ArrowRight', [modifier]: true });
    }

    expect(onNext).not.toHaveBeenCalled();
  });

  test('reverses arrow keys in right-to-left layouts', () => {
    document.documentElement.dir = 'rtl';
    const { onPrevious, onNext } = renderNavigableModal();

    fireEvent.keyDown(document.body, { key: 'ArrowLeft' });
    expect(onNext).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect(onPrevious).toHaveBeenCalledTimes(1);
  });

  test('leaves arrow keys to the topmost modal', () => {
    const onNext = vi.fn();
    render(
      <>
        <Modal isOpen onClose={vi.fn()} title="Details" navigation={{ key: '1', previousLabel: 'Previous', nextLabel: 'Next', onNext }} />
        <Modal isOpen onClose={vi.fn()} title="Confirm" />
      </>,
    );

    fireEvent.keyDown(document.body, { key: 'ArrowRight' });

    expect(onNext).not.toHaveBeenCalled();
  });

  test('keeps the modal open when a side button is clicked', () => {
    const { onClose } = renderNavigableModal();
    const next = screen.getByRole('button', { name: 'Next' });

    fireEvent.pointerDown(next);
    fireEvent.click(next);

    expect(onClose).not.toHaveBeenCalled();
  });

  test('shows the next button as busy', () => {
    renderNavigableModal({ nextBusy: true });

    const next = screen.getByRole('button', { name: 'Next' });
    expect(next).toBeDisabled();
    expect(next).toHaveAttribute('aria-busy', 'true');
  });

  test('scrolls the content to the top when the navigation key changes', () => {
    const navigation = { previousLabel: 'Previous', nextLabel: 'Next', onNext: vi.fn() };
    const { rerender } = render(
      <Modal isOpen onClose={vi.fn()} title="Details" navigation={{ ...navigation, key: '1' }}>
        <p>Body</p>
      </Modal>,
    );
    const content = screen.getByText('Body').parentElement!;
    content.scrollTop = 120;

    rerender(
      <Modal isOpen onClose={vi.fn()} title="Details" navigation={{ ...navigation, key: '2' }}>
        <p>Body</p>
      </Modal>,
    );

    expect(content.scrollTop).toBe(0);
  });
});
