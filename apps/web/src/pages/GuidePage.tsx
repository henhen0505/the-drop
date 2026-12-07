import { Link, useParams } from 'react-router-dom';
import { GuideBlocks } from '../components/guides/GuideBlocks';
import { getGuide } from '../content/guides';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { safeHttpUrl } from '../utils/safe-url';
import NotFound from './NotFound';
import styles from './GuidePage.module.css';

function formatReviewed(date: string): string {
  return new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' }).format(
    new Date(`${date}T00:00:00Z`),
  );
}

export default function GuidePage() {
  const { slug } = useParams<{ slug: string }>();
  const guide = getGuide(slug ?? '');
  useDocumentTitle(guide ? guide.title : 'Page not found');

  if (!guide) {
    return <NotFound />;
  }

  const related = (guide.related ?? []).flatMap((relatedSlug) => getGuide(relatedSlug) ?? []);

  return (
    <article className={styles.page}>
      <nav aria-label="Breadcrumb">
        <Link to="/guides">Guides</Link>
      </nav>
      <h1 className={styles.title}>{guide.title}</h1>
      <p className={styles.reviewed}>Last reviewed {formatReviewed(guide.lastReviewed)}</p>

      {guide.sensitivity === 'safety' && (
        <div role="note" className={styles.disclaimer}>
          {/* COPY: placeholder, Henry writes final */}
          <strong>Important:</strong> This guide is general information, not medical advice. In an
          emergency, call 911 or find the event&apos;s medical staff.
        </div>
      )}

      {guide.sections.map((section, index) => (
        <section key={index} className={styles.section}>
          <h2 className={styles.sectionHeading}>{section.heading}</h2>
          <GuideBlocks blocks={section.blocks} />
        </section>
      ))}

      {guide.sources.length > 0 && (
        <section className={styles.section}>
          <h2 className={styles.sectionHeading}>Sources</h2>
          <ol className={styles.sources}>
            {guide.sources.map((source, index) => {
              const href = safeHttpUrl(source.url);
              return (
                <li key={index}>
                  {href ? (
                    <a href={href} target="_blank" rel="noopener noreferrer">
                      {source.label}
                    </a>
                  ) : (
                    source.label
                  )}
                </li>
              );
            })}
          </ol>
        </section>
      )}

      {related.length > 0 && (
        <section className={styles.section}>
          <h2 className={styles.sectionHeading}>Related guides</h2>
          <ul className={styles.sources}>
            {related.map((relatedGuide) => (
              <li key={relatedGuide.slug}>
                <Link to={`/guides/${relatedGuide.slug}`}>{relatedGuide.title}</Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </article>
  );
}
