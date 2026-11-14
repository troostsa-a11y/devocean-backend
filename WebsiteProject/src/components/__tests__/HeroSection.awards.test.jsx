import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import HeroSection from '../HeroSection.jsx';
import { getCriticalUI } from '../../i18n/useLocale.js';

function renderHero() {
  const container = document.createElement('div');
  container.innerHTML = renderToStaticMarkup(
    <HeroSection ui={getCriticalUI('en-GB')} images={[]} bookUrl="/book-direct" lang="en-GB" currency="USD" />,
  );
  return container;
}

describe('hero KAYAK Travel Award', () => {
  it('does not render the disabled badge or an outbound KAYAK link', () => {
    const container = renderHero();
    expect(container.querySelector('a[href*="kayak.com"]')).toBeNull();
    expect(container.querySelector('img[src*="content.r9cdn.net/seo-res/badges/"]')).toBeNull();
    expect(container.querySelector('img[alt*="KAYAK"]')).toBeNull();
  });

  it('preserves the existing review text and widget space', () => {
    const container = renderHero();
    const { hero } = getCriticalUI('en-GB');
    expect(container.textContent).toContain(hero.badge);
    expect(container.textContent).toContain(hero.clickReviews);
    const reviewWidget = container.querySelector('#home > div:last-child > div:last-child');
    expect(reviewWidget.classList.contains('mt-3')).toBe(true);
    expect(reviewWidget.classList.contains('sm:min-h-[90px]')).toBe(true);
  });
});
