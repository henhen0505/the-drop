import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { safeHttpUrl } from '../../utils/safe-url';
import { ExternalLink } from './ExternalLink';

describe('ExternalLink', () => {
  it('renders https links as hardened anchors', () => {
    render(<ExternalLink url="https://example.com/a" />);
    const link = screen.getByRole('link');
    expect(link).toHaveAttribute('href', 'https://example.com/a');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer nofollow');
  });

  it.each(['javascript:alert(1)', 'data:text/html,<b>x</b>', 'ftp://example.com', 'not a url'])(
    'renders %s as plain text',
    (url) => {
      render(<ExternalLink url={url} />);
      expect(screen.queryByRole('link')).toBeNull();
      expect(screen.getByText(url)).toBeInTheDocument();
    },
  );

  it('safeHttpUrl accepts only http and https', () => {
    expect(safeHttpUrl('http://example.com')).not.toBeNull();
    expect(safeHttpUrl('JAVASCRIPT:alert(1)')).toBeNull();
  });
});
