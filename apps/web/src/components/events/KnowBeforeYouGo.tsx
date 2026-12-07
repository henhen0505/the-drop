import { useId } from 'react';
import { Link } from 'react-router-dom';
import type { EventDetail } from '@the-drop/types';
import { GUIDES, getGuide } from '../../content/guides';
import { buildKnowBeforeYouGo } from '../../utils/know-before-you-go';
import styles from './KnowBeforeYouGo.module.css';

interface KnowBeforeYouGoProps {
  event: EventDetail;
}

export function KnowBeforeYouGo({ event }: KnowBeforeYouGoProps) {
  const headingId = useId();
  const { hidden, rows, notListed, guideSlugs } = buildKnowBeforeYouGo(event);

  if (hidden) return null;

  // Only link guides that exist; with an empty registry the whole region is omitted.
  const guides = guideSlugs.flatMap((slug) => getGuide(slug) ?? []);
  const hasGuides = GUIDES.length > 0;

  return (
    <section aria-labelledby={headingId} className={styles.card}>
      <h2 id={headingId} className={styles.heading}>
        Know before you go
      </h2>

      <div className={styles.region}>
        <h3 className={styles.regionHeading}>This event</h3>
        {rows.length > 0 && (
          <dl className={styles.facts}>
            {rows.map((row) => (
              <div key={row.key} className={styles.fact}>
                <dt className={styles.label}>{row.label}</dt>
                <dd className={styles.value}>{row.value}</dd>
              </div>
            ))}
          </dl>
        )}
        {rows.length === 0 ? (
          <p>
            Nothing is listed for this event yet. Before you go, check the official event page or
            ticket page for: {notListed.join(', ')}. If it isn&apos;t there, ask the venue.
          </p>
        ) : (
          notListed.length > 0 && (
            <p className={styles.notListed}>
              Not listed for this event: {notListed.join(', ')}. Check the official event page or
              ticket page before you go, or ask the venue.
            </p>
          )
        )}
        <p className={styles.provenance}>
          These details come from the event listing and can change. Check the official event page
          close to the date.
        </p>
      </div>

      {hasGuides && (
        <div className={styles.region}>
          <h3 className={styles.regionHeading}>New to this?</h3>
          {guides.length > 0 && (
            <ul className={styles.guideLinks}>
              {guides.map((guide) => (
                <li key={guide.slug}>
                  <Link to={`/guides/${guide.slug}`}>{guide.title}</Link>
                </li>
              ))}
            </ul>
          )}
          <Link to="/guides">Read the guides</Link>
        </div>
      )}
    </section>
  );
}
