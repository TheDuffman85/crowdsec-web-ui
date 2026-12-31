import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import { FloatingMenu } from '../ui/FloatingMenu';

async function openMenu(dialogTitle?: string) {
  render(
    <FloatingMenu label="Size" dialogTitle={dialogTitle} trigger="Size" triggerClassName="">
      {() => dialogTitle ? <input aria-label="Height" /> : <button role="menuitem">Item</button>}
    </FloatingMenu>,
  );
  const trigger = screen.getByRole('button', { name: 'Size' });
  await userEvent.click(trigger);
  return (top: number) => {
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(300, top, 80, 32));
    fireEvent.scroll(document);
  };
}

test('a dialog follows its trigger when the page scrolls and keeps the focus', async () => {
  const scrollTo = await openMenu('Top IPs');
  const input = screen.getByLabelText('Height');
  input.focus();
  scrollTo(100);
  expect(screen.getByRole('dialog')).toHaveStyle({ top: '136px' });
  scrollTo(240);
  expect(screen.getByRole('dialog')).toHaveStyle({ top: '276px' });
  expect(input).toHaveFocus();
});

test.each([['above', -100], ['below', window.innerHeight + 100]])('a dialog closes when its trigger scrolls out %s', async (_side, top) => {
  const scrollTo = await openMenu('Top IPs');
  scrollTo(top);
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('a menu still closes when the page scrolls', async () => {
  const scrollTo = await openMenu();
  expect(screen.getByRole('menu')).toBeVisible();
  scrollTo(100);
  expect(screen.queryByRole('menu')).toBeNull();
});
