import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MarqueeSelect, type MarqueeSelectOption } from './MarqueeSelect';

const OPTIONS: readonly MarqueeSelectOption<'a' | 'b' | 'c'>[] = [
  { value: 'a', label: 'Short' },
  { value: 'b', label: 'Recommended: Offline MT (Bergamot)' },
  { value: 'c', label: 'OpenAI-Compatible (BYOK / Local LLM)' },
];

describe('MarqueeSelect', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('opens dropdown, selects via click and keyboard, and closes on Escape', () => {
    const onChange = vi.fn();
    render(
      <MarqueeSelect
        id="test-select"
        ariaLabel="Test Provider"
        value="a"
        options={OPTIONS}
        onChange={onChange}
      />
    );

    const trigger = screen.getByRole('combobox', { name: 'Test Provider' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.getAttribute('data-value')).toBe('a');

    // Open with click and pick option b
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const listbox = screen.getByRole('listbox', { name: 'Test Provider' });
    fireEvent.click(within(listbox).getByRole('option', { name: 'Recommended: Offline MT (Bergamot)' }));
    expect(onChange).toHaveBeenCalledWith('b');
    expect(screen.queryByRole('listbox')).toBeNull();

    // Open with ArrowDown, move down, commit with Enter
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('b');

    // Open and close with Escape
    fireEvent.click(trigger);
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('activates marquee overflow class and duplicate track when text exceeds viewport width', () => {
    const scrollWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'scrollWidth', 'get')
      .mockReturnValue(260);
    const clientWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(150);

    render(
      <MarqueeSelect
        id="overflow-select"
        ariaLabel="Overflow Provider"
        value="b"
        options={OPTIONS}
        onChange={vi.fn()}
      />
    );

    const trigger = screen.getByRole('combobox', { name: 'Overflow Provider' });
    expect(trigger.classList.contains('is-overflowing')).toBe(true);
    expect(trigger.querySelector('.marquee-select-duplicate')).not.toBeNull();

    scrollWidthSpy.mockRestore();
    clientWidthSpy.mockRestore();
  });
});
