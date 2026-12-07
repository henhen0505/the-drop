import { Link } from 'react-router-dom';
import { guidesByCategory } from '../content/guides';
import { EmptyState } from '../components/ui/EmptyState';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import styles from './Guides.module.css';

export default function Guides() {
  useDocumentTitle('Guides');
  const groups = guidesByCategory();

  return (
    <div className={styles.page}>
      <h1 className={styles.title}>Guides</h1>
      {/* COPY: placeholder, Henry writes final */}
      <p className={styles.intro}>Practical guides for going to an event.</p>

      {groups.length === 0 ? (
        // COPY: placeholder, Henry writes final
        <EmptyState title="No guides yet" />
      ) : (
        groups.map((group) => (
          <section key={group.category} className={styles.group}>
            <h2 className={styles.groupHeading}>{group.label}</h2>
            <ul className={styles.list}>
              {group.guides.map((guide) => (
                <li key={guide.slug} className={styles.item}>
                  <Link to={`/guides/${guide.slug}`} className={styles.link}>
                    {guide.title}
                  </Link>
                  <p className={styles.summary}>{guide.summary}</p>
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}
