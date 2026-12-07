import type { GuideBlock } from '../../content/guides/types';
import styles from './GuideBlocks.module.css';

interface GuideBlocksProps {
  blocks: GuideBlock[];
}

const CALLOUT_PREFIX = { info: 'Note:', caution: 'Caution:' } as const;

export function GuideBlocks({ blocks }: GuideBlocksProps) {
  return (
    <>
      {blocks.map((block, index) => {
        switch (block.kind) {
          case 'paragraph':
            return (
              <p key={index} className={styles.paragraph}>
                {block.text}
              </p>
            );
          case 'list':
            return (
              <ul key={index} className={styles.list}>
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex}>{item}</li>
                ))}
              </ul>
            );
          case 'callout':
            return (
              <div
                key={index}
                role="note"
                className={`${styles.callout} ${block.tone === 'caution' ? styles.caution : ''}`}
              >
                <strong>{CALLOUT_PREFIX[block.tone]}</strong> {block.text}
              </div>
            );
        }
      })}
    </>
  );
}
