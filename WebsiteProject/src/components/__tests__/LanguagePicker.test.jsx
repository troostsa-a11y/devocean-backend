import { readFileSync } from 'node:fs';
import { fireEvent, render, screen, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import LanguagePicker from '../LanguagePicker.jsx';

const searches = [
  ['Chinês', '中文（简体）'], ['chines', '中文（简体）'], ['Japonais', '日本語'],
  ['Russisch', 'Русский'], ['中国語', '中文（简体）'], ['日语', '日本語'],
  ['японский', '日本語'], ['Kichina', '中文（简体）'], ['Rusça', 'Русский'],
  ['Chinese', '中文（简体）'], [' JAPANESE ', '日本語'], ['Russian', 'Русский'],
  ['zh', '中文（简体）'], ['日本語', '日本語'], ['рус', 'Русский'], ['German', 'Deutsch'],
];

afterEach(cleanup);

it('finds and selects languages by English name, native name or code', () => {
  const select = vi.fn();
  render(<LanguagePicker lang="en-GB" onLangChange={select} />);
  fireEvent.click(screen.getByLabelText('Select language'));
  for (const [value, label] of searches) {
    fireEvent.change(screen.getByLabelText('Search languages'), { target: { value } });
    expect(screen.getByRole('option').textContent).toBe(label);
  }
  fireEvent.click(screen.getByRole('option'));
  expect(select).toHaveBeenCalledWith('de-DE');
});

it('returns the same results on standalone accommodation pages', () => {
  const nav = readFileSync('public/js/shared-nav.js', 'utf8');
  new Function('window', 'document', nav)(window, document);
  fireEvent.click(document.getElementById('sn-lp-btn'));
  for (const [value, label] of searches) {
    fireEvent.input(document.getElementById('sn-lp-search'), { target: { value } });
    expect(document.getElementById('sn-lp-list').textContent).toBe(label);
  }
});
