import { useSeoPage, getStoryTitle, getStoryDescription } from '../utils/seoMeta';
import { STORY_COPY, STORY_PHOTOS } from '../data/storyContent';
import storyTranslations from '../data/storyTranslations.json';
import './StoryPage.css';

const MEALS_URL = '/devocean-lodge-meals';
const ACCOMMODATION_URL = '/ponta-do-ouro-accommodation';
const COOPAGRI_URL = 'https://coopagri.org/';
const SOTIBA_URL = 'https://aldeiasotiba.org/';

/** Resolve a dot-path against the locale copy, falling back to the English source. */
function g(t, path) {
  const pick = (obj) => path.split('.').reduce((o, k) => o?.[k], obj);
  const val = pick(t);
  return typeof val === 'string' && val ? val : pick(STORY_COPY) ?? '';
}

/** Render a paragraph with the first occurrence of `name` as a safe external link. */
function LinkedText({ text, name, href }) {
  const i = text.indexOf(name);
  const link = (
    <a className="sp-inline" href={href} target="_blank" rel="noopener noreferrer">
      {name}
    </a>
  );
  if (i === -1) {
    return (
      <>
        {text} {link}
      </>
    );
  }
  return (
    <>
      {text.slice(0, i)}
      {link}
      {text.slice(i + name.length)}
    </>
  );
}

function PhotoSlot({ photo, label, pending, variant }) {
  return (
    <figure className={`sp-photo sp-photo--${variant}`}>
      {photo?.src ? (
        <img
          src={photo.src}
          width={photo.width}
          height={photo.height}
          alt={photo.alt || label}
          loading={variant === 'garden' ? 'eager' : 'lazy'}
          decoding="async"
        />
      ) : (
        <div className="sp-photo-reserved" role="img" aria-label={`${label}. ${pending}`}>
          <span className="sp-photo-leaf" aria-hidden="true" />
          <span className="sp-photo-label" aria-hidden="true">{label}</span>
          <span className="sp-photo-pending" aria-hidden="true">{pending}</span>
        </div>
      )}
      <figcaption>{label}</figcaption>
    </figure>
  );
}

export default function StoryPage({ lang = 'en-GB', bookUrl = '/book-direct' }) {
  const t = storyTranslations?.[lang] || storyTranslations?.['en-GB'] || STORY_COPY;

  // SEO — title + meta description
  const localTitle = getStoryTitle(lang);
  const localDescription = getStoryDescription(lang);
  useSeoPage({
    title: localTitle,
    description: localDescription,
    canonical: 'https://devoceanlodge.com/story',
    ogTitle: localTitle,
    ogDescription: localDescription,
    ogImage: 'https://devoceanlodge.com/images/sustainability-partnership.png',
    ogUrl: 'https://devoceanlodge.com/story',
    ogType: 'website',
    twitterTitle: localTitle,
    twitterDescription: localDescription,
    twitterImage: 'https://devoceanlodge.com/images/sustainability-partnership.png',
  });

  const pending = g(t, 'photos.pending');

  return (
    <div className="story-page">
      <main>
        <header className="sp-hero">
          <PhotoSlot
            photo={STORY_PHOTOS.garden}
            label={g(t, 'photos.garden')}
            pending={pending}
            variant="garden"
          />
          <div className="sp-hero-text">
            <p className="sp-eyebrow">{g(t, 'hero.eyebrow')}</p>
            <h1 className="sp-title">{g(t, 'hero.title')}</h1>
            <p className="sp-lede">{g(t, 'hero.subtitle')}</p>
            <p className="sp-byline">{g(t, 'hero.byline')}</p>
          </div>
        </header>

        <div className="sp-wrap">
          <section className="sp-chapter sp-origins" aria-labelledby="sp-origins">
            <div className="sp-text">
              <span className="sp-num" aria-hidden="true">2011</span>
              <h2 id="sp-origins">{g(t, 'origins.title')}</h2>
              <p>{g(t, 'origins.p1')}</p>
              <p>{g(t, 'origins.p2')}</p>
            </div>
            <PhotoSlot
              photo={STORY_PHOTOS.origins}
              label={g(t, 'photos.origins')}
              pending={pending}
              variant="origins"
            />
          </section>

          <section className="sp-chapter sp-garden" aria-labelledby="sp-garden">
            <div className="sp-text">
              <h2 id="sp-garden">{g(t, 'garden.title')}</h2>
              <p className="sp-drop">{g(t, 'garden.p1')}</p>
              <p>{g(t, 'garden.p2')}</p>
            </div>
          </section>

          <section className="sp-chapter sp-community" aria-labelledby="sp-community">
            <PhotoSlot
              photo={STORY_PHOTOS.team}
              label={g(t, 'photos.team')}
              pending={pending}
              variant="team"
            />
            <div className="sp-text">
              <h2 id="sp-community">{g(t, 'community.title')}</h2>
              <p>{g(t, 'community.p1')}</p>
            </div>
          </section>

          <section className="sp-chapter sp-table" aria-labelledby="sp-table">
            <div className="sp-text">
              <h2 id="sp-table">{g(t, 'table.title')}</h2>
              <p>{g(t, 'table.p1')}</p>
              <p>{g(t, 'table.p2')}</p>
              <a className="sp-arrow-link" href={MEALS_URL}>
                <span>{g(t, 'table.linkText')}</span>
                <span className="sp-arrow" aria-hidden="true">&rarr;</span>
              </a>
            </div>
          </section>

          <section className="sp-chapter sp-wider" aria-labelledby="sp-wider">
            <div className="sp-text">
              <h2 id="sp-wider">{g(t, 'wider.title')}</h2>
              <p>
                <LinkedText text={g(t, 'wider.p1')} name="COOPAgri" href={COOPAGRI_URL} />
              </p>
              <p>
                <LinkedText text={g(t, 'wider.p2')} name="Aldeia Sotiba" href={SOTIBA_URL} />
              </p>
            </div>
          </section>

          <section className="sp-cta" aria-labelledby="sp-cta">
            <h2 id="sp-cta">{g(t, 'cta.title')}</h2>
            <div className="sp-cta-buttons">
              <a href={bookUrl} className="sp-btn sp-btn-primary" data-testid="button-book-now">
                {g(t, 'cta.bookButton')}
              </a>
              <a
                href={ACCOMMODATION_URL}
                className="sp-btn sp-btn-secondary"
                data-testid="link-view-accommodations"
              >
                {g(t, 'cta.viewButton')}
              </a>
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}
