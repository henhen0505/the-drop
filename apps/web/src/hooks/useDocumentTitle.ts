import { useEffect } from 'react';

const SITE_TITLE = 'The Drop';

/** Sets document.title to "{title} - The Drop" while the component is mounted. */
export function useDocumentTitle(title: string): void {
  useEffect(() => {
    const previous = document.title;
    document.title = `${title} - ${SITE_TITLE}`;
    return () => {
      document.title = previous;
    };
  }, [title]);
}
